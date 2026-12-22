/** One readable chat message, returned by the bridge's narrow history capability. */
export interface ChatMessage {
	messageId: string;
	authorId: string;
	authorName: string;
	authorBot: boolean;
	/** Creation time, in milliseconds. */
	createdAt: number;
	text: string;
}

/** What Grookie needs from the chat service. Discord implements it; tests use a fake. */
export interface ChatPort {
	/** Post a message. The same nonce must not post twice (Discord enforces this for a few minutes). */
	send(threadId: string, content: string, nonce: string): Promise<void>;
	/** Show the typing indicator for about ten seconds. */
	typing(threadId: string): Promise<void>;
	/** Add an emoji reaction to a message in the thread or its parent channel. */
	react(threadId: string, messageId: string, emoji: string): Promise<void>;
	/** Stop receiving the thread's messages unless mentioned again. */
	leave(threadId: string): Promise<void>;
	/** Read one message or a recent page, oldest first. The bridge enforces thread-read permissions. */
	getMessage(threadId: string, messageId: string): Promise<ChatMessage>;
	listMessages(threadId: string, options?: { limit?: number; before?: string }): Promise<ChatMessage[]>;
}

/** One chat message Grookie should answer, already checked against the allowed roles. */
export interface IncomingMessage extends ChatMessage {
	threadId: string;
	threadName: string;
	/** Present when this input is a notification about a reaction. */
	reaction?: { targetMessageId: string; emoji: string; target: ChatMessage };
	/** Synthetic lead-intake prose has no Discord message of its own. */
	synthetic?: boolean;
}
