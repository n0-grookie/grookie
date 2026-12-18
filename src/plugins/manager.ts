import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineSignal,
	defineTool,
	type Extension,
	type Harness,
	type Registry,
	section,
	type TaskId,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import type { ChatPort } from "../chat.ts";
import { deliveryNonce } from "../format.ts";
import { ThreadInfo } from "../state.ts";
import { connectMcp, describeMcp, type McpServerSpec } from "./mcp.ts";
import { findSkills, type Skill } from "./skills.ts";
import { describeSource, fetchSource, type PinnedSource, pinSource } from "./sources.ts";

export type PluginKind = "skill" | "mcp" | "extension";

export interface PluginRecord {
	name: string;
	kind: PluginKind;
	description: string;
	source?: PinnedSource;
	mcp?: McpServerSpec;
	approvedBy: string;
	installedAt: string;
}

/** What an admin approves: everything needed to install exactly this, decided before anyone is asked. */
type Plan =
	| { action: "install"; record: Omit<PluginRecord, "approvedBy" | "installedAt"> }
	| { action: "remove"; name: string };

type Loaded = { record: PluginRecord; skills: Skill[]; extension?: Extension; close?: () => Promise<void>; error?: string };

export const PluginDecision = defineSignal({
	name: "grookie.plugin-decision",
	version: 1,
	schema: obj({ allow: bool(), by: str() }),
});

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RESERVED_EXTENSIONS = new Set(["grookie", "plugins", "coding"]);

export interface PluginsOptions {
	dataDir: string;
	workspaceDir: string;
	chat: ChatPort;
	approvalTimeoutMs: number;
	log?: Pick<Console, "log" | "warn" | "error">;
}

/**
 * Plugins Grookie can ask for and admins approve in Discord:
 *
 * - **skill**: a directory with a SKILL.md (or `skills/<name>/SKILL.md`), from npm, git, or Grookie's workspace. Its
 *   name and description join the system prompt; Grookie reads the file when a task calls for it.
 * - **mcp**: an MCP server, by command or URL. Its tools join Grookie's tools.
 * - **extension**: a pi-durable extension module (default export: an `Extension`, or a function returning one), from
 *   npm, git, or Grookie's workspace, where Grookie can write one itself.
 *
 * Every install and removal goes through one approval: the request pins the source (exact npm version and integrity,
 * git commit, or content hash of a local directory), an admin approves that exact plan, and the install verifies it.
 * The request is a durable tool call parked on the decision, so it survives restarts while it waits.
 */
export class Plugins {
	readonly #options: PluginsOptions;
	readonly #log: Pick<Console, "log" | "warn" | "error">;
	readonly #loaded = new Map<string, Loaded>();
	#registry: Registry | undefined;
	#lock: Promise<unknown> = Promise.resolve();

	constructor(options: PluginsOptions) {
		this.#options = options;
		this.#log = options.log ?? console;
	}

	get registry(): Registry {
		if (this.#registry === undefined) throw new Error("Plugins are not loaded");
		return this.#registry;
	}

	get #manifestPath(): string {
		return join(this.#options.dataDir, "plugins.json");
	}

	#pluginDir(name: string): string {
		return join(this.#options.dataDir, "plugins", name);
	}

	/** Install the plugins extension and every installed plugin. A plugin that fails to load is skipped and reported. */
	async load(registry: Registry): Promise<void> {
		this.#registry = registry;
		registry.install(this.#extension());
		for (const record of await this.#readManifest()) {
			try {
				await this.#activate(record);
			} catch (error) {
				this.#loaded.set(record.name, { record, skills: [], error: String(error) });
				this.#log.error(`Plugin ${record.name} failed to load:`, error);
			}
		}
	}

	async close(): Promise<void> {
		for (const loaded of this.#loaded.values()) await loaded.close?.().catch(() => undefined);
	}

	/** Deliver an admin's decision to the parked request. */
	async decide(harness: Harness, taskId: number, allow: boolean, by: string): Promise<string> {
		return harness.signal(taskId as TaskId, PluginDecision, "decision", { allow, by }, BACKGROUND_CONTEXT);
	}

	list(): { name: string; kind: PluginKind; description: string; status: string }[] {
		return [...this.#loaded.values()].map(({ record, error, skills }) => ({
			name: record.name,
			kind: record.kind,
			description: record.description,
			status: error === undefined ? (record.kind === "skill" ? `${skills.length} skill(s)` : "loaded") : `failed: ${error}`,
		}));
	}

	#serialized<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#lock.catch(() => undefined).then(work);
		this.#lock = next;
		return next;
	}

