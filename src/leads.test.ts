import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_LEAD_REACTION,
  emojiDisplay,
  leadPointer,
  leadSeedTurn,
  leadThreadName,
  matchLeadReaction,
  parseLeadReactions,
  type LeadIntakeConfig,
  type LeadSource,
} from "./leads.js";

/** The guild's own emote, which is what prod configures alongside the flag. */
const GROOKIE_EMOTE = "<:grookie:1571671023894536272>";

const config: LeadIntakeConfig = {
  channelId: "1234567890123456789",
  reactions: parseLeadReactions(`${DEFAULT_LEAD_REACTION},${GROOKIE_EMOTE}`),
  scriptPath: "/opt/grookie/scripts/lead-add.py",
};

/** How the unicode trigger shows up in a message we post. */
const flag = config.reactions[0]!.display;

const source = (overrides: Partial<LeadSource> = {}): LeadSource => ({
  authorName: "Ada",
  timestamp: "2026-11-05 20:02 UTC",
  content: "company X asked about iroh relay quotas",
  url: "https://discord.com/channels/949/129/456",
  channelName: "iroh-dev",
  reactorNames: ["Bo"],
  attachmentCount: 0,
  ...overrides,
});

test("either configured reaction fires, and only the configured ones", () => {
  assert.ok(matchLeadReaction({ id: null, name: "🤝" }, config));
  assert.ok(matchLeadReaction({ id: null, name: "🤝\uFE0F" }, config));
  assert.ok(matchLeadReaction({ id: null, name: "🤝 " }, config));
  assert.ok(matchLeadReaction({ id: "1571671023894536272", name: "grookie" }, config));
  assert.equal(matchLeadReaction({ id: null, name: "👍" }, config), undefined);
  assert.equal(matchLeadReaction({ id: "1", name: "grookie_other_guild" }, config), undefined);
  assert.equal(matchLeadReaction({ id: null, name: null }, config), undefined);
});

test("a custom emoji matches on its id, not just its name", () => {
  // Same name, different emote: the id is the only thing that distinguishes them.
  assert.equal(matchLeadReaction({ id: "999999999999999999", name: "grookie" }, config), undefined);
  // A bare name in the config still matches without knowing the id.
  const byName = parseLeadReactions("grookie");
  assert.ok(matchLeadReaction({ id: "1571671023894536272", name: "grookie" }, { ...config, reactions: byName }));
  // A unicode reaction can never match an emote trigger.
  assert.equal(matchLeadReaction({ id: null, name: "🤝" }, { ...config, reactions: byName }), undefined);
});

test("trigger forms: unicode, bare name, colons, and the rendered emote", () => {
  const [handshake, , grookie] = parseLeadReactions(`🤝, :grookie: ,${GROOKIE_EMOTE}`);
  assert.equal(handshake?.name, "🤝");
  assert.equal(grookie?.id, "1571671023894536272");
  assert.equal(grookie?.name, "grookie");
  assert.equal(grookie?.display, GROOKIE_EMOTE);
  // What Discord sends us renders as the emote, not as `:grookie:` text.
  assert.equal(emojiDisplay({ id: "1571671023894536272", name: "grookie" }), GROOKIE_EMOTE);
  assert.equal(emojiDisplay({ id: null, name: "🤝" }), "🤝");
});

test("an empty trigger list is a startup error, not a silent deaf bridge", () => {
  assert.throws(() => parseLeadReactions("  ,, "), /no emoji/);
});

