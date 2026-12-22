import {
	type AnyThreadChannel,
	ChannelType,
	Client,
	type ClientOptions,
	Events,
	ForumChannel,
	GatewayIntentBits,
	type Guild,
	type GuildBasedChannel,
	type GuildMember,
	MediaChannel,
	type Message,
	type MessageReaction,
	NewsChannel,
	type PartialMessageReaction,
	type PartialUser,
	Partials,
	PermissionFlagsBits,
	SnowflakeUtil,
	TextChannel,
	type ThreadAutoArchiveDuration,
	type ThreadChannel,
	type User,
} from "discord.js";

import type { ChatMessage, ChatPort, IncomingMessage } from "./chat.ts";
import type { Config } from "./config.ts";
import { formatTimestamp, stripMention } from "./format.ts";
import {
	emojiDisplay,
	leadPointer,
	leadSeedTurn,
	leadThreadName,
	matchLeadReaction,
	type LeadIntakeConfig,
	type LeadSource,
} from "./leads.ts";

const PAGE_SIZE = 100;
const READ_HISTORY = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] as const;

type HistoryChannel = TextChannel | NewsChannel | AnyThreadChannel;
type ThreadParent = TextChannel | NewsChannel | ForumChannel | MediaChannel;
type Log = Pick<Console, "log" | "warn" | "error">;

export interface LeadIntakeStore {
	hasLeadIntake(messageId: string): Promise<boolean>;
	markLeadIntake(messageId: string, threadId: string): Promise<void>;
}

/**
 * `partials` is what makes a lead flag on an old message arrive at all: discord.js
 * drops MESSAGE_REACTION_ADD silently when the message is not cached and no Message
 * partial is configured. `#considerReaction` fetches whatever arrives partial.
 */
export const CLIENT_OPTIONS: ClientOptions = {
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.MessageContent,
		GatewayIntentBits.GuildMessageReactions,
	],
	partials: [Partials.Message, Partials.Reaction, Partials.User],
};

/**
 * Discord side of Grookie: turns messages (and lead-flag reactions) from allowed members into
 * submissions and posts what Grookie says. Holds no durable state of its own.
 */
export class DiscordBridge implements ChatPort {
	readonly client = new Client(CLIENT_OPTIONS);
	readonly #config: Config;
	readonly #log: Log;
	readonly #inFlightLeads = new Set<string>();
	readonly #inFlightReactions = new Set<string>();
	#onMessage: ((message: IncomingMessage) => Promise<void>) | undefined;
	#leadStore: LeadIntakeStore | undefined;
	#catchUp: Promise<void> | undefined;
	#stopping = false;

	constructor(config: Config, log: Log = console) {
		this.#config = config;
		this.#log = log;
	}