	async #readManifest(): Promise<PluginRecord[]> {
		try {
			return JSON.parse(await readFile(this.#manifestPath, "utf8")) as PluginRecord[];
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	async #writeManifest(records: PluginRecord[]): Promise<void> {
		await mkdir(this.#options.dataDir, { recursive: true });
		const temporary = `${this.#manifestPath}.tmp`;
		await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
		await rename(temporary, this.#manifestPath);
	}

	async #activate(record: PluginRecord): Promise<void> {
		const dir = this.#pluginDir(record.name);
		const extensionName = `plugin:${record.name}`;
		switch (record.kind) {
			case "skill": {
				const { root } = JSON.parse(await readFile(join(dir, "entry.json"), "utf8")) as { root: string };
				const skills = await findSkills(root);
				if (skills.length === 0) throw new Error("no SKILL.md with a name and description");
				this.#loaded.set(record.name, { record, skills });
				return;
			}
			case "mcp": {
				if (record.mcp === undefined) throw new Error("MCP plugin without a server");
				const connected = await connectMcp(record.name, record.mcp, extensionName);
				this.#install(connected.extension);
				this.#loaded.set(record.name, { record, skills: [], extension: connected.extension, close: connected.close });
				return;
			}
			case "extension": {
				const entry = await extensionEntry(join(dir, "entry.json"));
				const module = (await import(`${pathToFileURL(entry).href}?v=${Date.now()}`)) as { default?: unknown };
				const exported = typeof module.default === "function" ? await module.default({ dir }) : module.default;
				if (!isExtension(exported)) throw new Error(`${entry} does not export a pi-durable extension`);
				const extension: Extension = { ...exported, name: extensionName };
				this.#install(extension);
				this.#loaded.set(record.name, { record, skills: [], extension });
				return;
			}
		}
	}

	/** Install a plugin's extension unless it would replace a tool Grookie already has. */
	#install(extension: Extension): void {
		const taken = new Set(
			this.registry
				.snapshot()
				.installed()
				.filter((installed) => installed.name !== extension.name)
				.flatMap((installed) => (installed.tools ?? []).map((tool) => tool.name)),
		);
		const clashes = (extension.tools ?? []).map((tool) => tool.name).filter((name) => taken.has(name));
		if (clashes.length > 0) throw new Error(`its tools would replace existing tools: ${clashes.join(", ")}`);
		this.registry.install(extension);
	}

	async #deactivate(name: string): Promise<void> {
		const loaded = this.#loaded.get(name);
		this.#loaded.delete(name);
		if (loaded?.extension !== undefined) this.registry.uninstall(loaded.extension);
		await loaded?.close?.().catch(() => undefined);
	}

	async #plan(args: RequestArgs): Promise<Plan> {
		if (!NAME.test(args.name) || RESERVED_EXTENSIONS.has(args.name)) {
			throw new Error("name must be 1-40 lowercase letters, digits, or dashes, and not a reserved name");
		}
		const installed = await this.#readManifest();
		if (installed.some((record) => record.name === args.name)) {
			throw new Error(`a plugin named ${args.name} is installed already; remove it first`);
		}
		const base = { name: args.name, kind: args.kind, description: args.description };
		if (args.kind === "mcp") {
			if (args.url !== undefined) {
				return { action: "install", record: { ...base, mcp: { url: args.url, ...(args.headers === undefined ? {} : { headers: pairs(args.headers) }) } } };
			}
			if (args.command === undefined || args.command.length === 0) throw new Error("an MCP plugin needs command or url");
			return {
				action: "install",
				record: { ...base, mcp: { command: args.command, ...(args.env === undefined ? {} : { env: pairs(args.env) }) } },
			};
		}
		if (args.source === undefined) throw new Error(`a ${args.kind} plugin needs a source`);
		return { action: "install", record: { ...base, source: await pinSource(args.source, this.#options.workspaceDir) } };
	}

	async #apply(plan: Plan, approvedBy: string): Promise<string> {
		return this.#serialized(async () => {
			const records = await this.#readManifest();
			if (plan.action === "remove") {
				await this.#deactivate(plan.name);
				await this.#writeManifest(records.filter((record) => record.name !== plan.name));
				await rm(this.#pluginDir(plan.name), { recursive: true, force: true });
				return `Removed plugin ${plan.name}.`;
			}
			const record: PluginRecord = { ...plan.record, approvedBy, installedAt: new Date().toISOString() };
			const dir = this.#pluginDir(record.name);
			if (record.source !== undefined) {
				// For npm the package root is inside node_modules; entry.json says where.
				const root = await fetchSource(record.source, join(dir, "source"));
				await writeFile(join(dir, "entry.json"), JSON.stringify({ root }));
			} else {
				await mkdir(dir, { recursive: true });
			}
			await this.#deactivate(record.name);
			await this.#activateFrom(record);
			await this.#writeManifest([...records.filter((existing) => existing.name !== record.name), record]);
			return `Installed ${record.kind} plugin ${record.name}. It is available from your next model request.`;
		});
	}

	async #activateFrom(record: PluginRecord): Promise<void> {
		try {
			await this.#activate(record);
		} catch (error) {
			await this.#deactivate(record.name);
			throw error;
		}
	}