test("the pointer carries author, channel, reactor and link", () => {
  const pointer = leadPointer(source(), flag);
  assert.match(pointer, /Bo/);
  assert.match(pointer, /Ada/);
  assert.match(pointer, /#iroh-dev/);
  assert.match(pointer, /2026-11-05 20:02 UTC/);
  assert.match(pointer, /https:\/\/discord\.com\/channels\/949\/129\/456/);
  assert.match(pointer, /> company X asked about iroh relay quotas/);
});

test("a long message is quoted within Discord's message limit", () => {
  const pointer = leadPointer(source({ content: "a".repeat(9_000) }), flag);
  assert.ok(pointer.length < 2_000, `pointer was ${pointer.length} characters`);
  assert.match(pointer, /…/);
});

test("attachments are counted, not silently dropped", () => {
  assert.match(
    leadPointer(source({ attachmentCount: 1 }), flag),
    /1 attachment Grookie cannot see/,
  );
  assert.match(
    leadPointer(source({ attachmentCount: 3 }), flag),
    /3 attachments Grookie cannot see/,
  );
  assert.doesNotMatch(leadPointer(source(), flag), /attachment/);
});

test("every line of a multiline quote stays quoted", () => {
  const pointer = leadPointer(source({ content: "one\ntwo" }), flag);
  assert.match(pointer, /> one\n> two/);
});

test("a message with no text still gets a pointer", () => {
  const pointer = leadPointer(source({ content: "   " }), flag);
  assert.match(pointer, /no text/);
});

test("thread names stay titled and inside Discord's limit", () => {
  assert.equal(
    leadThreadName(source({ content: "Company X wants a call" })),
    "Lead: Company X wants a call",
  );
  assert.equal(leadThreadName(source({ content: "   " })), "Lead: message from Ada");
  const long = leadThreadName(source({ content: "word ".repeat(60) }));
  assert.ok(long.length <= 100, `thread name was ${long.length} characters`);
  assert.match(long, /…$/);
});

test("the seed turn asks exactly the two questions", () => {
  const seed = leadSeedTurn(
    source(),
    "https://discord.com/channels/949/129/789",
    config.scriptPath,
    flag,
  );
  assert.match(seed, /lead intake/);
  assert.match(seed, /what company do they work for\? name, description, domain/);
  assert.match(seed, /should we create a feature request\?/);
  assert.match(seed, /run `--features` for the/);
  assert.match(seed, /the body is the message text above, verbatim/);
  // Nothing else gets asked: no contact details, no deal size.
  assert.match(seed, /Do not ask for contact details or deal size/);
  assert.doesNotMatch(seed, /who the lead is|email, Discord, GitHub/);
});

test("the seed turn shows the record command with the body inline", () => {
  const seed = leadSeedTurn(source(), "https://discord.com/channels/949/129/789", config.scriptPath, flag);
  assert.match(seed, /python3 \/opt\/grookie\/scripts\/lead-add\.py --company/);
  assert.match(seed, /--company-description/);
  assert.match(seed, /--feature '<title from --features>'/);
  assert.match(seed, /--source-url https:\/\/discord\.com\/channels\/949\/129\/456/);
  assert.match(seed, /--thread-url https:\/\/discord\.com\/channels\/949\/129\/789 --body - <<'LEAD'/);
  assert.match(seed, /--no-feature/);
  // The quoted message is copied in as the body, delimiter at column 0.
  assert.match(
    seed,
    /<<'LEAD'\ncompany X asked about iroh relay quotas\nLEAD\n/,
  );
});

// The write path is the part that was broken for a month: the script queued JSON files
// into n0me's inbox/, which nothing ever read, and a direct sqlite row would not
// replicate either. So the seed turn has to name the CLI and rule out both old doors.
test("the seed turn records through norm-cli and rules out the old doors", () => {
  const seed = leadSeedTurn(source(), "https://discord.com/channels/949/129/789", config.scriptPath, flag);
  assert.match(seed, /through `norm-cli records`/);
  assert.match(seed, /contact with contact_type Lead, then link/);
  assert.match(seed, /Never write n0me's sqlite directly/);
  assert.match(seed, /never drop a file in/);
  // Retrying is safe because the UUIDs are kept, so a timeout must not mint new ones.
  assert.match(seed, /it keeps the UUIDs and resumes/);
  assert.match(seed, /--show-ids/);
  // A locked profile is an operator problem, and the thread must know nothing landed.
  assert.match(seed, /profile cannot be opened[\s\S]*nothing was written/);
});

test("a long message is not copied into the seed a second time", () => {
  const seed = leadSeedTurn(
    source({ content: "a".repeat(9_000) }),
    "https://discord.com/channels/949/129/789",
    config.scriptPath,
    flag,
  );
  assert.match(seed, /<paste the quoted message above, verbatim>/);
  // Quoted once at the top, and not repeated into the command.
  const body = seed.match(/<<'LEAD'\n([\s\S]*?)\nLEAD/)?.[1];
  assert.equal(body, "<paste the quoted message above, verbatim>");
});

// discord.js drops MESSAGE_REACTION_ADD without a trace when the message is not cached
// and no Message partial is configured, so a flag on an old message would look like the
// feature simply never fires. Cheapest place to catch that is the client options.
test("the client subscribes to reactions in a way that can deliver old messages", async () => {
  const { GatewayIntentBits, Partials } = await import("discord.js");
  const { CLIENT_OPTIONS } = await import("./discord.js");
  const { intents, partials } = CLIENT_OPTIONS;
  assert.ok(Array.isArray(intents) && intents.includes(GatewayIntentBits.GuildMessageReactions));
  assert.ok(Array.isArray(partials) && partials.includes(Partials.Message));
  assert.ok(Array.isArray(partials) && partials.includes(Partials.Reaction));
});
