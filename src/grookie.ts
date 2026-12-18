import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AssistantEntry,
	configure,
	type Conversation,
	type ConversationId,
	type Cursor,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryId,
	Harness,
	LiveDoc,
	type LiveState,
	type ModelRef,
	section,
	type Storage,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, oneOf } from "@earendil-works/pi-schema";

import type { ChatPort, IncomingMessage } from "./chat.ts";
import type { ThinkingLevel } from "./config.ts";
import { deliveryNonce, formatForModel, formatTimestamp, splitForDiscord } from "./format.ts";
import type { Plugins } from "./plugins/manager.ts";
import { Delivery, DiscordMessageEntry, ThreadConversation, ThreadInfo } from "./state.ts";

const context = BACKGROUND_CONTEXT;
const TYPING_INTERVAL_MS = 8_000;
const DELIVERY_RETRY_MS = 30_000;
/** Run failures that need no notice: someone stopped the run, or reset the conversation. */
const QUIET_FAILURES = new Set(["aborted", "reset"]);

type Log = Pick<Console, "log" | "warn" | "error">;

export interface GrookieOptions {
	storage: Storage;
	models: Models;
	model: ModelRef;
	chat: ChatPort;
	plugins: Plugins;
	workspaceDir: string;
	maxTurns: number;
	thinkingLevels: readonly ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel | undefined;
	log?: Log;
}

const PERSONA = `You are Grookie, a calm and useful companion in the company Discord.
You answer messages in Discord threads. Each user message starts with its time and the author's display name.
Several people may talk in one thread; address them by name when it helps. Write your replies as plain messages,
without a timestamp or name in front.
Use your tools when they help answer or complete a task. Never claim to have done something or checked a source you
could not. Keep answers suitable for a shared thread: concise, clear, and considerate. Discord renders Markdown.`;

/**
 * Grookie's core: one durable Harness whose conversations are Discord threads.
 *
 * - Intake submits each Discord message with its message ID as the request ID, so a message seen twice (live and in
 *   catch-up, or before and after a restart) is answered once.
 * - Delivery is an outbox: every committed assistant text, and every failed run, is posted in order, and a
 *   per-conversation cursor records what was posted. A restart posts whatever the cursor has not passed.
 * - Runs, tool calls, and approvals that a restart interrupts continue on open (`harness.resume()`).
 */
export class Grookie {
	readonly harness: Harness;
	readonly #chat: ChatPort;
	readonly #options: GrookieOptions;
	readonly #log: Log;
	/** Per-thread queue, so a thread's conversation is created once. */
	readonly #threadLocks = new Map<string, Promise<unknown>>();
	/** Conversations being delivered; `again` asks the running pass for another round. */
	readonly #delivery = new Map<ConversationId, { again: boolean; timer?: NodeJS.Timeout }>();
	readonly #typing = new Map<ConversationId, NodeJS.Timeout>();
	#closed = false;

	private constructor(harness: Harness, options: GrookieOptions) {
		this.harness = harness;
		this.#chat = options.chat;
		this.#options = options;
		this.#log = options.log ?? console;
	}

