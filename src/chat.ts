/** What Grookie needs from the chat service. Discord implements it; tests use a fake. */
export interface ChatPort {
	/** Post a message. The same nonce must not post twice (Discord enforces this for a few minutes). */
	send(threadId: string, content: string, nonce: string): Promise<void>;
	/** Show the typing indicator for about ten seconds. */
	typing(threadId: string): Promise<void>;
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
}
