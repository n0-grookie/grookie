import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";

import type { ChatPort, IncomingMessage, SendOptions } from "./chat.ts";
import type { ThinkingLevel } from "./config.ts";
import { Grookie } from "./grookie.ts";
import { Delivery } from "./state.ts";

const quiet = { log: () => {}, warn: () => {}, error: () => {} };

/** Discord as Grookie sees it: posts are dropped when their nonce was used, as Discord does with enforce_nonce. */
class FakeChat implements ChatPort {
	readonly sent: { threadId: string; content: string }[] = [];
	readonly left: string[] = [];
	readonly typed: string[] = [];
	readonly reactions: { threadId: string; messageId: string; emoji: string }[] = [];
	readonly replies: { threadId: string; messageId: string; content: string }[] = [];
	readonly sendOptions: { content: string; replyPing: boolean; suppressEmbeds: boolean }[] = [];
	readonly #nonces = new Set<string>();
	down = false;

	async send(threadId: string, content: string, nonce: string, options: SendOptions = {}): Promise<void> {
		if (this.down) throw new Error("Discord is down");
		if (this.#nonces.has(nonce)) return;
		this.#nonces.add(nonce);
		this.sent.push({ threadId, content });
		this.sendOptions.push({
			content,
			replyPing: options.replyPing ?? false,
			suppressEmbeds: options.suppressEmbeds ?? false,
		});
		if (options.replyToMessageId !== undefined) {
			this.replies.push({ threadId, messageId: options.replyToMessageId, content });
		}
	}
	/** Discord only remembers nonces for a few minutes; a long outage forgets them. */
	forgetNonces(): void {
		this.#nonces.clear();
	}
	async typing(threadId: string): Promise<void> {
		this.typed.push(threadId);
	}
	async react(threadId: string, messageId: string, emoji: string): Promise<void> {
		this.reactions.push({ threadId, messageId, emoji });
	}
	async leave(threadId: string): Promise<void> {
		this.left.push(threadId);
	}
}

let root: string;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "grookie-test-"));
});
after(async () => {
	await rm(root, { recursive: true, force: true });
});

async function setup(
	name: string,
	opts: { thinkingLevels?: ThinkingLevel[]; defaultThinkingLevel?: ThinkingLevel; extensions?: Extension[] } = {},
) {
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
			workspaceDir,
			thinkingLevels: opts.thinkingLevels ?? [],
			defaultThinkingLevel: opts.defaultThinkingLevel,
			extensions: opts.extensions,
			log: quiet,
		});
	return { faux, chat, open, dataDir, workspaceDir };
}

function message(id: string, text: string): IncomingMessage {
	return {
		threadId: "thread-1",
		threadName: "Grookie: test",
		messageId: id,
		authorId: "user-1",
		authorName: "Ann",
		createdAt: Date.UTC(2026, 11, 18, 12, 0),
		text,
		replyToMessageId: id,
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
	assert.deepEqual(chat.replies, [{ threadId: "thread-1", messageId: "m1", content: "Hello Ann." }]);
	await grookie.close();
});

test("opening a thread clears a stored turn limit", async () => {
	const { faux, open } = await setup("unlimited-turns");
	faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
	const grookie = await open();
	await grookie.ingest(message("m1", "one"));
	await idle(grookie);
	const conversation = (await grookie.conversationOf("thread-1"))!;
	assert.equal((await conversation.agent(BACKGROUND_CONTEXT)).maxTurns, undefined);

	await conversation.configure({ maxTurns: 1 }, BACKGROUND_CONTEXT);
	assert.equal((await conversation.agent(BACKGROUND_CONTEXT)).maxTurns, 1);
	await grookie.ingest(message("m2", "two"));
	await idle(grookie);
	assert.equal((await conversation.agent(BACKGROUND_CONTEXT)).maxTurns, undefined);
	await grookie.close();
});

