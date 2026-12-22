import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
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
	type Extension,
	Harness,
	LiveDoc,
	type LiveState,
	type ModelRef,
	section,
	type Storage,
	type ToolExecutionApi,
	type ToolRegistration,
	type Tx,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { arr, bool, int, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";

import type { ChatMessage, ChatPort, IncomingMessage } from "./chat.ts";
import type { ThinkingLevel } from "./config.ts";
import { deliveryNonce, formatForModel, formatTimestamp, splitForDiscord } from "./format.ts";
import { WorkspacePlugins } from "./plugins.ts";
import {
	Delivery,
	DiscordMessageEntry,
	type DiscordMessageData,
	LeadIntake,
	ThreadConversation,
	ThreadCounters,
	ThreadEntityById,
	ThreadEntityByKey,
	ThreadInfo,
} from "./state.ts";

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
	workspaceDir: string;
	thinkingLevels: readonly ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel | undefined;
	extensions?: readonly Extension[];
	log?: Log;
}

const PERSONA = `You are Grookie, a calm and useful companion in the company Discord.
You answer messages in Discord threads. Messages look like [msg12 Philipp]: Hi! and reactions like
[ev34 rklaehn reacted with :wave: to msg12]. Joining a thread does not inject its earlier history; in code mode, use
tools.thread.messages() to inspect it on demand, and tools.thread.message({ id: "msg12" }) or
tools.thread.event({ id: "ev34" }) for immutable metadata snapshots. Several people may talk in one thread; address
them by name when it helps. Write your replies as plain messages, without a timestamp or name in front. Not every message or reaction needs an answer: when an event is directed at
someone else or needs no response, call stay_silent instead of writing a reply. Use react_to_message for an emoji
response; it ends the run, so include any text you want posted in that same assistant message.
Use your tools when they help answer or complete a task. Never claim to have done something or checked a source you
could not. Keep answers suitable for a shared thread: concise, clear, and considerate. Discord renders Markdown.`;

/**
 * Grookie's core: one durable Harness whose conversations are Discord threads.
 *
 * - Intake submits each Discord message with its message ID as the request ID, so a message seen twice (live and in
 *   catch-up, or before and after a restart) is answered once.
 * - Delivery is an outbox: every committed assistant text, and every failed run, is posted in order, and a
 *   per-conversation cursor records what was posted. A restart posts whatever the cursor has not passed.
 * - Runs and tool calls interrupted by a restart continue on open (`harness.resume()`).
 */
export class Grookie {
	readonly harness: Harness;
	readonly #chat: ChatPort;
	readonly #options: GrookieOptions;
	readonly #plugins: WorkspacePlugins;
	readonly #codemode: CodemodeSandbox;
	readonly #log: Log;
	/** Per-thread queue, so a thread's conversation is created once. */
	readonly #threadLocks = new Map<string, Promise<unknown>>();
	/** Conversations being delivered; `again` asks the running pass for another round. */
	readonly #delivery = new Map<ConversationId, { again: boolean; timer?: NodeJS.Timeout }>();
	readonly #typing = new Map<ConversationId, NodeJS.Timeout>();
	#observer: { detach(): void } | undefined;
	#closed = false;

	private constructor(harness: Harness, options: GrookieOptions, plugins: WorkspacePlugins, codemode: CodemodeSandbox) {
		this.harness = harness;
		this.#chat = options.chat;
		this.#options = options;
		this.#plugins = plugins;
		this.#codemode = codemode;
		this.#log = options.log ?? console;
	}