	static async open(options: GrookieOptions): Promise<Grookie> {
		const log = options.log ?? console;
		const registry = createRegistry();
		let grookie: Grookie | undefined;
		const self = () => {
			if (grookie === undefined) throw new Error("Grookie is still starting");
			return grookie;
		};
		registry.install(CodingTools);
		registry.install(coreExtension(options, self));
		await options.plugins.load(registry);

		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? options.workspaceDir }),
				identity: { attribution: null },
				settings: {
					retry: { maxRetries: 3 },
					// A failed run must not strand the messages queued behind it.
					afterFailedRun: "continue",
				},
				onReport: (report) => log.warn(`[durable] ${report.kind}:`, report.error),
			},
			context,
		);
		grookie = new Grookie(harness, options);
		grookie.#start();
		return grookie;
	}

	/** Answer a chat message. Safe to call more than once for the same message. */
	async ingest(message: IncomingMessage): Promise<void> {
		const conversation = await this.#conversationFor(message);
		const data = {
			messageId: message.messageId,
			authorId: message.authorId,
			authorName: message.authorName,
			at: formatTimestamp(message.createdAt),
			text: message.text,
		};
		await conversation.submit(
			{
				type: "input",
				content: formatForModel(data),
				requestId: `discord:${message.messageId}`,
				entry: { kind: DiscordMessageEntry.kind, data },
			},
			context,
		);
		this.#startTyping(conversation.id, message.threadId);
	}

	/** An admin's answer to an approval request; returns what the Harness made of it. */
	decide(taskId: number, allow: boolean, by: string): Promise<string> {
		return this.#options.plugins.decide(this.harness, taskId, allow, by);
	}

	/** The conversation answering a thread, if there is one. */
	async conversationOf(threadId: string): Promise<Conversation | undefined> {
		const mapping = await this.harness.snapshot(ThreadConversation, threadId, context);
		if (mapping?.conversationId == null) return undefined;
		return this.harness.conversation(mapping.conversationId as ConversationId, context);
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const timer of this.#typing.values()) clearInterval(timer);
		for (const state of this.#delivery.values()) if (state.timer !== undefined) clearTimeout(state.timer);
		await this.harness.close(context);
		await this.#options.plugins.close();
	}

	/** Follow new assistant entries and run failures as they are committed, resume work, and deliver what is left. */
	#start(): void {
		this.harness.observeCommits({
			advance: (publication) => {
				for (const change of publication.changes) {
					if (change.type === "entry" && change.value.kind === AssistantEntry.kind) {
						this.#scheduleDelivery(change.value.conversationId);
					} else if (
						change.type === "document" &&
						change.kind === "change" &&
						change.record.kind === LiveDoc.definition.kind &&
						change.conversationId !== undefined &&
						(change.value as LiveState).runFailure !== undefined
					) {
						this.#scheduleDelivery(change.conversationId);
					}
				}
			},
			end: () => {},
		});
		this.harness.resume();
		void this.#catchUpDelivery().catch((error: unknown) => this.#log.error("Delivery catch-up failed:", error));
	}

	async #catchUpDelivery(): Promise<void> {
		const ids: ConversationId[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await this.harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
			ids.push(...page.items.map((record) => record.id));
			cursor = page.next;
		} while (cursor !== undefined);
		for (const id of ids) {
			const threadId = await this.threadOf(id);
			if (threadId === undefined) continue;
			this.#scheduleDelivery(id);
			const live = await this.harness.snapshot(LiveDoc, id, context);
			if (live?.run !== undefined) this.#startTyping(id, threadId);
		}
	}

	async #conversationFor(message: IncomingMessage): Promise<Conversation> {
		const previous = this.#threadLocks.get(message.threadId) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(() => this.#findOrCreate(message));
		this.#threadLocks.set(message.threadId, next);
		try {
			return await next;
		} finally {
			if (this.#threadLocks.get(message.threadId) === next) this.#threadLocks.delete(message.threadId);
		}
	}

	/** The thread's conversation; created with its mapping and thread info in one commit on the first message. */
	async #findOrCreate(message: IncomingMessage): Promise<Conversation> {
		const id = await this.harness.commit(async (tx) => {
			const mapping = await tx.doc(ThreadConversation, message.threadId, null);
			if (mapping.conversationId !== null) return mapping.conversationId as ConversationId;
			const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const level = this.#options.defaultThinkingLevel;
			await configure(tx, created.id, {
				model: this.#options.model,
				cwd: this.#options.workspaceDir,
				maxTurns: this.#options.maxTurns,
				...(level === undefined ? {} : { thinkingLevel: level }),
			});
			const info = await tx.doc(ThreadInfo, created.id);
			info.threadId = message.threadId;
			info.guildId = message.guildId;
			info.name = message.threadName;
			mapping.conversationId = created.id;
			return created.id;
		}, context);
		const conversation = await this.harness.conversation(id, context);
		if (conversation === undefined) throw new Error(`Conversation ${id} of thread ${message.threadId} is missing`);
		return conversation;
	}

	#scheduleDelivery(conversationId: ConversationId): void {
		if (this.#closed) return;
		const running = this.#delivery.get(conversationId);
		if (running !== undefined) {
			running.again = true;
			return;
		}
		const state: { again: boolean; timer?: NodeJS.Timeout } = { again: false };
		this.#delivery.set(conversationId, state);
		void this.#deliverLoop(conversationId, state);
	}

	async #deliverLoop(conversationId: ConversationId, state: { again: boolean; timer?: NodeJS.Timeout }): Promise<void> {
		try {
			do {
				state.again = false;
				await this.#deliver(conversationId);
			} while (state.again && !this.#closed);
			this.#delivery.delete(conversationId);
		} catch (error) {
			if (this.#closed) return;
			this.#log.error(`Delivery for conversation ${conversationId} failed; retrying:`, error);
			state.timer = setTimeout(() => {
				this.#delivery.delete(conversationId);
				this.#scheduleDelivery(conversationId);
			}, DELIVERY_RETRY_MS);
		}
	}

	async #deliver(conversationId: ConversationId): Promise<void> {
		const threadId = await this.threadOf(conversationId);
		const conversation = await this.harness.conversation(conversationId, context);
		if (threadId === undefined || conversation === undefined) return;
		const delivered = await this.harness.snapshot(Delivery, conversationId, context);
		const through = delivered?.through ?? 0;

		const advance = (to: number) =>
			conversation.commit(async (tx) => {
				const delivery = await tx.doc(Delivery, conversationId);
				if (to > delivery.through) delivery.through = to;
			}, context);

		let cursor: Cursor | undefined;
		let passed = through;
		do {
			const page = await conversation.entries(
				{ minEntryId: (through + 1) as EntryId, order: "ascending" },
				50,
				cursor,
				context,
			);
			for (const entry of page.items) {
				if (this.#closed) return;
				const text = AssistantEntry.is(entry) ? deliverableText(entry.model?.[0] as AssistantMessage) : "";
				if (text === "") {
					// Nothing to post; recorded with the next post or at the end of the page.
					passed = entry.id;
					continue;
				}
				for (const [index, chunk] of splitForDiscord(text).entries()) {
					await this.#chat.send(threadId, chunk, deliveryNonce(entry.id, index));
				}
				passed = entry.id;
				await advance(passed);
			}
			if (passed > through) await advance(passed);
			cursor = page.next;
		} while (cursor !== undefined);

		// A failed run leaves no answer; say so once per failure.
		const failure = (await this.harness.snapshot(LiveDoc, conversationId, context))?.runFailure;
		if (failure === undefined || QUIET_FAILURES.has(failure.reason)) return;
		if ((await this.harness.snapshot(Delivery, conversationId, context))?.failureNotified === failure.taskId) return;
		const detail = failure.detail === undefined ? "" : `: ${failure.detail.slice(0, 300)}`;
		await this.#chat.send(
			threadId,
			`I couldn't finish that (${failure.reason}${detail}). Please try again.`,
			deliveryNonce(failure.taskId, -1),
		);
		await conversation.commit(async (tx) => {
			(await tx.doc(Delivery, conversationId)).failureNotified = failure.taskId;
		}, context);
	}

	#startTyping(conversationId: ConversationId, threadId: string): void {
		if (this.#typing.has(conversationId) || this.#closed) return;
		const tick = async () => {
			const live = await this.harness.snapshot(LiveDoc, conversationId, context);
			if (live?.run === undefined) {
				clearInterval(this.#typing.get(conversationId));
				this.#typing.delete(conversationId);
				return;
			}
			const working =
				live.generation !== undefined ||
				(live.tools ?? []).some((tool) => tool.status === "running") ||
				(live.compactions ?? []).length > 0;
			if (working) await this.#chat.typing(threadId);
		};
		const run = () => void tick().catch((error: unknown) => this.#log.warn(`Typing in ${threadId} failed:`, error));
		this.#typing.set(conversationId, setInterval(run, TYPING_INTERVAL_MS));
		// The first tick waits a moment for the submission's run to start.
		setTimeout(run, 250);
	}

	async threadOf(conversationId: ConversationId): Promise<string | undefined> {
		const info = await this.harness.snapshot(ThreadInfo, conversationId, context);
		return info === undefined || info.threadId === "" ? undefined : info.threadId;
	}

	async leave(conversationId: ConversationId): Promise<void> {
		const threadId = await this.threadOf(conversationId);
		if (threadId === undefined) throw new Error("This conversation has no Discord thread");
		await this.#chat.leave(threadId);
	}
}

/** Text of an assistant message worth posting: complete responses only, never a cut-off or failed attempt. */
function deliverableText(message: AssistantMessage | undefined): string {
	if (message === undefined) return "";
	if (message.stopReason === "aborted" || message.stopReason === "error") return "";
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

function coreExtension(options: GrookieOptions, grookie: () => Grookie) {
	const levels = options.thinkingLevels;
	const tools: ToolRegistration[] = [
		defineTool({
			name: "leave_thread",
			description:
				"Leave the current Discord thread so you stop receiving its messages. Use it only when people ask you to leave or the conversation is clearly over; never to end an ordinary answer.",
			parameters: obj({}),
			execute: async (_args, api) => {
				await grookie().leave(api.conversationId);
				return { output: [{ type: "text", text: "You left the thread." }], control: { terminate: true } };
			},
		}),
	];
	if (levels.length > 1) {
		tools.push(
			defineTool({
				name: "set_thinking_level",
				description: `Change how much you think before answering, from your next model request on. ${levels[0]} is the default; raise it only for tasks that need careful analysis.`,
				parameters: obj({ level: oneOf([...levels]) }),
				replay: "safe",
				execute: async (args, api, callContext) => {
					await api.commit((tx) => configure(tx, api.conversationId, { thinkingLevel: args.level }), callContext);
					return { output: [{ type: "text", text: `Thinking level is now ${args.level}.` }] };
				},
			}) as ToolRegistration,
		);
	}

	return defineExtension({
		name: "grookie",
		sections: [
			section("persona", () => PERSONA, { tag: false }),
			section("thread", async (input, renderContext: Context) => {
				const info = await input.read.snapshot(ThreadInfo, input.conversationId, renderContext);
				return info === undefined || info.name === "" ? undefined : `Discord thread: ${info.name}`;
			}),
			section("workspace", (input) =>
				input.env?.cwd === undefined
					? undefined
					: `Your file and shell tools work in ${input.env.cwd} on the company Mac Studio. Files there persist between conversations.`,
			),
		],
		tools,
	});
}
