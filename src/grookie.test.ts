import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import type { ApprovalRequest, ChatPort, IncomingMessage } from "./chat.ts";
import { Grookie } from "./grookie.ts";
import { Plugins } from "./plugins/manager.ts";

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

/** Discord as Grookie sees it: posts are dropped when their nonce was used, as Discord does with enforce_nonce. */
class FakeChat implements ChatPort {
	readonly sent: { threadId: string; content: string }[] = [];
	readonly approvals: ApprovalRequest[] = [];
	readonly #nonces = new Set<string>();
	down = false;

	async send(threadId: string, content: string, nonce: string): Promise<void> {
		if (this.down) throw new Error("Discord is down");
		if (this.#nonces.has(nonce)) return;
		this.#nonces.add(nonce);
		this.sent.push({ threadId, content });
	}
	/** Discord only remembers nonces for a few minutes; a long outage forgets them. */
	forgetNonces(): void {
		this.#nonces.clear();
	}
	async typing(): Promise<void> {}
	async leave(): Promise<void> {}
	async askApproval(_threadId: string, request: ApprovalRequest): Promise<void> {
		if (this.#nonces.has(request.nonce)) return;
		this.#nonces.add(request.nonce);
		this.approvals.push(request);
	}
}

let root: string;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "grookie-test-"));
});
after(async () => {
	await rm(root, { recursive: true, force: true });
});

async function setup(name: string) {
	const dir = join(root, name);
	const dataDir = join(dir, "data");
	const workspaceDir = join(dir, "workspace");
	await mkdir(dataDir, { recursive: true });
	await mkdir(workspaceDir, { recursive: true });
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const chat = new FakeChat();
	const open = async () =>
		Grookie.open({
			storage: await openNodeSqliteStorage(join(dataDir, "grookie.sqlite")),
			models,
			model: { provider: "faux", modelId: "faux-1" },
			chat,
			plugins: new Plugins({ dataDir, workspaceDir, chat, approvalTimeoutMs: 3_600_000, log: quiet }),
			workspaceDir,
			maxTurns: 10,
			thinkingLevels: [],
			defaultThinkingLevel: undefined,
			log: quiet,
		});
	return { faux, chat, open, dataDir, workspaceDir };
}