	static async open(options: GrookieOptions): Promise<Grookie> {
		const log = options.log ?? console;
		const registry = createRegistry();
		const plugins = new WorkspacePlugins(options.workspaceDir, registry, log);
		const codemode = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
		registry.install(CodingTools);
		registry.install(createToolSearchExtension());
		registry.install(createCodemodeExtension({ sandbox: codemode, models: false }));
		registry.install(coreExtension(options));
		registry.install(threadExtension(options));
		registry.install(plugins.extension());
		for (const extension of options.extensions ?? []) registry.install(extension);
		await plugins.reload();

		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
				env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? options.workspaceDir }),
				identity: { attribution: null },
				settings: {
					// Place every waiting Discord steer at the next boundary, not one per turn.
					steeringMode: "all",
					retry: { maxRetries: 3 },
					// A failed run must not strand the messages queued behind it.
					afterFailedRun: "continue",
				},
				onReport: (report) => log.warn(`[durable] ${report.kind}:`, report.error),
			},
			context,
		);
		const grookie = new Grookie(harness, options, plugins, codemode);
		grookie.#start();
		return grookie;
	}

	/** Answer a chat message. Safe to call more than once for the same message. */
	async ingest(message: IncomingMessage): Promise<void> {
		const conversation = await this.#conversationFor(message);
		const data = await conversation.commit((tx) => intakeData(tx, conversation.id, message), context);
		await conversation.submit(
			{
				type: "input",
				content: formatForModel(data),
				requestId: `discord:${message.messageId}`,
				whenBusy: "steer",
				onAbort: "keep",
				entry: { kind: DiscordMessageEntry.kind, data },
			},
			context,
		);
	}

	/** The conversation answering a thread, if there is one. */
	async conversationOf(threadId: string): Promise<Conversation | undefined> {
		const mapping = await this.harness.snapshot(ThreadConversation, threadId, context);
		if (mapping?.conversationId == null) return undefined;
		return this.harness.conversation(mapping.conversationId as ConversationId, context);
	}

	/** Whether a lead-intake thread has already been started for this flagged Discord message. */
	async hasLeadIntake(messageId: string): Promise<boolean> {
		const record = await this.harness.snapshot(LeadIntake, messageId, context);
		return record?.threadId != null;
	}

	/** Record a started lead-intake thread so re-reacting never opens a second one. */
	async markLeadIntake(messageId: string, threadId: string): Promise<void> {
		await this.harness.commit(async (tx) => {
			const record = await tx.doc(LeadIntake, messageId, null);
			record.threadId = threadId;
		}, context);
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#observer?.detach();
		for (const timer of this.#typing.values()) clearInterval(timer);
		this.#typing.clear();
		for (const state of this.#delivery.values()) if (state.timer !== undefined) clearTimeout(state.timer);
		this.#delivery.clear();
		await this.harness.close(context);
		await this.#codemode.close();
		await this.#plugins.close();
	}

	/** Follow new assistant entries and live state as they commit, resume work, and deliver what is left. */
	#start(): void {
		this.#observer = this.harness.observeCommits({
			advance: (publication) => {
				// observeCommits forbids re-entrant Session calls inside advance; defer to a microtask.
				const toDeliver = new Set<ConversationId>();
				const liveUpdates = new Map<ConversationId, LiveState>();
				for (const change of publication.changes) {
					if (change.type === "entry" && change.value.kind === AssistantEntry.kind) {
						toDeliver.add(change.value.conversationId);
					} else if (
						change.type === "document" &&
						change.kind === "change" &&
						change.record.kind === LiveDoc.definition.kind &&
						change.conversationId !== undefined
					) {
						const live = change.value as LiveState;
						liveUpdates.set(change.conversationId, live);
						if (live.runFailure !== undefined) toDeliver.add(change.conversationId);
					}
				}
				if (toDeliver.size === 0 && liveUpdates.size === 0) return;
				queueMicrotask(() => {
					if (this.#closed) return;
					for (const id of toDeliver) this.#scheduleDelivery(id);
					for (const [id, live] of liveUpdates) this.#syncTyping(id, live);
				});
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
			if (this.#closed) return;
			if ((await this.#threadOf(id)) === undefined) continue;
			this.#scheduleDelivery(id);
			this.#syncTyping(id, await this.harness.snapshot(LiveDoc, id, context));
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

	/** The thread's conversation; created on the first message, with any stored turn limit cleared on every open. */
	async #findOrCreate(message: IncomingMessage): Promise<Conversation> {
		const id = await this.harness.commit(async (tx) => {
			const mapping = await tx.doc(ThreadConversation, message.threadId, null);
			if (mapping.conversationId !== null) {
				const existing = mapping.conversationId as ConversationId;
				await configure(tx, existing, { maxTurns: null });
				return existing;
			}
			const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const level = this.#options.defaultThinkingLevel;
			await configure(tx, created.id, {
				model: this.#options.model,
				cwd: this.#options.workspaceDir,
				maxTurns: null,
				...(level === undefined ? {} : { thinkingLevel: level }),
			});
			const info = await tx.doc(ThreadInfo, created.id);
			info.threadId = message.threadId;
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
		const threadId = await this.#threadOf(conversationId);
		const conversation = await this.harness.conversation(conversationId, context);
		if (threadId === undefined || conversation === undefined) return;
		const delivery = await this.harness.snapshot(Delivery, conversationId, context);
		const through = delivery?.through ?? 0;
		const failureNotified = delivery?.failureNotified ?? 0;

		const advance = (to: number) =>
			conversation.commit(async (tx) => {
				const doc = await tx.doc(Delivery, conversationId);
				if (to > doc.through) doc.through = to;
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
		if (failure === undefined || QUIET_FAILURES.has(failure.reason) || failureNotified === failure.taskId) return;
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

	#syncTyping(conversationId: ConversationId, live: LiveState | undefined): void {
		const working =
			!this.#closed &&
			live?.run !== undefined &&
			(live.generation !== undefined ||
				(live.tools ?? []).some((tool) => tool.status === "running") ||
				(live.compactions ?? []).length > 0);
		if (!working) {
			const timer = this.#typing.get(conversationId);
			if (timer !== undefined) {
				clearInterval(timer);
				this.#typing.delete(conversationId);
			}
			return;
		}
		if (this.#typing.has(conversationId)) return;
		const pulse = () =>
			void this.#threadOf(conversationId)
				.then((threadId) => (threadId === undefined || this.#closed ? undefined : this.#chat.typing(threadId)))
				.catch((error: unknown) => this.#log.warn(`Typing in conversation ${conversationId} failed:`, error));
		this.#typing.set(conversationId, setInterval(pulse, TYPING_INTERVAL_MS));
		pulse();
	}

	async #threadOf(conversationId: ConversationId): Promise<string | undefined> {
		const info = await this.harness.snapshot(ThreadInfo, conversationId, context);
		return info === undefined || info.threadId === "" ? undefined : info.threadId;
	}
}

/** Text of an assistant message worth posting: complete responses only, never a cut-off or failed attempt. */
function deliverableText(message: AssistantMessage | undefined): string {
	if (message === undefined) return "";
	if (message.stopReason === "aborted" || message.stopReason === "error") return "";
	if (message.content.some((block) => block.type === "toolCall" && block.name === "stay_silent")) return "";
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

type NewThreadEntity = Omit<DiscordMessageData, "id">;
type StoredThreadEntity = DiscordMessageData & { id: string };

function dataOf(message: ChatMessage): NewThreadEntity {
	return {
		messageId: message.messageId,
		authorId: message.authorId,
		authorName: message.authorName,
		authorBot: message.authorBot,
		at: formatTimestamp(message.createdAt),
		text: message.text,
	};
}

async function intakeData(tx: Tx, conversationId: ConversationId, message: IncomingMessage): Promise<DiscordMessageData> {
	if (message.synthetic === true) return dataOf(message);
	if (message.reaction !== undefined) {
		const target = await internEntity(
			tx,
			conversationId,
			`message:${message.reaction.targetMessageId}`,
			"message",
			dataOf(message.reaction.target),
		);
		return internEntity(tx, conversationId, `event:${message.messageId}`, "event", {
			...dataOf(message),
			reaction: {
				targetId: target.id,
				targetMessageId: message.reaction.targetMessageId,
				emoji: message.reaction.emoji,
			},
		});
	}
	return internEntity(tx, conversationId, `message:${message.messageId}`, "message", dataOf(message));
}

/** Return the first snapshot for an external key, allocating its local ID and mappings in this commit if new. */
async function internEntity(
	tx: Tx,
	conversationId: ConversationId,
	key: string,
	kind: "message" | "event",
	data: NewThreadEntity,
): Promise<StoredThreadEntity> {
	const byKey = await tx.doc(ThreadEntityByKey, conversationId, key, { id: "" });
	if (byKey.id !== "") {
		const existing = await tx.doc(ThreadEntityById, conversationId, byKey.id, { key, data: { ...data, id: byKey.id } });
		return copyJson({ ...existing.data, id: byKey.id }) as StoredThreadEntity;
	}
	const counters = await tx.doc(ThreadCounters, conversationId);
	let id: string;
	if (kind === "message") {
		counters.messages += 1;
		id = `msg${counters.messages}`;
	} else {
		counters.events += 1;
		id = `ev${counters.events}`;
	}
	byKey.id = id;
	const entity = await tx.doc(ThreadEntityById, conversationId, id, { key, data: { ...data, id } });
	return copyJson({ ...entity.data, id }) as StoredThreadEntity;
}

async function discordMessageId(id: string, api: ToolExecutionApi, context: Context): Promise<string> {
	const entity = await api.snapshot(ThreadEntityById, api.conversationId, id, context);
	if (entity === undefined || entity.data.reaction !== undefined) throw new Error(`Unknown thread message ${id}`);
	return entity.data.messageId;
}

function coreExtension(options: GrookieOptions): Extension {
	const levels = options.thinkingLevels;
	const tools: ToolRegistration[] = [
		defineTool({
			name: "react_to_message",
			description:
				"Add an emoji reaction to a message and end the run. Identify it with either a local msg… id or a raw discordId. Call it by itself; include any reply text in the same assistant message, since no text means no Discord post.",
			parameters: union([
				obj({ emoji: str({ minLength: 1, maxLength: 128 }), id: str({ pattern: "^msg[1-9][0-9]*$" }) }),
				obj({ emoji: str({ minLength: 1, maxLength: 128 }), discordId: str({ minLength: 1 }) }),
			]),
			execute: async (args, api, callContext) => {
				const info = await api.snapshot(ThreadInfo, api.conversationId, callContext);
				if (info === undefined || info.threadId === "") throw new Error("This conversation has no Discord thread");
				const messageId = "id" in args ? await discordMessageId(args.id, api, callContext) : args.discordId;
				await options.chat.react(info.threadId, messageId, args.emoji);
				return {
					output: [{ type: "text", text: `Reacted with ${args.emoji} to message ${messageId}.` }],
					control: { terminate: true },
				};
			},
		}),
		defineTool({
			name: "stay_silent",
			description:
				"End the run without posting a Discord message. Call it by itself when the latest message or reaction is directed at someone else or needs no response; never use it to avoid an ordinary answer.",
			parameters: obj({}),
			execute: async () => ({
				output: [{ type: "text", text: "Staying silent; no Discord message posted." }],
				control: { terminate: true },
			}),
		}),
		defineTool({
			name: "leave_thread",
			description:
				"Leave the current Discord thread so you stop receiving its messages. Use it only when people ask you to leave or the conversation is clearly over; never to end an ordinary answer.",
			parameters: obj({}),
			execute: async (_args, api, callContext) => {
				const info = await api.snapshot(ThreadInfo, api.conversationId, callContext);
				if (info === undefined || info.threadId === "") throw new Error("This conversation has no Discord thread");
				await options.chat.leave(info.threadId);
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

type ThreadMessageValue = {
	id: string;
	discordId: string;
	authorId: string;
	authorName: string;
	authorBot: boolean;
	at: string;
	text: string;
};

type ThreadEventValue = {
	id: string;
	eventId: string;
	authorId: string;
	authorName: string;
	authorBot: boolean;
	at: string;
	reaction: { targetId: string; targetDiscordId: string; emoji: string };
};

const threadMessageSchema = obj({
	id: str({ description: "Stable thread-local msg… ID." }),
	discordId: str({ description: "Raw Discord message ID; use fetchMessage with this explicit namespace." }),
	authorId: str(),
	authorName: str(),
	authorBot: bool(),
	at: str({ description: "Creation time, formatted as YYYY-MM-DD HH:MM UTC." }),
	text: str(),
});

const threadEventSchema = obj({
	id: str({ description: "Stable thread-local ev… ID." }),
	eventId: str({ description: "Reaction-event deduplication ID." }),
	authorId: str(),
	authorName: str(),
	authorBot: bool(),
	at: str({ description: "Reaction time, formatted as YYYY-MM-DD HH:MM UTC." }),
	reaction: obj({
		targetId: str({ description: "Thread-local msg… ID of the reacted-to message." }),
		targetDiscordId: str({ description: "Raw Discord ID of the reacted-to message." }),
		emoji: str(),
	}),
});

function messageValue(data: DiscordMessageData): ThreadMessageValue {
	if (data.id === undefined || data.reaction !== undefined) throw new Error("This snapshot is not a thread message");
	return {
		id: data.id,
		discordId: data.messageId,
		authorId: data.authorId,
		authorName: data.authorName,
		authorBot: data.authorBot,
		at: data.at,
		text: data.text,
	};
}

function eventValue(data: DiscordMessageData): ThreadEventValue {
	if (data.id === undefined || data.reaction === undefined) throw new Error("This snapshot is not a thread event");
	return {
		id: data.id,
		eventId: data.messageId,
		authorId: data.authorId,
		authorName: data.authorName,
		authorBot: data.authorBot,
		at: data.at,
		reaction: {
			targetId: data.reaction.targetId,
			targetDiscordId: data.reaction.targetMessageId,
			emoji: data.reaction.emoji,
		},
	};
}

function threadExtension(options: GrookieOptions): Extension {
	const result = (value: ThreadMessageValue | ThreadEventValue | ThreadMessageValue[]) => ({
		output: [{ type: "text" as const, text: JSON.stringify(value) }],
		structuredOutput: value,
	});
	const info = async (api: ToolExecutionApi, context: Context) => {
		const thread = await api.snapshot(ThreadInfo, api.conversationId, context);
		if (thread === undefined || thread.threadId === "") throw new Error("This conversation has no Discord thread");
		return thread;
	};

	return defineExtension({
		name: "grookie-thread",
		namespace: {
			name: "thread",
			description: "Read immutable snapshots of Discord thread messages and reaction events.",
			instructions:
				"Local ids are canonical strings: message({ id: \"msg12\" }) and event({ id: \"ev34\" }). messages() returns up to 50 recent messages, oldest first; limit is 1–100 and beforeDiscordId pages older raw Discord IDs. fetchMessage({ discordId }) is the separate raw-Discord fetch. IDs and first-observed snapshots stay stable across calls and restarts. Reading history never submits it as a new turn.",
		},
		tools: [
			defineTool({
				name: "thread__messages",
				description: "List recent Discord thread messages as immutable structured snapshots, oldest first.",
				parameters: obj({
					limit: opt(int({ minimum: 1, maximum: 100, default: 50 })),
					beforeDiscordId: opt(str({ description: "Raw Discord message ID; return messages older than this one." })),
				}),
				structuredOutputSchema: arr(threadMessageSchema),
				callers: ["tools"],
				replay: "safe",
				execute: async (args, api, context) => {
					const thread = await info(api, context);
					const messages = await options.chat.listMessages(thread.threadId, {
						limit: args.limit ?? 50,
						...(args.beforeDiscordId === undefined ? {} : { before: args.beforeDiscordId }),
					});
					const values = await api.commit(async (tx) => {
						const snapshots: StoredThreadEntity[] = [];
						for (const message of messages) {
							snapshots.push(
								await internEntity(tx, api.conversationId, `message:${message.messageId}`, "message", dataOf(message)),
							);
						}
						return snapshots;
					}, context);
					return result(values.map(messageValue));
				},
			}),
			defineTool({
				name: "thread__message",
				description: "Get one immutable message snapshot by its canonical local msg ID.",
				parameters: obj({ id: str({ pattern: "^msg[1-9][0-9]*$" }) }),
				structuredOutputSchema: threadMessageSchema,
				callers: ["tools"],
				replay: "safe",
				execute: async (args, api, context) => {
					await info(api, context);
					const entity = await api.snapshot(ThreadEntityById, api.conversationId, args.id, context);
					if (entity === undefined || entity.data.reaction !== undefined) {
						throw new Error(`Unknown thread message ${args.id}; call tools.thread.messages() to list readable history`);
					}
					return result(messageValue(entity.data));
				},
			}),
			defineTool({
				name: "thread__fetch_message",
				description: "Fetch one raw Discord message ID on demand and return its stable local snapshot.",
				parameters: obj({ discordId: str({ minLength: 1 }) }),
				structuredOutputSchema: threadMessageSchema,
				callers: ["tools"],
				replay: "safe",
				execute: async (args, api, context) => {
					const thread = await info(api, context);
					const message = await options.chat.getMessage(thread.threadId, args.discordId);
					const value = await api.commit(
						(tx) => internEntity(tx, api.conversationId, `message:${message.messageId}`, "message", dataOf(message)),
						context,
					);
					return result(messageValue(value));
				},
			}),
			defineTool({
				name: "thread__event",
				description: "Get one immutable reaction-event snapshot by its canonical local ev ID.",
				parameters: obj({ id: str({ pattern: "^ev[1-9][0-9]*$" }) }),
				structuredOutputSchema: threadEventSchema,
				callers: ["tools"],
				replay: "safe",
				execute: async (args, api, context) => {
					await info(api, context);
					const entity = await api.snapshot(ThreadEntityById, api.conversationId, args.id, context);
					if (entity === undefined || entity.data.reaction === undefined) throw new Error(`Unknown thread event ${args.id}`);
					return result(eventValue(entity.data));
				},
			}),
		],
	});
}
