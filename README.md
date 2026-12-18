# Grookie

Grookie is a Discord companion backed by a local model on the company Mac Studio. It is built on
[Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every conversation, model turn, tool
call, and approval is committed to SQLite before anything is shown, so a crash or restart picks up where it stopped.

## What it does

- Answers `@Grookie` mentions from members with an allowed role, in a thread it creates, and every later message in
  threads it is a member of. One thread is one durable conversation.
- Has file and shell tools in its workspace directory (`read`, `write`, `edit`, `bash`).
- Can raise its own thinking level for hard tasks (`set_thinking_level`) and leave threads (`leave_thread`).
- Can extend itself with plugins, each approved by an admin in the thread (below).

## Reliability

| Situation | What happens |
|---|---|
| The same message arrives twice (live and in catch-up, or across a restart) | Submitted with `discord:<message id>` as the request ID: answered once. |
| Grookie was offline or disconnected | Every gateway (re)identify scans the last hour (`GROOKIE_CATCH_UP_MINUTES`) of readable channels and threads. |
| The process dies mid-answer | `harness.resume()` continues the run. A model request cut off is retried; a non-replay-safe tool call (like `bash`) reports `interrupted` to the model instead of running twice. |
| Discord is down when the answer is ready | Delivery is an outbox: answers are posted in order, and a per-conversation cursor records what was posted. Unposted answers go out on the next pass or after a restart. |
| A post went out but the cursor did not advance | The post is re-sent with the same nonce, which Discord drops for a few minutes; after a longer outage one message may repeat. |
| A run fails (model error, turn limit, crash loop) | The thread gets one notice, and messages queued behind it still run (`afterFailedRun: "continue"`). |
| A plugin request is waiting for an admin | It is a parked tool call holding no process; it survives restarts and expires after `GROOKIE_APPROVAL_TIMEOUT_HOURS`. |

## Plugins

Grookie proposes plugins with `request_plugin_install`; admins (members with a `GROOKIE_ADMIN_ROLE_IDS` role) approve
or deny with buttons in the thread. Three kinds:

- **skill**: a directory with a `SKILL.md` (or `skills/<name>/SKILL.md`) with `name` and `description` front matter.
  Listed in the system prompt; Grookie reads the file when a task matches.
- **mcp**: an MCP server, by command (`command`, `env`) or URL (`url`, `headers`). Write secrets as `${VAR}`; they are
  read from Grookie's environment when connecting and never appear in the request.
- **extension**: a pi-durable extension module whose default export is an extension (or a function returning one):
  new tools, prompt sections, hooks.

Skills and extensions come from `npm:<package>[@version]`, `git:<url>[#ref]`, or a directory (relative paths are in
the workspace, so Grookie can write a plugin itself and ask for it). The request pins the source before anyone sees it:
exact npm version and integrity, git commit, or a content hash of the directory. The admin approves that pin, and the
install verifies it (a directory changed after the request is refused). npm installs run with `--ignore-scripts`. A
plugin may not replace a tool Grookie already has.

Installed plugins live in `$GROOKIE_DATA_DIR/plugins/` with a manifest in `plugins.json`, and load at startup. Removal
goes through the same approval (`request_plugin_removal`).

## Running it

Requires Node.js 22.19 or later (TypeScript runs directly through Node's type stripping; there is no build step).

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

```sh
npm run typecheck
npm test
```

Tests run the whole core (intake, delivery, failures, plugin approvals across restarts) against Pi's faux model and a
fake chat, without Discord.

## Layout

- `src/grookie.ts`: the Harness, intake, delivery outbox, typing indicator, and core tools.
- `src/discord.ts`: Discord intake, catch-up, posting, and approval buttons.
- `src/plugins/`: plugin requests, approval flow, sources, skills, MCP.
- `src/model.ts`: the local model as a pi-ai provider.
- `src/state.ts`: Grookie's own durable documents (thread mapping, delivery cursor).