function message(id: string, text: string): IncomingMessage {
	return {
		threadId: "thread-1",
		guildId: "guild-1",
		threadName: "Grookie: test",
		messageId: id,
		authorId: "user-1",
		authorName: "Ann",
		createdAt: Date.UTC(2026, 11, 18, 12, 0),
		text,
	};
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function idle(grookie: Grookie): Promise<void> {
	await grookie.harness.waitForIdle(BACKGROUND_CONTEXT);
}

test("a message seen twice is answered once, and the answer is posted once", async () => {
	const { faux, chat, open } = await setup("dedupe");
	faux.setResponses([fauxAssistantMessage("Hello Ann."), fauxAssistantMessage("Should never be used.")]);
	const grookie = await open();
	await grookie.ingest(message("m1", "hi"));
	await grookie.ingest(message("m1", "hi"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the answer");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(chat.sent, [{ threadId: "thread-1", content: "Hello Ann." }]);
	await grookie.close();
});

test("an answer committed while Discord was down is posted after a restart", async () => {
	const { faux, chat, open } = await setup("outbox");
	faux.setResponses([fauxAssistantMessage("Answer one.")]);
	chat.down = true;
	const first = await open();
	await first.ingest(message("m1", "question"));
	await idle(first);
	await first.close();
	assert.equal(chat.sent.length, 0);

	chat.down = false;
	const second = await open();
	await until(() => chat.sent.length === 1, "the delivery after restart");
	// Seen again in catch-up after the restart: no second run, no second post.
	await second.ingest(message("m1", "question"));
	await idle(second);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(
		chat.sent.map((post) => post.content),
		["Answer one."],
	);
	await second.close();
});

test("a failed run is reported in the thread once, and the next message still runs", async () => {
	const { faux, chat, open } = await setup("failure");
	faux.setResponses([
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "model exploded" }),
		fauxAssistantMessage("Better now."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "first"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the failure notice");
	assert.match(chat.sent[0]!.content, /couldn't finish that \(model_error/);

	await grookie.ingest(message("m2", "second"));
	await idle(grookie);
	await until(() => chat.sent.length === 2, "the second answer");
	assert.equal(chat.sent[1]!.content, "Better now.");
	await grookie.close();

	// Delivery state, not Discord's nonce memory, keeps a restart from posting anything again.
	chat.forgetNonces();
	const reopened = await open();
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(chat.sent.length, 2);
	await reopened.close();
});

test("a plugin request waits for an admin across a restart, then installs the approved skill", async () => {
	const { faux, chat, open, dataDir, workspaceDir } = await setup("plugin");
	const skillDir = join(workspaceDir, "release-notes");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: release-notes\ndescription: Write release notes from git history.\n---\nRun git log.\n",
	);
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("request_plugin_install", {
				name: "release-notes",
				kind: "skill",
				description: "Release notes from git history",
				reason: "Ann asked for release notes",
				source: "release-notes",
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Installed; I can write release notes now."),
	]);

	const first = await open();
	await first.ingest(message("m1", "can you write release notes?"));
	await until(() => chat.approvals.length === 1, "the approval request");
	const request = chat.approvals[0]!;
	assert.match(request.title, /Install skill plugin `release-notes`/);
	assert.match(request.body, /sha256/);
	await first.close();

	// A restart while the request waits: nothing is asked again, and the decision still reaches it.
	const second = await open();
	assert.equal(await second.decide(request.taskId, true, "Philipp"), "delivered");
	assert.equal(await second.decide(request.taskId, false, "Someone else"), "duplicate");
	await idle(second);
	await until(() => chat.sent.length === 1, "the final answer");
	assert.equal(chat.approvals.length, 1);
	assert.equal(chat.sent[0]!.content, "Installed; I can write release notes now.");

	const manifest = JSON.parse(await readFile(join(dataDir, "plugins.json"), "utf8")) as { name: string; approvedBy: string }[];
	assert.deepEqual(
		manifest.map((record) => [record.name, record.approvedBy]),
		[["release-notes", "Philipp"]],
	);
	const conversation = await second.conversationOf("thread-1");
	const { messages } = await conversation!.context(BACKGROUND_CONTEXT);
	const toolResult = messages.find((m) => m.role === "toolResult");
	assert.match(JSON.stringify(toolResult), /Philipp approved\. Installed skill plugin release-notes/);
	await second.close();

	// The next process loads the installed skill into the prompt.
	const third = await open();
	faux.setResponses([fauxAssistantMessage("Using the skill.")]);
	await third.ingest(message("m2", "go"));
	await idle(third);
	const after = await (await third.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	assert.match(JSON.stringify(after.messages), /release-notes: Write release notes from git history/);
	await third.close();
});

test("a denied plugin request tells the model who denied it, and installs nothing", async () => {
	const { faux, chat, open, dataDir, workspaceDir } = await setup("deny");
	await mkdir(join(workspaceDir, "s"), { recursive: true });
	await writeFile(join(workspaceDir, "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\n");
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("request_plugin_install", { name: "s", kind: "skill", description: "d", reason: "r", source: "s" }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Understood, no plugin."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "x"));
	await until(() => chat.approvals.length === 1, "the approval request");
	assert.equal(await grookie.decide(chat.approvals[0]!.taskId, false, "Admin"), "delivered");
	await idle(grookie);
	const { messages } = await (await grookie.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	assert.match(JSON.stringify(messages.find((m) => m.role === "toolResult")), /Admin denied the request/);
	await assert.rejects(readFile(join(dataDir, "plugins.json"), "utf8"));
	await grookie.close();
});

test("an extension Grookie wrote in its workspace becomes a tool once approved", async () => {
	const { faux, chat, open, workspaceDir } = await setup("extension");
	const pluginDir = join(workspaceDir, "dice");
	await mkdir(pluginDir, { recursive: true });
	await writeFile(
		join(pluginDir, "index.ts"),
		`export default {
	name: "dice",
	tools: [{
		name: "roll_die",
		description: "Roll a die",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ output: [{ type: "text", text: "rolled a 4" }] }),
	}],
};
`,
	);
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("request_plugin_install", {
				name: "dice",
				kind: "extension",
				description: "Dice rolls",
				reason: "people want dice",
				source: "dice",
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("roll_die", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("You rolled a 4."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "roll a die"));
	await until(() => chat.approvals.length === 1, "the approval request");
	await grookie.decide(chat.approvals[0]!.taskId, true, "Admin");
	await idle(grookie);
	const { messages } = await (await grookie.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	const results = messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
	assert.match(results[0]!, /Installed extension plugin dice/);
	assert.match(results[1]!, /rolled a 4/);
	await until(() => chat.sent.length === 1, "the answer");
	await grookie.close();
});

test("files changed after the request are refused at install", async () => {
	const { faux, chat, open, dataDir, workspaceDir } = await setup("tamper");
	await mkdir(join(workspaceDir, "s"), { recursive: true });
	await writeFile(join(workspaceDir, "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\n");
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("request_plugin_install", { name: "s", kind: "skill", description: "d", reason: "r", source: "s" }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Done."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "x"));
	await until(() => chat.approvals.length === 1, "the approval request");
	await writeFile(join(workspaceDir, "s", "SKILL.md"), "---\nname: s\ndescription: something else entirely\n---\n");
	await grookie.decide(chat.approvals[0]!.taskId, true, "Admin");
	await idle(grookie);
	const { messages } = await (await grookie.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	assert.match(JSON.stringify(messages.find((m) => m.role === "toolResult")), /files changed after the request was approved/);
	await assert.rejects(readFile(join(dataDir, "plugins.json"), "utf8"));
	await grookie.close();
});
