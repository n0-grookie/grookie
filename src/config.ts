import { resolve } from "node:path";

import {
  DEFAULT_LEAD_REACTION,
  DEFAULT_SCRIPT_PATH,
  parseLeadReactions,
  type LeadIntakeConfig,
} from "./leads.js";

export interface Config {
  discordToken: string;
  allowedRoleIds: Set<string>;
  statePath: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  /**
   * Undefined unless GROOKIE_LEAD_CHANNEL_ID is set, so the reaction trigger is off
   * until someone points it at a channel on purpose.
   */
  leadIntake?: LeadIntakeConfig;
}

export type ReasoningEffort = "low" | "medium" | "xhigh";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function idSet(name: string): Set<string> {
  return new Set(
    (process.env[name] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
}

function requiredIdSet(name: string): Set<string> {
  const values = idSet(name);
  if (values.size === 0) {
    throw new Error(`${name} must contain at least one Discord ID`);
  }
  return values;
}

function reasoningEffort(): ReasoningEffort {
  const value = process.env.GROOKIE_REASONING_EFFORT?.trim() || "low";
  if (value === "low" || value === "medium" || value === "xhigh") {
    return value;
  }
  throw new Error(
    `GROOKIE_REASONING_EFFORT must be low, medium, or xhigh (got ${value})`,
  );
}

export function loadConfig(): Config {
  const leadIntake = leadIntakeConfig();
  return {
    discordToken: required("DISCORD_TOKEN"),
    allowedRoleIds: requiredIdSet("GROOKIE_ALLOWED_ROLE_IDS"),
    statePath: resolve(process.env.GROOKIE_STATE_PATH ?? "state/grookie.json"),
    model: required("GROOKIE_MODEL"),
    reasoningEffort: reasoningEffort(),
    ...(leadIntake ? { leadIntake } : {}),
  };
}

/**
 * Opt-in: no channel id means no reaction handling at all.
 *
 * Two variables, deliberately. `GROOKIE_LEAD_REACTION_EMOJI` keeps its original
 * meaning - exactly one emoji, so a build that predates lists still reads it - and
 * `GROOKIE_LEAD_REACTION_EMOJIS` adds a comma-separated list next to it. Setting the
 * plural one is therefore safe before the new build is running: an older binary ignores
 * it, which means a rollback to the previous `dist` keeps flagging with 🤝 instead of
 * comparing that name against a literal `<:grookie:…>` string and quietly going deaf.
 *
 * Entries are normalized so a client that sends the variation-selector form still
 * matches, and a `<:name:id>` entry matches a custom emoji by id.
 *
 * The 🤝 default applies only when *neither* variable is set, so arming an extra flag
 * silently replaces it: prod sets both variables to keep 🤝 and the `:grookie:` emote.
 */
function leadIntakeConfig(): LeadIntakeConfig | undefined {
  const channelId = process.env.GROOKIE_LEAD_CHANNEL_ID?.trim();
  if (!channelId) return undefined;
  const configured = [
    process.env.GROOKIE_LEAD_REACTION_EMOJI?.trim() ?? "",
    process.env.GROOKIE_LEAD_REACTION_EMOJIS?.trim() ?? "",
  ]
    .filter(Boolean)
    .join(",");
  return {
    channelId,
    reactions: parseLeadReactions(configured || DEFAULT_LEAD_REACTION),
    scriptPath: process.env.GROOKIE_LEAD_SCRIPT?.trim() || DEFAULT_SCRIPT_PATH,
  };
}