	/** Connect and start handling events. Every (re)identify scans recent messages for ones missed while away. */
	async start(
		onMessage: (message: IncomingMessage) => Promise<void>,
		leadStore?: LeadIntakeStore,
	): Promise<void> {
		this.#onMessage = onMessage;
		this.#leadStore = leadStore;
		this.client.on(Events.ShardReady, () => {
			this.#log.log(
				`ready pid=${process.pid} model=${this.#config.model.id} user=${this.client.user?.tag ?? "unknown"} ts=${new Date().toISOString()}`,
			);
			const lead = this.#config.leadIntake;
			if (lead) {
				const triggers = lead.reactions.map((r) => r.display).join(" ");
				this.#log.log(`Lead intake armed: ${triggers} in channel ${lead.channelId}`);
			}
			this.#catchUp ??= this.#scanRecent()
				.catch((error: unknown) => this.#log.error("Catch-up failed:", error))
				.finally(() => {
					this.#catchUp = undefined;
				});
		});
		this.client.on(Events.MessageCreate, (message) => {
			void this.#consider(message, Date.now() - this.#config.catchUpMs).catch((error: unknown) =>
				this.#log.error(`Failed to handle message ${message.id}:`, error),
			);
		});
		this.client.on(Events.MessageReactionAdd, (reaction, user) => {
			void this.#considerReaction(reaction, user).catch((error: unknown) =>
				this.#log.error(`Failed to handle reaction on ${reaction.message.id}:`, error),
			);
		});
		await this.client.login(this.#config.discordToken);
	}

	async stop(): Promise<void> {
		this.#stopping = true;
		await this.client.destroy();
	}

	// ─── ChatPort ────────────────────────────────────────────────────────────

	async send(threadId: string, content: string, nonce: string): Promise<void> {
		const thread = await this.#thread(threadId);
		await thread.send({ content, nonce, enforceNonce: true, allowedMentions: { parse: [] } });
	}

	async typing(threadId: string): Promise<void> {
		await (await this.#thread(threadId)).sendTyping();
	}

	async react(threadId: string, messageId: string, emoji: string): Promise<void> {
		const thread = await this.#thread(threadId);
		let message: Message;
		try {
			message = await thread.messages.fetch(messageId);
		} catch (error) {
			const parent = thread.parent;
			if (parent === null || !("messages" in parent)) throw error;
			message = await parent.messages.fetch(messageId);
		}
		await message.react(emoji);
	}

	async leave(threadId: string): Promise<void> {
		await (await this.#thread(threadId)).leave();
	}

	async getMessage(threadId: string, messageId: string): Promise<ChatMessage> {
		const me = this.client.user;
		if (me === null) throw new Error("Discord is not ready");
		const thread = await this.#readableThread(threadId);
		return toChatMessage(await thread.messages.fetch(messageId), me.id);
	}

	async listMessages(threadId: string, options?: { limit?: number; before?: string }): Promise<ChatMessage[]> {
		const me = this.client.user;
		if (me === null) throw new Error("Discord is not ready");
		const thread = await this.#readableThread(threadId);
		const limit = Math.min(100, Math.max(1, options?.limit ?? 50));
		const page = await thread.messages.fetch({ limit, ...(options?.before === undefined ? {} : { before: options.before }) });
		const messages = [...page.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
		return Promise.all(messages.map((message) => toChatMessage(message, me.id)));
	}

	// ─── Intake ──────────────────────────────────────────────────────────────

	async #consider(message: Message, cutoff: number): Promise<void> {
		const me = this.client.user;
		if (this.#stopping || me === null || this.#onMessage === undefined) return;
		if (!(await isCandidate(message, me.id, cutoff))) return;
		const member = await memberOf(message);
		if (member === null || !hasRole(member, this.#config.allowedRoleIds)) return;

		const thread = await this.#ensureThread(message, me.id);
		await this.#onMessage(await toIncoming(message, thread, me.id));
	}

	async #considerReaction(
		rawReaction: MessageReaction | PartialMessageReaction,
		reactor: User | PartialUser,
	): Promise<void> {
		const me = this.client.user;
		if (this.#stopping || me === null || this.#onMessage === undefined || reactor.bot || reactor.id === me.id) return;
		const lead = this.#config.leadIntake;
		if (lead !== undefined && matchLeadReaction(rawReaction.emoji, lead) !== undefined) {
			await this.#considerLeadReaction(rawReaction, reactor, lead, me.id);
			return;
		}
		await this.#considerAgentReaction(rawReaction, reactor, me.id);
	}

	async #considerLeadReaction(
		rawReaction: MessageReaction | PartialMessageReaction,
		reactor: User | PartialUser,
		lead: LeadIntakeConfig,
		botId: string,
	): Promise<void> {
		const messageId = rawReaction.message.id;
		if (this.#inFlightLeads.has(messageId)) return;
		if (this.#leadStore !== undefined && (await this.#leadStore.hasLeadIntake(messageId))) return;

		this.#inFlightLeads.add(messageId);
		try {
			const message = await rawReaction.message.fetch();
			if (message.author.bot || message.guild === null) return;

			const member = await message.guild.members.fetch(reactor.id).catch(() => null);
			if (member === null || !hasRole(member, this.#config.allowedRoleIds)) {
				this.#log.log(`Ignoring lead-flag reaction on ${messageId} from ${reactor.id}: no allowed role`);
				return;
			}

			await this.#startLeadIntake(message, member.displayName, lead, emojiDisplay(rawReaction.emoji), botId);
		} finally {
			this.#inFlightLeads.delete(messageId);
		}
	}

	async #considerAgentReaction(
		rawReaction: MessageReaction | PartialMessageReaction,
		reactor: User | PartialUser,
		botId: string,
	): Promise<void> {
		const emojiKey = rawReaction.emoji.id ?? rawReaction.emoji.name ?? "unknown";
		const eventId = `reaction:${rawReaction.message.id}:${reactor.id}:${emojiKey}`;
		if (this.#inFlightReactions.has(eventId)) return;
		this.#inFlightReactions.add(eventId);
		try {
			const message = await rawReaction.message.fetch();
			if (message.guild === null || !isReactionCandidate(message, botId, await inJoinedThread(message))) return;
			const member = await message.guild.members.fetch(reactor.id).catch(() => null);
			if (member === null || member.user.bot || !hasRole(member, this.#config.allowedRoleIds)) {
				this.#log.log(`Ignoring reaction on ${message.id} from ${reactor.id}: bot or no allowed role`);
				return;
			}

			const thread = await this.#ensureThread(message, botId);
			const target = await toIncoming(message, thread, botId);
			const emoji = emojiDisplay(rawReaction.emoji);
			await this.#onMessage!({
				...target,
				messageId: eventId,
				authorId: reactor.id,
				authorName: member.displayName,
				authorBot: member.user.bot,
				createdAt: Date.now(),
				text: "",
				reaction: {
					targetMessageId: message.id,
					emoji,
					target: {
						messageId: target.messageId,
						authorId: target.authorId,
						authorName: target.authorName,
						authorBot: target.authorBot,
						createdAt: target.createdAt,
						text: target.text,
					},
				},
			});
		} finally {
			this.#inFlightReactions.delete(eventId);
		}
	}

	async #startLeadIntake(
		message: Message,
		reactorName: string,
		lead: LeadIntakeConfig,
		emoji: string,
		botId: string,
	): Promise<void> {
		const source = leadSourceOf(message, reactorName);
		const anchor = isInChannel(message, lead.channelId)
			? message
			: await this.#postLeadPointer(source, lead, emoji);
		const thread = await this.#ensureThread(anchor, botId, {
			name: leadThreadName(source),
			autoArchive: autoArchiveFor(anchor),
		});
		// Recorded before submitting: re-reacting must never open a second thread.
		await this.#leadStore?.markLeadIntake(message.id, thread.id);
		await this.#onMessage!({
			threadId: thread.id,
			threadName: thread.name,
			messageId: `lead-intake:${message.id}`,
			authorId: botId,
			authorName: "lead-intake",
			authorBot: true,
			synthetic: true,
			createdAt: Date.now(),
			text: leadSeedTurn(source, threadUrlOf(thread), lead.scriptPath, emoji),
		});
		this.#log.log(`Started lead intake for Discord message ${message.id} in thread ${thread.id}`);
	}

	async #postLeadPointer(source: LeadSource, lead: LeadIntakeConfig, emoji: string): Promise<Message> {
		const channel = await this.client.channels.fetch(lead.channelId);
		if (channel === null || !channel.isTextBased() || !("send" in channel)) {
			throw new Error(`Lead intake channel ${lead.channelId} is not a channel Grookie can post in`);
		}
		return channel.send(leadPointer(source, emoji));
	}

	async #ensureThread(
		message: Message,
		botId: string,
		options?: { name: string; autoArchive: ThreadAutoArchiveDuration },
	): Promise<ThreadChannel> {
		if (message.channel.isThread()) return joinThread(message.channel);
		if (message.hasThread) {
			const thread =
				message.thread ??
				("threads" in message.channel ? await message.channel.threads.fetch(message.id).catch(() => null) : null);
			if (thread !== null) return joinThread(thread);
		}
		if (message.channel.type !== ChannelType.GuildText && message.channel.type !== ChannelType.GuildAnnouncement) {
			throw new Error("Grookie threads must be created in a text or announcement channel");
		}
		if (options !== undefined) {
			return message.startThread({
				name: options.name.slice(0, 100),
				autoArchiveDuration: options.autoArchive,
				reason: "Lead intake for a flagged message",
			});
		}
		const title = stripMention(message.content, botId).replace(/\s+/g, " ");
		return message.startThread({
			name: `Grookie: ${title || "request"}`.slice(0, 100),
			autoArchiveDuration: 1440,
			reason: "A conversation thread for Grookie",
		});
	}

	/** Look at every recent message Grookie can read; submissions deduplicate by message ID. */
	async #scanRecent(): Promise<void> {
		const cutoff = Date.now() - this.#config.catchUpMs;
		let inaccessible = 0;
		for (const guild of this.client.guilds.cache.values()) {
			if (this.#stopping) return;
			inaccessible += await this.#scanGuild(guild, cutoff);
		}
		this.#log.log(`Catch-up done${inaccessible > 0 ? ` (${inaccessible} channels not readable)` : ""}`);
	}

	async #scanGuild(guild: Guild, cutoff: number): Promise<number> {
		const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
		const canRead = (channel: GuildBasedChannel) =>
			me === null || Boolean(channel.permissionsFor(me)?.has(READ_HISTORY));

		const channels = await guild.channels.fetch();
		const history = new Map<string, HistoryChannel>();
		const parents: ThreadParent[] = [];
		let inaccessible = 0;
		for (const channel of channels.values()) {
			if (channel === null) continue;
			if (!canRead(channel)) {
				inaccessible += 1;
				continue;
			}
			if (isHistoryChannel(channel) && !channel.isThread()) history.set(channel.id, channel);
			if (isThreadParent(channel)) parents.push(channel);
		}
		for (const thread of (await guild.channels.fetchActiveThreads()).threads.values()) {
			if (isHistoryChannel(thread) && canRead(thread)) history.set(thread.id, thread);
		}
		for (const parent of parents) {
			try {
				for (const thread of await archivedSince(parent, cutoff)) history.set(thread.id, thread);
			} catch (error) {
				if (!isMissingAccess(error)) throw error;
				inaccessible += 1;
			}
		}
		for (const channel of history.values()) {
			if (this.#stopping) return inaccessible;
			let messages: Message[];
			try {
				messages = await messagesSince(channel, cutoff);
			} catch (error) {
				if (!isMissingAccess(error)) throw error;
				inaccessible += 1;
				continue;
			}
			for (const message of messages) {
				await this.#consider(message, cutoff).catch((error: unknown) =>
					this.#log.error(`Failed to catch up message ${message.id}:`, error),
				);
			}
		}
		return inaccessible;
	}

	async #thread(threadId: string): Promise<ThreadChannel> {
		const channel = await this.client.channels.fetch(threadId);
		if (channel === null || !channel.isThread()) throw new Error(`Channel ${threadId} is not a thread`);
		return channel;
	}

	async #readableThread(threadId: string): Promise<ThreadChannel> {
		const thread = await this.#thread(threadId);
		const me = thread.guild.members.me ?? (await thread.guild.members.fetchMe().catch(() => null));
		if (me === null || !thread.permissionsFor(me)?.has(READ_HISTORY)) {
			throw new Error(`Grookie does not have permission to read thread ${threadId}`);
		}
		return thread;
	}
}

