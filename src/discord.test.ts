import assert from "node:assert/strict";
import { test } from "node:test";

import { isReactionCandidate } from "./discord.ts";

function target(id: string, bot: boolean): Parameters<typeof isReactionCandidate>[0] {
	return { author: { id, bot } } as unknown as Parameters<typeof isReactionCandidate>[0];
}

test("reaction notifications are limited to Grookie's messages and joined threads", () => {
	assert.equal(isReactionCandidate(target("grookie", true), "grookie", false), true);
	assert.equal(isReactionCandidate(target("ann", false), "grookie", true), true);
	assert.equal(isReactionCandidate(target("ann", false), "grookie", false), false);
	assert.equal(isReactionCandidate(target("other-bot", true), "grookie", true), false);
});
