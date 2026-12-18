/** What Grookie needs from the chat service. Discord implements it; tests use a fake. */
export interface ChatPort {
	/** Post a message. The same nonce must not post twice (Discord enforces this for a few minutes). */
	send(threadId: string, content: string, nonce: string): Promise<void>;
	/** Show the typing indicator for about ten seconds. */
	typing(threadId: string): Promise<void>;
	/** Stop receiving the thread's messages unless mentioned again. */
	leave(threadId: string): Promise<void>;
	/** Ask the thread's admins to approve or deny a request; their answer reaches `Grookie.decide()` with `taskId`. */
	askApproval(threadId: string, request: ApprovalRequest): Promise<void>;
}

export interface ApprovalRequest {
	/** The parked tool call that waits for the answer. */
	taskId: number;
	title: string;
	/** Markdown shown with the request: what will run or be installed, pinned versions, hashes. */
	body: string;
	nonce: string;
}

/** One chat message Grookie should answer, already checked against the allowed roles. */
export interface IncomingMessage {
	threadId: string;
	guildId: string;
	threadName: string;
	messageId: string;
	authorId: string;
	authorName: string;
	/** Creation time, in milliseconds. */
	createdAt: number;
	text: string;
}
