# Grookie

Grookie is a Discord companion backed by a local model on the company Mac Studio. It is built on
[Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every conversation, model turn, and tool
call is committed to SQLite before anything is shown, so a crash or restart picks up where it stopped.

## What it does

- Answers `@Grookie` mentions from members with an allowed role, in a thread it creates, and every later message in
  threads it is a member of. One thread is one durable conversation.
- Has file and shell tools in its workspace directory (`read`, `write`, `edit`, `bash`), plus durable QuickJS code mode.
  `tools.thread.messages()` reads recent history on demand; joining a thread does not backfill it.
- Can raise its own thinking level for hard tasks (`set_thinking_level`) and leave threads (`leave_thread`).
- Can extend itself by writing skills, extensions, or MCP server configs into `$GROOKIE_WORKSPACE/.grookie/` and
  calling `reload_plugins`.
- Optional lead intake: when `GROOKIE_LEAD_CHANNEL_ID` is set, reacting with `:grookie:` (configurable via
  `GROOKIE_LEAD_REACTION_EMOJIS`) on a message opens an intake thread and prompts Grookie to record the lead via
  `scripts/lead-add.py` (`norm-cli records`).

## Self-extension

Plugins live in `$GROOKIE_WORKSPACE/.grookie/` and are loaded at startup and whenever Grookie calls `reload_plugins`:

- **Skills** (`.grookie/skills/<name>/SKILL.md`): Markdown files with YAML `name` and `description` front matter.
  Listed in the system prompt; Grookie reads them with `read` when a task matches.
- **Extensions** (`.grookie/extensions/<name>.ts` or `<name>/index.ts`): modules whose default export is a
  `pi-durable` `Extension` (or a function returning one).
- **MCP servers** (`.grookie/mcp.json`): maps server names (or `{ "mcpServers": { ... } }`) to stdio
  (`{ "command": [...], "env"?: {...}, "cwd"?: "..." }`) or HTTP (`{ "url": "...", "headers"?: {...} }`) specs.
  Use `${VAR}` in `env` or `headers` to reference environment variables. Servers with more than 8 tools are exposed
  through `tool_search`.

## Reliability

| Situation                                         | What happens                                                                                                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same message arrives more than once           | Submitted with `discord:<message id>` as the request ID: answered once.                                                                                                          |
| The process dies mid-answer                       | `harness.resume()` continues the run. A model request cut off is retried; a non-replay-safe tool call (like `bash`) reports `interrupted` to the model instead of running twice. |
| Discord is down when the answer is ready          | Delivery is an outbox: answers are posted in order, and a per-conversation cursor records what was posted. Unposted answers go out on the next pass or after a restart.          |
| A post went out but the cursor did not advance    | The post is re-sent with the same nonce, which Discord drops for a few minutes; after a longer outage one message may repeat.                                                    |
| A run fails (model error, turn limit, crash loop) | The thread gets one notice, and messages queued behind it still run (`afterFailedRun: "continue"`).                                                                              |

## Running it

Requires Node.js 22.19 or later (TypeScript runs directly through Node's type stripping; there is no build step). `DISCORD_TOKEN` is removed from `process.env` after startup, though note that `bash` can still read `.env` on disk if it sits in a path readable by the Grookie OS user.

```sh
npm install
cp .env.example .env   # fill in the Discord token, role IDs, and model endpoint
npm start
```

For Discord testing without a real model, run the mock OpenAI-compatible server in another terminal and point
`GROOKIE_MODEL_BASE_URL` at `http://127.0.0.1:8080/v1` with `GROOKIE_MODEL=grookie-mock`:

```sh
npm run mock-model
```

`MOCK_MODEL_SCENARIO=tool-call` makes it call a tool (`MOCK_MODEL_TOOL_NAME`) once per turn.

## Development

Install the Rust-based linter once with `cargo install deslop-please --version 0.3.0 --locked`, then run all checks:

```sh
npm run typecheck
npm run lint
npm run format:check
npm test
```

`npm run format` applies Prettier to the TypeScript, JSON, Markdown, and workflow files. CI runs the same checks.

Tests run the core (intake, delivery, failures, tools, workspace plugins, restarts) against Pi's faux model and a fake
chat, without Discord.

## Layout

- `src/grookie.ts`: the Harness, intake, delivery outbox, typing indicator, and core tools.
- `src/plugins.ts`: workspace skills, extensions, and MCP loader with `reload_plugins`.
- `src/discord.ts`: Discord intake, catch-up, and posting.
- `src/model.ts`: the local model as a pi-ai provider.
- `src/state.ts`: Grookie's durable documents (thread mapping, delivery cursor).
- `src/format.ts`: Discord message splitting, timestamps, and nonces.
