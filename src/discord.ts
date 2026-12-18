import {
	ActionRowBuilder,
	ButtonBuilder,
	type ButtonInteraction,
	ButtonStyle,
	ChannelType,
	Client,
	Events,
	ForumChannel,
	GatewayIntentBits,
	type Guild,
	type GuildBasedChannel,
	type GuildMember,
	MediaChannel,
	type Message,
	MessageFlags,
	NewsChannel,
	SnowflakeUtil,
	TextChannel,
	type AnyThreadChannel,
	type ThreadChannel,
} from "discord.js";

import type { ApprovalRequest, ChatPort, IncomingMessage } from "./chat.ts";
import type { Config } from "./config.ts";
import { formatTimestamp, stripMention } from "./format.ts";
import type { Grookie } from "./grookie.ts";

const PAGE_SIZE = 100;
const APPROVAL_PREFIX = "grookie:approval:";

type HistoryChannel = TextChannel | NewsChannel | AnyThreadChannel;
type ThreadParent = TextChannel | NewsChannel | ForumChannel | MediaChannel;
type Log = Pick<Console, "log" | "warn" | "error">;

/**
 * Discord side of Grookie: turns messages from allowed members into submissions, posts what Grookie says, and turns
 * admins' button presses into approval decisions. Holds no state of its own; everything durable is in the Harness.
 */
export class DiscordBridge implements ChatPort {
	readonly client = new Client({
		intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
	});
	readonly #config: Config;
	readonly #log: Log;
	#grookie: Grookie | undefined;
	#catchUp: Promise<void> | undefined;

	constructor(config: Config, log: Log = console) {
		this.#config = config;
		this.#log = log;
	}