	#extension(): Extension {
		const options = this.#options;
		const plugins = this;

		const request = defineTool({
			name: "request_plugin_install",
			description:
				"Ask an admin to install a plugin that extends you: a skill (instructions in a SKILL.md), an MCP server (new tools), or a pi-durable extension module (new tools, prompt sections, hooks). The request waits until an admin approves or denies it in the thread.",
			parameters: obj({
				name: str({ description: "Short plugin name: lowercase letters, digits, dashes." }),
				kind: oneOf(["skill", "mcp", "extension"]),
				description: str({ description: "One sentence: what the plugin gives you." }),
				reason: str({ description: "Why you need it now, for the admin who decides." }),
				source: opt(
					str({
						description:
							"For skill and extension: `npm:<package>[@version]`, `git:<url>[#ref]`, or a directory path (relative paths are in your workspace).",
					}),
				),
				command: opt(arr(str(), { description: "For a stdio MCP server: the program and its arguments." })),
				env: opt(arr(str(), { description: "For a stdio MCP server: NAME=value pairs; use ${VAR} for secrets from Grookie's environment." })),
				url: opt(str({ description: "For an HTTP MCP server: its URL." })),
				headers: opt(arr(str(), { description: "For an HTTP MCP server: Name=value pairs; use ${VAR} for secrets." })),
			}),
			replay: "safe",
			execute: (args, api, context) =>
				approvalFlow(api, context, plugins, options, async () => {
					const plan = await plugins.#plan(args);
					if (plan.action !== "install") throw new Error("unexpected plan");
					const record = plan.record;
					const what = record.mcp !== undefined ? describeMcp(record.mcp) : describeSource(record.source!);
					return {
						plan,
						title: `Install ${record.kind} plugin \`${record.name}\`?`,
						body: `${record.description}\n**From:** ${what}\n**Why:** ${args.reason}`,
					};
				}),
		});

