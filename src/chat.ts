export interface SendOptions {
	replyToMessageId?: string;
	replyPing?: boolean;
	suppressEmbeds?: boolean;
}

/** What Grookie needs from the chat service. Discord implements it; tests use a fake. */
export interface ChatPort {
	/** Post a message. The same nonce must not post twice (Discord enforces this for a few minutes). */
	send(threadId: string, content: string, nonce: string, options?: SendOptions): Promise<void>;
	/** Show the typing indicator for about ten seconds. */
	typing(threadId: string): Promise<void>;
	/** Add an emoji reaction to a message in the thread or its parent channel. */
	react(threadId: string, messageId: string, emoji: string): Promise<void>;
	/** Stop receiving the thread's messages unless mentioned again. */
	leave(threadId: string): Promise<void>;
}

/** One chat message Grookie should answer, already checked against the allowed roles. */
export interface IncomingMessage {
	threadId: string;
	threadName: string;
	messageId: string;
	authorId: string;
	authorName: string;
	/** Creation time, in milliseconds. */
	createdAt: number;
	text: string;
	/** Discord message an answer should reply to; absent for synthetic inputs. */
	replyToMessageId?: string;
	/** Present when this input is a notification about a reaction. */
	reaction?: { targetMessageId: string; emoji: string };
}