async function joinThread(thread: ThreadChannel): Promise<ThreadChannel> {
	if (thread.archived) await thread.setArchived(false, "Answer a Grookie message");
	if (!thread.members.me) await thread.join();
	return thread;
}

async function toIncoming(message: Message, thread: ThreadChannel, botId: string): Promise<IncomingMessage> {
	return { ...(await toChatMessage(message, botId)), threadId: thread.id, threadName: thread.name };
}

async function toChatMessage(message: Message, botId: string): Promise<ChatMessage> {
	let text = stripMention(message.content, botId);
	const reference = message.reference?.messageId ? await message.fetchReference().catch(() => null) : null;
	if (reference !== null) {
		const name = reference.member?.displayName ?? reference.author.displayName;
		text = `(replying to ${name}'s message at ${formatTimestamp(reference.createdTimestamp)})\n${text}`;
	}
	if (message.attachments.size > 0) {
		const files = [...message.attachments.values()].map((file) => `- ${file.name} (${file.contentType ?? "file"}): ${file.url}`);
		text = `${text}\nAttachments:\n${files.join("\n")}`;
	}
	return {
		messageId: message.id,
		authorId: message.author.id,
		authorName: message.member?.displayName ?? message.author.displayName,
		authorBot: message.author.bot,
		createdAt: message.createdTimestamp,
		text: text.trim() || "(empty message)",
	};
}