		const removal = defineTool({
			name: "request_plugin_removal",
			description: "Ask an admin to remove an installed plugin. Waits for the decision.",
			parameters: obj({ name: str(), reason: str() }),
			replay: "safe",
			execute: (args, api, context) =>
				approvalFlow(api, context, plugins, options, async () => {
					if (!(await plugins.#readManifest()).some((record) => record.name === args.name)) {
						throw new Error(`no plugin named ${args.name} is installed`);
					}
					return {
						plan: { action: "remove", name: args.name },
						title: `Remove plugin \`${args.name}\`?`,
						body: `**Why:** ${args.reason}`,
					};
				}),
		});

		const list = defineTool({
			name: "list_plugins",
			description: "List installed plugins and whether they loaded.",
			parameters: obj({}),
			replay: "safe",
			execute: async () => {
				const rows = plugins.list();
				const text =
					rows.length === 0
						? "No plugins are installed."
						: rows.map((row) => `- ${row.name} (${row.kind}, ${row.status}): ${row.description}`).join("\n");
				return { output: [{ type: "text", text }] };
			},
		});

		return defineExtension({
			name: "plugins",
			tools: [request, removal, list],
			sections: [
				section(
					"self-extension",
					() =>
						`You can extend yourself with plugins. When a task needs a capability you lack and a skill, MCP server, or extension would provide it, propose one with request_plugin_install; an admin decides in the thread. You may write a skill or extension in your workspace first and request it by path. An extension module's default export is a pi-durable extension object (import defineExtension and defineTool from "@earendil-works/pi-durable", schemas from "@earendil-works/pi-schema") or a function returning one.`,
				),
				section("skills", () => {
					const skills = [...plugins.#loaded.values()].flatMap((loaded) => loaded.skills);
					if (skills.length === 0) return undefined;
					return `When a task matches a skill, read its SKILL.md with the read tool before you start.\n${skills
						.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`)
						.join("\n")}`;
				}),
			],
		});
	}

	/** Exposed for the approval flow. */
	apply(plan: Plan, approvedBy: string): Promise<string> {
		return this.#apply(plan, approvedBy);
	}
}

type RequestArgs = {
	name: string;
	kind: PluginKind;
	description: string;
	reason: string;
	source?: string | undefined;
	command?: string[] | undefined;
	env?: string[] | undefined;
	url?: string | undefined;
	headers?: string[] | undefined;
};

type Checkpoint = { plan: Plan };

/**
 * The approval as a parked tool call. A fresh call plans the change and posts the question, then sleeps on the
 * decision with a deadline. The admin's button delivers the decision as a signal, which wakes the call; it then applies
 * the plan it parked with, never one computed again.
 */
async function approvalFlow(
	api: ToolExecutionApi,
	context: Context,
	plugins: Plugins,
	options: PluginsOptions,
	prepare: () => Promise<{ plan: Plan; title: string; body: string }>,
) {
	const decision = await api.readSignal(PluginDecision, "decision", context);
	const parked = api.checkpoint as Checkpoint | undefined;
	if (decision?.kind === "value") {
		if (parked === undefined) return failure("The decision arrived, but the request it answers is missing.");
		if (!decision.value.allow) return failure(`${decision.value.by} denied the request.`);
		try {
			return text(`${decision.value.by} approved. ${await plugins.apply(parked.plan, decision.value.by)}`);
		} catch (error) {
			return failure(`${decision.value.by} approved, but it failed: ${String(error)}`);
		}
	}
	if (decision?.kind === "expired") return failure("No admin decided in time; the request expired.");

	let prepared;
	try {
		prepared = await prepare();
	} catch (error) {
		return failure(`Cannot request that: ${String(error)}`);
	}
	const info = await api.snapshot(ThreadInfo, api.conversationId, context);
	if (info === undefined || info.threadId === "") return failure("This conversation has no Discord thread to ask in.");
	// The deadline is fixed by the first attempt, so a rerun after a crash keeps it.
	const until = await api.memo("approval.until", api.now() + options.approvalTimeoutMs, context);
	await options.chat.askApproval(info.threadId, {
		taskId: api.taskId,
		title: prepared.title,
		body: prepared.body,
		nonce: deliveryNonce(api.taskId, -2),
	});
	return {
		kind: "sleep" as const,
		checkpoint: { plan: prepared.plan } as Checkpoint,
		signals: [PluginDecision.key("decision")],
		until,
	};
}

function text(message: string) {
	return { output: [{ type: "text" as const, text: message }] };
}

function failure(message: string) {
	return { output: [{ type: "text" as const, text: message }], isError: true };
}

function pairs(values: string[]): Record<string, string> {
	return Object.fromEntries(
		values.map((value) => {
			const at = value.indexOf("=");
			if (at <= 0) throw new Error(`expected NAME=value, got ${value}`);
			return [value.slice(0, at), value.slice(at + 1)];
		}),
	);
}

function isExtension(value: unknown): value is Extension {
	return typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string";
}

/** The module to import for an extension plugin: the package's `exports`/`main`, or an index file. */
async function extensionEntry(entryFile: string): Promise<string> {
	const { root } = JSON.parse(await readFile(entryFile, "utf8")) as { root: string };
	let manifest: { main?: string; exports?: unknown } = {};
	try {
		manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as typeof manifest;
	} catch {}
	const exported =
		typeof manifest.exports === "string"
			? manifest.exports
			: typeof (manifest.exports as { ".": unknown } | undefined)?.["."] === "string"
				? ((manifest.exports as { ".": string })["."])
				: undefined;
	const candidates = [exported, manifest.main, "index.ts", "index.js", "index.mjs", "src/index.ts"].filter(
		(candidate): candidate is string => candidate !== undefined,
	);
	for (const candidate of candidates) {
		try {
			await readFile(join(root, candidate));
			return join(root, candidate);
		} catch {}
	}
	throw new Error(`no entry module in ${root}`);
}
