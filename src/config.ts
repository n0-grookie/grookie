import { resolve } from "node:path";

import {
	DEFAULT_LEAD_REACTION,
	DEFAULT_SCRIPT_PATH,
	parseLeadReactions,
	type LeadIntakeConfig,
} from "./leads.ts";

export const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type ThinkingFormat = "openai" | "qwen" | "qwen-chat-template" | "chat-template" | "deepseek";

export interface ModelConfig {
	/** OpenAI-compatible base URL, including `/v1`. */
	baseUrl: string;
	/** Model ID the server expects. */
	id: string;
	apiKey: string | undefined;
	contextWindow: number;
	maxTokens: number;
	images: boolean;
	/** Thinking levels the model may switch between; empty means the model does not reason. */
	thinkingLevels: ThinkingLevel[];
	defaultThinkingLevel: ThinkingLevel | undefined;
	thinkingFormat: ThinkingFormat;
}

export interface Config {
	discordToken: string;
	/** Members with one of these roles may talk to Grookie. */
	allowedRoleIds: Set<string>;
	/** Directory holding the SQLite database. */
	dataDir: string;
	/** Working directory of Grookie's file and shell tools. */
	workspaceDir: string;
	/** How far back to look for messages missed while disconnected. */
	catchUpMs: number;
	/** Tool rounds one run may take before it stops. */
	maxTurns: number;
	model: ModelConfig;
	/** Opt-in: undefined unless GROOKIE_LEAD_CHANNEL_ID is set. */
	leadIntake?: LeadIntakeConfig;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
	const thinkingLevels = list(env, "GROOKIE_THINKING_LEVELS").map((level) => thinkingLevel(level, "GROOKIE_THINKING_LEVELS"));
	const defaultLevel = optional(env, "GROOKIE_THINKING_LEVEL");
	const defaultThinkingLevel =
		defaultLevel === undefined ? thinkingLevels[0] : thinkingLevel(defaultLevel, "GROOKIE_THINKING_LEVEL");
	if (defaultThinkingLevel !== undefined && thinkingLevels.length > 0 && !thinkingLevels.includes(defaultThinkingLevel)) {
		throw new Error("GROOKIE_THINKING_LEVEL must be one of GROOKIE_THINKING_LEVELS");
	}

	return {
		discordToken: required(env, "DISCORD_TOKEN"),
		allowedRoleIds: idSet(env, "GROOKIE_ALLOWED_ROLE_IDS"),
		dataDir: resolve(optional(env, "GROOKIE_DATA_DIR") ?? "state"),
		workspaceDir: resolve(optional(env, "GROOKIE_WORKSPACE") ?? "workspace"),
		catchUpMs: integer(env, "GROOKIE_CATCH_UP_MINUTES", 60) * 60_000,
		maxTurns: integer(env, "GROOKIE_MAX_TURNS", 40),
		model: {
			baseUrl: required(env, "GROOKIE_MODEL_BASE_URL").replace(/\/+$/, ""),
			id: required(env, "GROOKIE_MODEL"),
			apiKey: optional(env, "GROOKIE_MODEL_API_KEY"),
			contextWindow: integer(env, "GROOKIE_CONTEXT_WINDOW", 131_072),
			maxTokens: integer(env, "GROOKIE_MAX_TOKENS", 16_384),
			images: optional(env, "GROOKIE_MODEL_IMAGES") === "true",
			thinkingLevels,
			defaultThinkingLevel,
			thinkingFormat: thinkingFormat(optional(env, "GROOKIE_THINKING_FORMAT") ?? "openai"),
		},
		...leadIntakeConfig(env),
	};
}

function leadIntakeConfig(env: Env): { leadIntake: LeadIntakeConfig } | Record<string, never> {
	const channelId = optional(env, "GROOKIE_LEAD_CHANNEL_ID");
	if (channelId === undefined) return {};
	const configured = [optional(env, "GROOKIE_LEAD_REACTION_EMOJI"), optional(env, "GROOKIE_LEAD_REACTION_EMOJIS")]
		.filter((v): v is string => v !== undefined)
		.join(",");
	return {
		leadIntake: {
			channelId,
			reactions: parseLeadReactions(configured || DEFAULT_LEAD_REACTION),
			scriptPath: optional(env, "GROOKIE_LEAD_SCRIPT") ?? DEFAULT_SCRIPT_PATH,
		},
	};
}

function optional(env: Env, name: string): string | undefined {
	const value = env[name]?.trim();
	return value ? value : undefined;
}

function required(env: Env, name: string): string {
	const value = optional(env, name);
	if (value === undefined) throw new Error(`Missing required environment variable ${name}`);
	return value;
}

function list(env: Env, name: string): string[] {
	return (optional(env, name) ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
}

function idSet(env: Env, name: string): Set<string> {
	const values = new Set(list(env, name));
	if (values.size === 0) throw new Error(`${name} must contain at least one Discord role ID`);
	return values;
}

function integer(env: Env, name: string, fallback: number): number {
	const value = optional(env, name);
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer (got ${value})`);
	return parsed;
}

function thinkingLevel(value: string, name: string): ThinkingLevel {
	if ((THINKING_LEVELS as readonly string[]).includes(value)) return value as ThinkingLevel;
	throw new Error(`${name} must use ${THINKING_LEVELS.join(", ")} (got ${value})`);
}

function thinkingFormat(value: string): ThinkingFormat {
	const formats: readonly string[] = ["openai", "qwen", "qwen-chat-template", "chat-template", "deepseek"];
	if (formats.includes(value)) return value as ThinkingFormat;
	throw new Error(`GROOKIE_THINKING_FORMAT must be one of ${formats.join(", ")} (got ${value})`);
}
