# Grookie

Grookie is a small Discord controller for a local Letta agent running on the company Mac Studio.

The v1 behavior is intentionally narrow:

- Grookie handles explicit `@Grookie` mentions and later messages in threads where it is a member.
- A Discord thread maps to one persistent Letta conversation.
- Mentions from members with an allowed Discord role create a thread automatically in any guild text channel.
- Recent qualifying messages are scanned for up to 10 minutes after startup or reconnect; catch-up skips messages already present in the Letta conversation.
- Assistant message blocks stream into the thread, with a typing indicator only while assistant text is being generated.
- Each Discord message is sent once to the persistent thread conversation with its send time and display name; replies include a small reference prefix.
- The agent has local shell/filesystem and memory tools; web and company-action tools remain deferred.

## Local development

Install dependencies and compile:

```sh
npm install
npm run typecheck
npm test
npm run build
```

Configure the local Letta model separately on Grookie. `GROOKIE_MODEL` is optional and should be
the exact model handle exposed by the local Letta provider. Qwen 3.8 Flash is the intended target,
but its serving layer must support Chat Completions and tool calling for the later tool-enabled
version.

Copy `.env.example` to `.env`, then fill in the values from Discord's quick-start guide. The
application ID is already prefilled from the test app. `PUBLIC_KEY` is retained for the guide but
is not used by this Gateway-based v1; `DISCORD_TOKEN` is the sensitive value the controller uses.

Set the remaining values before starting the controller:

```sh
cp .env.example .env
# Edit .env:
# DISCORD_TOKEN=...
# GROOKIE_ALLOWED_ROLE_IDS=role-id-1,role-id-2
# GROOKIE_MODEL=provider/model-id       # exact local Letta model handle
npm run dev
```

For Discord-only integration testing before the real model is ready, run the deterministic local
OpenAI-compatible mock in another terminal:

```sh
npm run mock-model
```

It listens on `http://127.0.0.1:8080/v1`, exposes `grookie-mock` from `/v1/models`, and supports
streaming and non-streaming `/v1/chat/completions` responses. Set `MOCK_MODEL_RESPONSE` to choose
the reply text. Set `MOCK_MODEL_SCENARIO=tool-call` to emit a deterministic `mock_action` function
call when the request advertises tools; this is for separate tool-protocol tests. Configure the
local Letta model provider to use this endpoint and set
`GROOKIE_MODEL=grookie-mock`; the mock is bound to localhost and is intended only for development.

`GROOKIE_REASONING_EFFORT` defaults to `low`. Grookie can use its `set_reasoning_effort` tool to
select `medium` or `xhigh` when a task needs deeper reasoning.

The Discord bot needs the `Message Content Intent` and permissions to read message history, send
messages, create public threads, and send messages in threads. Keep the Letta runtime local to
Grookie; this controller does not expose it over the network.

Thread and agent IDs are stored in `state/grookie.json`, which is deliberately gitignored. The
state file is written with restrictive permissions and atomically replaced after updates.

## Lead intake

Someone who sees a sales signal in any channel reacts with a flag emoji (🤝, or the guild's
`:grookie:` emote) to the message. That opens a thread in the leads channel and Grookie
asks two questions and nothing else: what company they work for (name, description,
domain), and whether it is a feature request - if so, which one, with the flagged message
as the body.

```sh
GROOKIE_LEAD_CHANNEL_ID=1234567890123456789   # #leads channel id; unset means the trigger is off
GROOKIE_LEAD_REACTION_EMOJI=🤝                 # one flag emoji; defaults to 🤝
GROOKIE_LEAD_REACTION_EMOJIS=                  # extra flags, comma-separated (see below)
GROOKIE_LEAD_SCRIPT=                            # defaults to scripts/lead-add.py
```

A trigger is a unicode emoji (`🤝`), an emote name (`grookie`), or the rendered form of a
custom emoji (`<:grookie:1571671023894536272>`). Prefer the rendered form: custom emoji
then match on their id, so an unrelated emote that happens to be named `grookie` in
another guild cannot open threads. Both variables are read and the lists are unioned -
the plural one is ignored by builds that predate it, which keeps a rollback to an older
`dist` flagging with 🤝 instead of going deaf. The 🤝 default only holds while *neither*
variable is set, so arming an extra flag means listing both; prod `.env` sets
`GROOKIE_LEAD_REACTION_EMOJI=🤝` and `GROOKIE_LEAD_REACTION_EMOJIS=<:grookie:…>` to keep the
flag and the guild emote. The line the bridge logs at boot is the check: `Lead intake armed:
🤝 <:grookie:…> in channel …`.

Details worth knowing before changing this:

- A Discord thread always branches from a message in its own channel, so a flag raised
  elsewhere is quoted into the leads channel first and the thread hangs off the quote. Flags
  raised in the leads channel already get a thread on the spot.
- Flagging takes a role in `GROOKIE_ALLOWED_ROLE_IDS`, like every other Grookie trigger.
  Without that, anyone able to react could open threads in the leads channel about anything.
- Reactions are not caught up after a restart - a flag raised while the bridge was down is
  dropped, since nothing in the message window records it.
- One flagged message yields one thread, recorded in `state/grookie.json` permanently rather
  than in the 10 minute message window: re-reacting must not open a second one.

`scripts/lead-add.py` is what the intake ends with. `--features` lists the product features
so the second question offers real options; the record itself is written with
`norm-cli records`, n0me's own CLI: `records list` to check for a company or contact that
is already there, then `create company`, `create contact` with `contact_type: "Lead"`,
`link`, then `create feature_request` with `context.company_id` and `person_id` set. It
never opens n0me's sqlite to write: those tables are projections of a CRDT the running
service owns, so a row inserted from outside would not replicate to the laptops and the
next projection pass would drop it. The `inbox/` drop directory this script used to write
is not read by anything, and is no longer written to.

- The three record ids are UUIDs minted before the first write and kept in a manifest under
  `~/Library/Application Support/grookie/leads/`, keyed on the flagged message. A step that
  times out is read back with `records get` instead of guessed at, so re-running the same
  command resumes where it stopped rather than creating a second company.
- `company` has no `domain` field, so `--domain` becomes the company `url` and is also named
  in the description - `records list --search` is full-text, so it still finds the match.
- `feature` is not a records kind, so `--features` reads the backlog from the database,
  read-only. Only writes have to go through the CLI.
- An answer naming a feature that does not exist yet is kept as text rather than dropped, and
  a new request lands in `triage` with no `feature_id` - triage is a human decision.
- Writes need the n0me service to expose the records control socket. A service running an
  older build does not, and the profile is locked while it runs: the script then reports
  that and writes nothing. `python3 scripts/grookie/update.py` in the n0me checkout updates
  the binary, the LaunchDaemon, and the service in one go.

## Running it

`npm run dev` is for working on the controller. On the Mac Studio both the model
server and the bridge run as launchd jobs so they survive crashes and reboots -
see [deploy/README.md](deploy/README.md) for install, status, and the
build-gated restart with rollback.

## Deferred

Web search/fetch will be added as controller-owned Letta SDK client tools with explicit request
limits. Narrowly authorized company actions come after that.