/** A message Grookie should answer: recent, from a person in a guild, mentioning Grookie or in a thread Grookie joined. */
async function isCandidate(message: Message, botId: string, cutoff: number): Promise<boolean> {
	if (message.author.bot || message.guild === null || message.createdTimestamp < cutoff) return false;
	if (message.mentions.users.has(botId)) return true;
	return inJoinedThread(message);
}

async function inJoinedThread(message: Message): Promise<boolean> {
	if (!message.channel.isThread()) return false;
	const me = message.channel.members.me ?? (await message.channel.members.fetchMe().catch(() => null));
	return me !== null;
}

/** Reactions on Grookie's messages anywhere, or on human messages in a thread Grookie joined. */
export function isReactionCandidate(message: Pick<Message, "author">, botId: string, joinedThread: boolean): boolean {
	return message.author.id === botId || (!message.author.bot && joinedThread);
}

function leadSourceOf(message: Message, reactorName: string): LeadSource {
	const channel = message.channel;
	const threadParent = channel.isThread() ? channel.parent : null;
	const channelName = threadParent ? threadParent.name : ("name" in channel ? channel.name : null) ?? channel.id;
	return {
		authorName: message.member?.displayName ?? message.author.displayName,
		timestamp: formatTimestamp(message.createdTimestamp),
		content: message.content,
		url: message.url,
		channelName,
		reactorNames: [reactorName],
		attachmentCount: message.attachments.size,
	};
}

