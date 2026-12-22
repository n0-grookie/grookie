import { createHash } from "node:crypto";

export const DISCORD_MESSAGE_LIMIT = 2_000;

export function stripMention(content: string, botId: string): string {
	return content
		.replace(new RegExp(`<@!?${botId}>`, "g"), "")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.trim();
}

export function formatTimestamp(timestamp: number): string {
	return `${new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The user message the model sees for one Discord message or reaction notification. */
export function formatForModel(message: {
	authorName: string;
	at: string;
	text: string;
	messageId: string;
	reaction?: { targetMessageId: string; emoji: string };
}): string {
	if (message.reaction !== undefined) {
		return `[${message.authorName} reacted with ${message.reaction.emoji} to msg${message.reaction.targetMessageId}]`;
	}
	if (message.messageId.startsWith("lead-intake:")) return `[${message.at}] ${message.authorName}: ${message.text}`;
	return `[msg${message.messageId} ${message.authorName}]: ${message.text}`;
}

/** A Discord nonce (at most 25 characters) that is the same every time one piece of one entry is posted. */
export function deliveryNonce(entryId: number, chunk: number): string {
	return createHash("sha256").update(`${entryId}:${chunk}`).digest("base64url").slice(0, 25);
}

/**
 * Split text into Discord-sized messages: at paragraph or line breaks where possible, and with code fences closed at
 * the end of a piece and reopened (with their language) at the start of the next.
 */
export function splitForDiscord(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
	const chunks: string[] = [];
	let rest = text.trim();
	let reopen = "";
	while (rest.length > 0) {
		const room = limit - reopen.length;
		if (rest.length <= room) {
			chunks.push(reopen + rest);
			break;
		}
		// Leave room to close a fence that is open at the cut.
		const budget = room - 4;
		let cut = rest.lastIndexOf("\n\n", budget);
		if (cut < budget / 2) cut = rest.lastIndexOf("\n", budget);
		if (cut < budget / 2) cut = rest.lastIndexOf(" ", budget);
		if (cut <= 0) cut = budget;
		const piece = reopen + rest.slice(0, cut).trimEnd();
		const fence = openFence(piece);
		chunks.push(fence === undefined ? piece : `${piece}\n\`\`\``);
		reopen = fence === undefined ? "" : `${fence}\n`;
		rest = rest.slice(cut).replace(/^\n+/, "").replace(/^ /, "");
	}
	return chunks;
}

/** The opening line of the code fence left open at the end of `text`, if any. */
function openFence(text: string): string | undefined {
	let open: string | undefined;
	for (const line of text.split("\n")) {
		const match = /^\s*(`{3,})(.*)$/.exec(line);
		if (match === null) continue;
		open = open === undefined ? `\`\`\`${match[2]?.trim() ?? ""}` : undefined;
	}
	return open;
}