test("an answer committed while Discord was down is posted after a restart", async () => {
	const { faux, chat, open } = await setup("outbox");
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("reply_to_message", {
				messageId: "m1",
				content: "Answer one.",
				replyPing: true,
				suppressEmbeds: true,
			}),
			{ stopReason: "toolUse" },
		),
	]);
	chat.down = true;
	const first = await open();
	await first.ingest(message("m1", "question"));
	await idle(first);
	const conversation = (await first.conversationOf("thread-1"))!;
	await until(
		async () =>
			(await first.harness.snapshot(Delivery, conversation.id, BACKGROUND_CONTEXT))?.replyToMessageId === "m1",
		"the reply-target checkpoint",
	);
	await first.close();
	assert.equal(chat.sent.length, 0);

	chat.down = false;
	const second = await open();
	await until(() => chat.sent.length === 1, "the delivery after restart");
	assert.deepEqual(chat.replies, [{ threadId: "thread-1", messageId: "m1", content: "Answer one." }]);
	assert.deepEqual(chat.sendOptions, [{ content: "Answer one.", replyPing: true, suppressEmbeds: true }]);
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

test("reply calls carry explicit options and plain responses use defaults", async () => {
	const { faux, chat, open } = await setup("response-options");
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("reply_to_message", {
				messageId: "m1",
				content: "One.",
				replyPing: true,
				suppressEmbeds: true,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("reply_to_message", {
				messageId: "m2",
				content: "Two.",
				replyPing: false,
				suppressEmbeds: true,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Three."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "one"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the first answer");
	await grookie.ingest(message("m2", "two"));
	await idle(grookie);
	await until(() => chat.sent.length === 2, "the second answer");
	await grookie.ingest(message("m3", "three"));
	await idle(grookie);
	await until(() => chat.sent.length === 3, "the third answer");
	assert.deepEqual(chat.sendOptions, [
		{ content: "One.", replyPing: true, suppressEmbeds: true },
		{ content: "Two.", replyPing: false, suppressEmbeds: true },
		{ content: "Three.", replyPing: false, suppressEmbeds: false },
	]);
	await grookie.close();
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

test("core tools leave the thread and adjust thinking level", async () => {
	const { faux, chat, open } = await setup("tools", {
		thinkingLevels: ["low", "high", "max"],
		defaultThinkingLevel: "low",
	});
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("set_thinking_level", { level: "high" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("leave_thread", {}), { stopReason: "toolUse" }),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "think hard then leave"));
	await idle(grookie);
	assert.deepEqual(chat.left, ["thread-1"]);
	const { messages } = await (await grookie.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	const results = messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
	assert.match(results[0]!, /Thinking level is now high/);
	assert.match(results[1]!, /You left the thread/);
	await grookie.close();
});

test("agent can react or stay silent without a Discord post", async () => {
	const { faux, chat, open } = await setup("silent-interactions");
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("react_to_message", { emoji: "👍", messageId: "m1" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			[{ type: "text", text: "This draft must not be posted." }, fauxToolCall("stay_silent", {})],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Should never be used."),
	]);
	const grookie = await open();
	await grookie.ingest({
		...message("reaction:m1:user-1:👍", "(👍 reaction on Ann's message)\nhi"),
		replyToMessageId: "m1",
		reaction: { targetMessageId: "m1", emoji: "👍" },
	});
	await idle(grookie);
	assert.deepEqual(chat.reactions, [{ threadId: "thread-1", messageId: "m1", emoji: "👍" }]);

	await grookie.ingest(message("m2", "Ann: side conversation"));
	await idle(grookie);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(chat.sent, []);
	assert.equal(chat.reactions.length, 1);
	await grookie.close();
});

test("a reaction can accompany assistant text in the same message", async () => {
	const { faux, chat, open } = await setup("reaction-with-text");
	faux.setResponses([
		fauxAssistantMessage(
			[{ type: "text", text: "Thanks, Ann." }, fauxToolCall("react_to_message", { emoji: "🎉", messageId: "m1" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Should never be used."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "hi"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the text accompanying the reaction");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(chat.sent, [{ threadId: "thread-1", content: "Thanks, Ann." }]);
	assert.deepEqual(chat.reactions, [{ threadId: "thread-1", messageId: "m1", emoji: "🎉" }]);
	assert.deepEqual(chat.replies, [{ threadId: "thread-1", messageId: "m1", content: "Thanks, Ann." }]);
	await grookie.close();
});

test("synthetic inputs are posted without a reply target", async () => {
	const { faux, chat, open } = await setup("synthetic-reply");
	faux.setResponses([fauxAssistantMessage("Lead answer.")]);
	const grookie = await open();
	const synthetic = message("lead-intake:m1", "seed");
	delete synthetic.replyToMessageId;
	await grookie.ingest(synthetic);
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the synthetic answer");
	assert.deepEqual(chat.replies, []);
	await grookie.close();
});

test("workspace skills and extensions hot-load via reload_plugins", async () => {
	const { faux, chat, open, workspaceDir } = await setup("workspace-plugins");
	const grookie = await open();

	// Grookie writes a skill and an extension into workspace/.grookie/ and reloads live.
	const skillDir = join(workspaceDir, ".grookie", "skills", "release-notes");
	const extDir = join(workspaceDir, ".grookie", "extensions");
	await mkdir(skillDir, { recursive: true });
	await mkdir(extDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: release-notes\ndescription: Write release notes from git history.\n---\nRun git log.\n",
	);
	await writeFile(
		join(extDir, "dice.ts"),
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
		fauxAssistantMessage(fauxToolCall("reload_plugins", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("roll_die", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("You rolled a 4."),
	]);
	await grookie.ingest(message("m1", "reload and roll"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the answer");
	assert.equal(chat.sent[0]!.content, "You rolled a 4.");

	const { messages } = await (await grookie.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	const toolResults = messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
	assert.match(toolResults[0]!, /Loaded 1 skill\(s\), 1 extension\/MCP plugin\(s\)/);
	assert.match(toolResults[1]!, /rolled a 4/);
	assert.match(JSON.stringify(messages), /release-notes: Write release notes from git history/);
	await grookie.close();
});

test("a broken extension on reload does not unload a working extension", async () => {
	const { faux, chat, open, workspaceDir } = await setup("reload-preserve");
	const extDir = join(workspaceDir, ".grookie", "extensions");
	await mkdir(extDir, { recursive: true });
	await writeFile(
		join(extDir, "dice.ts"),
		`export default {
	name: "dice",
	tools: [{
		name: "roll_die",
		description: "Roll a die",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ output: [{ type: "text", text: "rolled a 6" }] }),
	}],
};
`,
	);
	const grookie = await open();

	// Break a second extension and edit dice.ts to throw on import; dice stays loaded with its working version.
	await writeFile(join(extDir, "broken.ts"), "throw new Error('boom');\n");
	await writeFile(join(extDir, "dice.ts"), "throw new Error('bad edit');\n");

	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("reload_plugins", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("roll_die", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("Still rolled a 6."),
	]);
	await grookie.ingest(message("m1", "reload and roll"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the answer");
	assert.equal(chat.sent[0]!.content, "Still rolled a 6.");

	const { messages } = await (await grookie.conversationOf("thread-1"))!.context(BACKGROUND_CONTEXT);
	const toolResults = messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
	assert.match(toolResults[0]!, /! extension:broken:/);
	assert.match(toolResults[0]!, /! extension:dice:/);
	assert.match(toolResults[1]!, /rolled a 6/);
	await grookie.close();
});

test("extra pi-durable extensions can be supplied statically", async () => {
	const coin = defineExtension({
		name: "coin",
		tools: [
			defineTool({
				name: "flip_coin",
				description: "Flip a coin",
				parameters: obj({}),
				execute: async () => ({ output: [{ type: "text", text: "heads" }] }),
			}),
		],
	});
	const { faux, chat, open } = await setup("static-extension", { extensions: [coin] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("flip_coin", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("Heads."),
	]);
	const grookie = await open();
	await grookie.ingest(message("m1", "flip"));
	await idle(grookie);
	await until(() => chat.sent.length === 1, "the answer");
	assert.equal(chat.sent[0]!.content, "Heads.");
	await grookie.close();
});

test("lead intake markers persist across restarts", async () => {
	const { open } = await setup("lead-intake");
	const first = await open();
	assert.equal(await first.hasLeadIntake("msg-123"), false);
	await first.markLeadIntake("msg-123", "thread-999");
	assert.equal(await first.hasLeadIntake("msg-123"), true);
	await first.close();

	const second = await open();
	assert.equal(await second.hasLeadIntake("msg-123"), true);
	assert.equal(await second.hasLeadIntake("msg-other"), false);
	await second.close();
});