function isInChannel(message: Message, channelId: string): boolean {
	return message.channel.id === channelId || (message.channel.isThread() && message.channel.parentId === channelId);
}

function autoArchiveFor(message: Message): ThreadAutoArchiveDuration {
	const channel = message.channel;
	if (channel.isTextBased() && "defaultAutoArchiveDuration" in channel) {
		const configured = channel.defaultAutoArchiveDuration;
		if (configured !== null && configured !== undefined) return configured;
	}
	return 1440;
}

function threadUrlOf(thread: ThreadChannel): string {
	return `https://discord.com/channels/${thread.guildId}/${thread.id}`;
}

async function memberOf(message: Message): Promise<GuildMember | null> {
	return message.member ?? (await message.guild?.members.fetch(message.author.id).catch(() => null)) ?? null;
}

function hasRole(member: GuildMember, roles: Set<string>): boolean {
	return member.roles.cache.some((role) => roles.has(role.id));
}

function isHistoryChannel(channel: GuildBasedChannel | null): channel is HistoryChannel {
	return Boolean(channel?.isTextBased() && "messages" in channel);
}

function isThreadParent(channel: GuildBasedChannel): channel is ThreadParent {
	return (
		channel instanceof TextChannel ||
		channel instanceof NewsChannel ||
		channel instanceof ForumChannel ||
		channel instanceof MediaChannel
	);
}

function isMissingAccess(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === 50001;
}

async function archivedSince(parent: ThreadParent, cutoff: number): Promise<AnyThreadChannel[]> {
	const found: AnyThreadChannel[] = [];
	for (const type of ["public", "private"] as const) {
		let before: Date | undefined;
		for (;;) {
			const page = await parent.threads.fetchArchived({ type, limit: PAGE_SIZE, ...(before ? { before } : {}) });
			const threads = [...page.threads.values()];
			found.push(...threads.filter((thread) => (thread.archiveTimestamp ?? 0) >= cutoff));
			const oldest = Math.min(...threads.map((thread) => thread.archiveTimestamp ?? 0));
			if (!page.hasMore || threads.length === 0 || oldest < cutoff) break;
			before = new Date(oldest - 1);
		}
	}
	return found;
}

async function messagesSince(channel: HistoryChannel, cutoff: number): Promise<Message[]> {
	const messages = new Map<string, Message>();
	let after = SnowflakeUtil.generate({ timestamp: cutoff }).toString();
	for (;;) {
		const page = await channel.messages.fetch({ after, limit: PAGE_SIZE, cache: false });
		for (const message of page.values()) messages.set(message.id, message);
		if (page.size < PAGE_SIZE) break;
		const newest = [...page.keys()].reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
		after = newest;
	}
	return [...messages.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}
