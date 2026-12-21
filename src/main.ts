import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { loadConfig } from "./config.ts";
import { DiscordBridge } from "./discord.ts";
import { Grookie } from "./grookie.ts";
import { createLocalModels } from "./model.ts";

try {
	process.loadEnvFile();
} catch {
	// No .env file: the environment is configured some other way.
}

const config = loadConfig();
// Keep the bot token out of child shells, stdio MCP servers, and ${VAR} expansion.
delete process.env.DISCORD_TOKEN;
await mkdir(config.dataDir, { recursive: true });
await mkdir(config.workspaceDir, { recursive: true });

const { models, model } = createLocalModels(config.model);
const discord = new DiscordBridge(config);
const grookie = await Grookie.open({
	storage: await openNodeSqliteStorage(join(config.dataDir, "grookie.sqlite")),
	models,
	model,
	chat: discord,
	workspaceDir: config.workspaceDir,
	maxTurns: config.maxTurns,
	thinkingLevels: config.model.thinkingLevels,
	defaultThinkingLevel: config.model.defaultThinkingLevel,
});
grookie.harness.closed.then((end) => {
	if (end.kind === "failed") {
		console.error("The Harness failed; exiting so the supervisor restarts Grookie:", end.error);
		process.exit(1);
	}
});
await discord.start((message) => grookie.ingest(message), {
	hasLeadIntake: (messageId) => grookie.hasLeadIntake(messageId),
	markLeadIntake: (messageId, threadId) => grookie.markLeadIntake(messageId, threadId),
});

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		if (stopping) return;
		stopping = true;
		console.log(`${signal}: shutting down`);
		void Promise.allSettled([discord.stop(), grookie.close()]).then(() => process.exit(0));
	});
}
