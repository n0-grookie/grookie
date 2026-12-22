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
export const Delivery = defineDoc<{
	through: number;
	failureNotified: number;
	replyToMessageId?: string | null;
	replyPing?: boolean;
	suppressEmbeds?: boolean;
}>({
	kind: "grookie.delivery",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ through: 0, failureNotified: 0, replyToMessageId: null, replyPing: false, suppressEmbeds: false }),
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
	messageId: string;
	authorId: string;
	authorName: string;
	at: string;
	text: string;
	replyToMessageId?: string;
	reaction?: { targetMessageId: string; emoji: string };
};

/** How a Discord message shows in the transcript; the model sees the formatted text as the user message. */
export const DiscordMessageEntry = defineEntry<DiscordMessageData>("grookie.discord-message");