	/** Connect and start handling events. Every (re)identify scans recent messages for ones missed while away. */
	async start(grookie: Grookie): Promise<void> {
		this.#grookie = grookie;
		this.client.on(Events.ShardReady, () => {
			this.#log.log(`Discord ready as ${this.client.user?.tag}`);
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
		this.client.on(Events.InteractionCreate, (interaction) => {
			if (!interaction.isButton() || !interaction.customId.startsWith(APPROVAL_PREFIX)) return;
			void this.#onApproval(interaction).catch((error: unknown) =>
				this.#log.error("Failed to handle an approval:", error),
			);
		});
		await this.client.login(this.#config.discordToken);
	}

	async stop(): Promise<void> {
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

	async leave(threadId: string): Promise<void> {
		await (await this.#thread(threadId)).leave();
	}

	async askApproval(threadId: string, request: ApprovalRequest): Promise<void> {
		const thread = await this.#thread(threadId);
		const roles = [...this.#config.adminRoleIds].map((id) => `<@&${id}>`).join(" ");
		const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder()
				.setCustomId(`${APPROVAL_PREFIX}${request.taskId}:allow`)
				.setLabel("Approve")
				.setStyle(ButtonStyle.Success),
			new ButtonBuilder()
				.setCustomId(`${APPROVAL_PREFIX}${request.taskId}:deny`)
				.setLabel("Deny")
				.setStyle(ButtonStyle.Danger),
		);
		await thread.send({
			content: `**${request.title}**\n${request.body}\n-# Needs ${roles}`.slice(0, 2_000),
			components: [buttons],
			nonce: request.nonce,
			enforceNonce: true,
			allowedMentions: { roles: [...this.#config.adminRoleIds] },
		});
	}

	// ─── Intake ──────────────────────────────────────────────────────────────

	async #consider(message: Message, cutoff: number): Promise<void> {
		const me = this.client.user;
		if (me === null || this.#grookie === undefined) return;
		if (!(await isCandidate(message, me.id, cutoff))) return;
		const member = await memberOf(message);
		if (member === null || !hasRole(member, this.#config.allowedRoleIds)) return;

		const thread = await this.#ensureThread(message, me.id);
		await this.#grookie.ingest(await toIncoming(message, thread, me.id));
	}

	async #ensureThread(message: Message, botId: string): Promise<ThreadChannel> {
		if (message.channel.isThread()) {
			const thread = message.channel;
			if (thread.archived) await thread.setArchived(false, "Answer a Grookie message");
			if (!thread.members.me) await thread.join();
			return thread;
		}
		if (message.hasThread) {
			const thread =
				message.thread ??
				("threads" in message.channel ? await message.channel.threads.fetch(message.id).catch(() => null) : null);
			if (thread) {
				if (thread.archived) await thread.setArchived(false, "Answer a Grookie message");
				if (!thread.members.me) await thread.join();
				return thread;
			}
		}
		if (message.channel.type !== ChannelType.GuildText && message.channel.type !== ChannelType.GuildAnnouncement) {
			throw new Error("Grookie mentions must be in a text channel or a thread");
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
			inaccessible += await this.#scanGuild(guild, cutoff);
		}
		this.#log.log(`Catch-up done${inaccessible > 0 ? ` (${inaccessible} channels not readable)` : ""}`);
	}

	async #scanGuild(guild: Guild, cutoff: number): Promise<number> {
		const channels = await guild.channels.fetch();
		const history = new Map<string, HistoryChannel>();
		const parents: ThreadParent[] = [];
		for (const channel of channels.values()) {
			if (channel === null) continue;
			if (isHistoryChannel(channel) && !channel.isThread()) history.set(channel.id, channel);
			if (isThreadParent(channel)) parents.push(channel);
		}
		for (const thread of (await guild.channels.fetchActiveThreads()).threads.values()) {
			if (isHistoryChannel(thread)) history.set(thread.id, thread);
		}
		let inaccessible = 0;
		for (const parent of parents) {
			try {
				for (const thread of await archivedSince(parent, cutoff)) history.set(thread.id, thread);
			} catch (error) {
				if (!isMissingAccess(error)) throw error;
				inaccessible += 1;
			}
		}
		for (const channel of history.values()) {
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

	// ─── Approvals ───────────────────────────────────────────────────────────

	async #onApproval(interaction: ButtonInteraction): Promise<void> {
		const [taskId, verdict] = interaction.customId.slice(APPROVAL_PREFIX.length).split(":");
		const member = interaction.inCachedGuild()
			? interaction.member
			: await interaction.guild?.members.fetch(interaction.user.id).catch(() => null);
		if (member == null || !hasRole(member, this.#config.adminRoleIds)) {
			await interaction.reply({ content: "Only admins can decide this.", flags: MessageFlags.Ephemeral });
			return;
		}
		if (this.#grookie === undefined || taskId === undefined || !/^\d+$/.test(taskId)) return;
		const allow = verdict === "allow";
		const by = member.displayName;
		const result = await this.#grookie.decide(Number(taskId), allow, by);
		const outcome =
			result === "delivered"
				? `${allow ? "Approved" : "Denied"} by ${by}.`
				: result === "duplicate"
					? "This was already decided."
					: "This request is no longer waiting for a decision.";
		const footer = `\n-# ${outcome}`;
		const question = interaction.message.content.replace(/\n-# Needs .*$/s, "").slice(0, 2_000 - footer.length);
		await interaction.update({ content: `${question}${footer}`, components: [] });
	}

	async #thread(threadId: string): Promise<ThreadChannel> {
		const channel = await this.client.channels.fetch(threadId);
		if (channel === null || !channel.isThread()) throw new Error(`Channel ${threadId} is not a thread`);
		return channel;
	}
}

async function toIncoming(message: Message, thread: ThreadChannel, botId: string): Promise<IncomingMessage> {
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
		threadId: thread.id,
		guildId: thread.guildId,
		threadName: thread.name,
		messageId: message.id,
		authorId: message.author.id,
		authorName: message.member?.displayName ?? message.author.displayName,
		createdAt: message.createdTimestamp,
		text: text === "" ? "(mentioned you without a message)" : text,
	};
}

/** A message Grookie should answer: a mention, or any message in a thread Grookie is a member of. */
async function isCandidate(message: Message, botId: string, cutoff: number): Promise<boolean> {
	if (message.author.bot || message.guild === null || message.createdTimestamp < cutoff) return false;
	if (message.system) return false;
	if (message.mentions.users.has(botId)) return true;
	if (!message.channel.isThread()) return false;
	const me = message.channel.members.me ?? (await message.channel.members.fetchMe().catch(() => null));
	return me !== null;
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
