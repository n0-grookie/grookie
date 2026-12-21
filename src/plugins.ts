import { readdir, readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { defineExtension, defineTool, type Extension, type Registry, section } from "@earendil-works/pi-durable";
import {
	createMcpToolName,
	limitMcpContent,
	McpClient,
	mcpNamespace,
	normalizeMcpInputSchema,
	StdioTransport,
	StreamableHttpTransport,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import { obj } from "@earendil-works/pi-schema";

type Log = Pick<Console, "log" | "warn" | "error">;

interface Skill {
	name: string;
	description: string;
	path: string;
}

type McpServerSpec =
	| { command: string[]; env?: Record<string, string>; cwd?: string }
	| { url: string; headers?: Record<string, string> };

interface LoadedItem {
	label: string;
	extension: Extension;
	specKey?: string;
	close?: () => Promise<void>;
}

const ENTRY_EXTENSIONS = [".ts", ".js", ".mjs"] as const;

/**
 * Workspace-backed self-extension from `<workspace>/.grookie/`:
 * - `skills/<name>/SKILL.md`: front-matter `name` + `description` listed in the system prompt.
 * - `extensions/<name>.{ts,js,mjs}` or `extensions/<name>/index.{ts,js,mjs}`: default-exported pi-durable Extension.
 * - `mcp.json`: map of server names (or `{ "mcpServers": { ... } }`) to stdio or HTTP MCP specs.
 */
export class WorkspacePlugins {
	readonly #workspaceDir: string;
	readonly #dir: string;
	readonly #registry: Registry;
	readonly #log: Log;
	#skills: Skill[] = [];
	readonly #loaded = new Map<string, LoadedItem>();
	#lock: Promise<unknown> = Promise.resolve();

	constructor(workspaceDir: string, registry: Registry, log: Log = console) {
		this.#workspaceDir = workspaceDir;
		this.#dir = join(workspaceDir, ".grookie");
		this.#registry = registry;
		this.#log = log;
	}

	extension(): Extension {
		return defineExtension({
			name: "plugins",
			tools: [
				defineTool({
					name: "reload_plugins",
					description:
						"Reload skills, extensions, and MCP servers from .grookie/ in your workspace so changes take effect on the next model request.",
					parameters: obj({}),
					replay: "safe",
					execute: async () => ({ output: [{ type: "text", text: await this.reload() }] }),
				}),
			],
			sections: [
				section(
					"self-extension",
					() =>
						`You can extend yourself by writing into ${this.#dir} and calling reload_plugins:\n` +
						`- Skills: .grookie/skills/<name>/SKILL.md with YAML front matter (name, description).\n` +
						`- Extensions: .grookie/extensions/<name>.ts (keep each extension in a single file so reloads pick up edits) whose default export is a pi-durable Extension (import defineExtension, defineTool from "@earendil-works/pi-durable" and schemas from "@earendil-works/pi-schema") or a function returning one.\n` +
						`- MCP servers: .grookie/mcp.json mapping server names to { "command": [...], "env"?: {...}, "cwd"?: "..." } or { "url": "...", "headers"?: {...} } (relative cwd resolves against the workspace; use \${VAR} for secrets from the environment).`,
				),
				section("skills", () =>
					this.#skills.length === 0
						? undefined
						: `When a task matches a skill, read its SKILL.md with the read tool before you start.\n${this.#skills
								.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`)
								.join("\n")}`,
				),
			],
		});
	}

	reload(): Promise<string> {
		const next = this.#lock.catch(() => undefined).then(() => this.#reload());
		this.#lock = next;
		return next;
	}

	async close(): Promise<void> {
		await this.#lock.catch(() => undefined);
		const previous = [...this.#loaded.values()];
		this.#loaded.clear();
		this.#skills = [];
		for (const item of previous) {
			this.#registry.uninstall(item.extension);
			await item.close?.().catch(() => undefined);
		}
	}

	/**
	 * Swap plugins in place: unchanged MCP servers stay connected, failed edits keep the previous working version
	 * installed, and removed or replaced MCP clients are closed only after the new registry state is published.
	 */
	async #reload(): Promise<string> {
		const errors: string[] = [];
		const desired = new Set<string>();
		const toClose: (() => Promise<void>)[] = [];

		this.#skills = await loadSkills(join(this.#dir, "skills"));

		for (const { name, entry } of await findExtensions(join(this.#dir, "extensions"))) {
			const key = `plugin:ext:${name}`;
			desired.add(key);
			try {
				const mod = (await import(`${pathToFileURL(entry).href}?v=${Date.now()}`)) as { default?: unknown };
				const exported = typeof mod.default === "function" ? await mod.default({ dir: this.#dir }) : mod.default;
				if (!isExtension(exported)) throw new Error(`${entry} does not export a pi-durable Extension`);
				const extension: Extension = { ...exported, name: key };
				this.#installChecked(extension);
				this.#loaded.set(key, { label: `extension:${name}`, extension });
			} catch (error) {
				this.#log.error(`Extension ${name} failed to load:`, error);
				errors.push(`extension:${name}: ${String(error)}`);
			}
		}

		const mcpResult = await loadMcpSpecs(join(this.#dir, "mcp.json"));
		if (mcpResult.error !== undefined) {
			errors.push(mcpResult.error);
			// Keep existing MCP servers alive when mcp.json has a syntax error.
			for (const key of this.#loaded.keys()) if (key.startsWith("plugin:mcp:")) desired.add(key);
		} else {
			for (const [name, spec] of mcpResult.entries) {
				const key = `plugin:mcp:${name}`;
				desired.add(key);
				const specKey = JSON.stringify(spec);
				if (this.#loaded.get(key)?.specKey === specKey) continue;
				try {
					const connected = await connectMcp(name, spec, key, this.#workspaceDir);
					try {
						this.#installChecked(connected.extension);
					} catch (error) {
						await connected.close().catch(() => undefined);
						throw error;
					}
					const previous = this.#loaded.get(key);
					if (previous?.close !== undefined) toClose.push(previous.close);
					this.#loaded.set(key, { label: `mcp:${name} (${connected.toolCount} tools)`, specKey, ...connected });
				} catch (error) {
					this.#log.error(`MCP server ${name} failed to connect:`, error);
					errors.push(`mcp:${name}: ${String(error)}`);
				}
			}
		}

		for (const [key, item] of [...this.#loaded.entries()]) {
			if (desired.has(key)) continue;
			this.#loaded.delete(key);
			this.#registry.uninstall(item.extension);
			if (item.close !== undefined) toClose.push(item.close);
		}
		await Promise.allSettled(toClose.map((close) => close()));

		const summary = [
			`Loaded ${this.#skills.length} skill(s), ${this.#loaded.size} extension/MCP plugin(s).`,
			...this.#skills.map((skill) => `- skill:${skill.name}`),
			...[...this.#loaded.values()].map((item) => `- ${item.label}`),
			...errors.map((error) => `! ${error}`),
		];
		return summary.join("\n");
	}

	#installChecked(extension: Extension): void {
		const taken = new Set(
			this.#registry
				.snapshot()
				.installed()
				.filter((installed) => installed.name !== extension.name)
				.flatMap((installed) => (installed.tools ?? []).map((tool) => tool.name)),
		);
		const clashes = (extension.tools ?? []).map((tool) => tool.name).filter((name) => taken.has(name));
		if (clashes.length > 0) throw new Error(`tools clash with existing tools: ${clashes.join(", ")}`);
		this.#registry.install(extension);
	}
}

async function loadSkills(dir: string): Promise<Skill[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const skills: Skill[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory()) continue;
		const path = join(dir, entry.name, "SKILL.md");
		const text = await readFile(path, "utf8").catch(() => undefined);
		if (text === undefined) continue;
		const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
		const field = (key: string) =>
			new RegExp(`^${key}:\\s*(.+)$`, "m")
				.exec(front)?.[1]
				?.trim()
				.replace(/^["']|["']$/g, "");
		const name = field("name");
		const description = field("description");
		if (name !== undefined && description !== undefined) skills.push({ name, description, path });
	}
	return skills;
}

async function findExtensions(dir: string): Promise<{ name: string; entry: string }[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const found: { name: string; entry: string }[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isFile()) {
			const ext = extname(entry.name);
			if ((ENTRY_EXTENSIONS as readonly string[]).includes(ext)) {
				found.push({ name: entry.name.slice(0, -ext.length), entry: join(dir, entry.name) });
			}
		} else if (entry.isDirectory()) {
			for (const ext of ENTRY_EXTENSIONS) {
				const candidate = join(dir, entry.name, `index${ext}`);
				if ((await readFile(candidate).catch(() => undefined)) !== undefined) {
					found.push({ name: entry.name, entry: candidate });
					break;
				}
			}
		}
	}
	return found;
}

async function loadMcpSpecs(file: string): Promise<{ entries: [string, McpServerSpec][]; error?: string }> {
	let raw: string;
	try {
		raw = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [] };
		return { entries: [], error: `mcp.json: ${String(error)}` };
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const servers =
			typeof parsed.mcpServers === "object" && parsed.mcpServers !== null
				? (parsed.mcpServers as Record<string, McpServerSpec>)
				: (parsed as Record<string, McpServerSpec>);
		return { entries: Object.entries(servers) };
	} catch (error) {
		return { entries: [], error: `mcp.json: ${String(error)}` };
	}
}

async function connectMcp(server: string, spec: McpServerSpec, extensionName: string, workspaceDir: string) {
	const client = new McpClient({ name: "grookie", version: "0.2.0" });
	const transport =
		"url" in spec
			? new StreamableHttpTransport({ url: spec.url, headers: expandEnv(spec.headers ?? {}) })
			: new StdioTransport({
					command: spec.command[0] ?? "",
					args: spec.command.slice(1),
					env: { ...process.env, ...expandEnv(spec.env ?? {}) } as Record<string, string>,
					...(spec.cwd === undefined ? {} : { cwd: resolve(workspaceDir, spec.cwd) }),
				});
	await client.connect(transport);
	try {
		const listed = await client.listTools();
		const names = new Set<string>();
		const tools = listed.map((tool) => {
			const name = createMcpToolName(server, tool.name, (candidate) => names.has(candidate));
			names.add(name);
			return defineTool({
				name,
				description: tool.description ?? tool.title ?? tool.name,
				parameters: normalizeMcpInputSchema(tool.inputSchema as Record<string, unknown>),
				...(listed.length > 8 ? { deferred: true } : {}),
				execute: async (args, _api, context) => {
					const result = await client.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
						...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
					});
					const limited = await limitMcpContent(toLlmContent(result));
					return { output: limited.content, isError: result.isError === true };
				},
			});
		});
		const extension = defineExtension({
			name: extensionName,
			namespace: { name: mcpNamespace(server), description: `Tools of the ${server} MCP server` },
			tools,
		});
		return { extension, toolCount: tools.length, close: () => client.close() };
	} catch (error) {
		await client.close();
		throw error;
	}
}

function expandEnv(values: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values).map(([name, value]) => [
			name,
			value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => process.env[variable] ?? ""),
		]),
	);
}

function isExtension(value: unknown): value is Extension {
	return typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string";
}
