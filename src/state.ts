import { defineDoc, defineDocFamily, defineEntry } from "@earendil-works/pi-durable";

/** Which conversation answers a Discord thread. Keyed by thread ID; written in the commit that creates the conversation. */
export const ThreadConversation = defineDocFamily<{ conversationId: number | null }, null>({
	kind: "grookie.thread-conversation",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ conversationId: null }),
	checkpointWhen: () => true,
});

/** The Discord thread a conversation answers, read by delivery and by tools that act on the thread. */
export const ThreadInfo = defineDoc<{ threadId: string; name: string }>({
	kind: "grookie.thread-info",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ threadId: "", name: "" }),
	checkpointWhen: () => true,
});

/**
 * The newest entry whose text has been posted to Discord. Delivery posts entries after it and advances it, so a
 * restart re-sends at most the entry it was posting (Discord drops the repeat by its nonce for a few minutes).
 */
export const Delivery = defineDoc<{ through: number; failureNotified: number }>({
	kind: "grookie.delivery",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ through: 0, failureNotified: 0 }),
	checkpointWhen: () => true,
});

/** Lead intake threads already started, keyed by the flagged Discord message ID. Never pruned. */
export const LeadIntake = defineDocFamily<{ threadId: string | null }, null>({
	kind: "grookie.lead-intake",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ threadId: null }),
	checkpointWhen: () => true,
});

export type DiscordMessageData = {
	/** Thread-local ID (msg… or ev…); absent only for synthetic lead-intake prose. */
	id?: string;
	/** Discord message ID, or the deduplication ID of a reaction event. */
	messageId: string;
	authorId: string;
	authorName: string;
	authorBot: boolean;
	at: string;
	text: string;
	reaction?: { targetId: string; targetMessageId: string; emoji: string };
};

/** How a Discord message shows in the transcript; the model sees the formatted text as the user message. */
export const DiscordMessageEntry = defineEntry<DiscordMessageData>("grookie.discord-message");

/** Independent per-thread sequences for message and reaction-event IDs. */
export const ThreadCounters = defineDoc<{ messages: number; events: number }>({
	kind: "grookie.thread-counters",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ messages: 0, events: 0 }),
	checkpointWhen: () => true,
});

/** External Discord/deduplication key to thread-local ID. An empty ID is allocated in the same commit. */
export const ThreadEntityByKey = defineDocFamily<{ id: string }, { id: string }>({
	kind: "grookie.thread-entity-by-key",
	version: 1,
	scope: "conversation",
	family: true,
	history: "rewindable",
	fork: "asOf",
	initial: (seed) => seed,
	checkpointWhen: () => true,
});

type ThreadEntityRecord = { key: string; data: DiscordMessageData };

/** Thread-local ID to its immutable first-observed snapshot and external key. */
export const ThreadEntityById = defineDocFamily<ThreadEntityRecord, ThreadEntityRecord>({
	kind: "grookie.thread-entity-by-id",
	version: 1,
	scope: "conversation",
	family: true,
	history: "rewindable",
	fork: "asOf",
	initial: (seed) => seed,
	checkpointWhen: () => true,
});
