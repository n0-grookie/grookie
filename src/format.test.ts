import assert from "node:assert/strict";
import { test } from "node:test";

import { deliveryNonce, formatForModel, splitForDiscord, stripMention } from "./format.ts";

test("short text is one message", () => {
	assert.deepEqual(splitForDiscord("hello"), ["hello"]);
});

test("long text splits at line breaks within the limit", () => {
	const line = "x".repeat(90);
	const text = Array.from({ length: 50 }, () => line).join("\n");
	const chunks = splitForDiscord(text, 500);
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) {
		assert.ok(chunk.length <= 500, `chunk of ${chunk.length}`);
		assert.ok(!chunk.startsWith("\n"));
	}
	assert.equal(chunks.join("\n"), text);
});

test("an open code fence is closed and reopened with its language", () => {
	const code = Array.from({ length: 40 }, (_, i) => `let value${i} = ${i};`).join("\n");
	const chunks = splitForDiscord(`Here:\n\`\`\`rust\n${code}\n\`\`\`\nDone.`, 300);
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) {
		assert.ok(chunk.length <= 300);
		const fences = chunk.split("\n").filter((line) => line.startsWith("```")).length;
		assert.equal(fences % 2, 0, `unbalanced fences in:\n${chunk}`);
	}
	assert.ok(chunks[1]?.startsWith("```rust\n"));
});

test("text without breaks is cut hard", () => {
	const chunks = splitForDiscord("y".repeat(1_000), 300);
	assert.ok(chunks.every((chunk) => chunk.length <= 300));
	assert.equal(chunks.join(""), "y".repeat(1_000));
});

test("mentions are removed", () => {
	assert.equal(stripMention("<@123> hi  there <@!123>", "123"), "hi there");
});

test("model-facing messages use Discord IDs and reactions name their target", () => {
	const base = { authorName: "Ann", at: "2026-12-21 13:00 UTC", text: "hi", messageId: "m1" };
	assert.equal(formatForModel(base), "[msgm1 Ann]: hi");
	assert.equal(
		formatForModel({ ...base, messageId: "reaction-event", reaction: { targetMessageId: "m1", emoji: ":wave:" } }),
		"[Ann reacted with :wave: to msgm1]",
	);
	assert.equal(formatForModel({ ...base, messageId: "lead-intake:m1" }), "[2026-12-21 13:00 UTC] Ann: hi");
});

test("nonces are stable, distinct, and fit Discord", () => {
	assert.equal(deliveryNonce(7, 0), deliveryNonce(7, 0));
	assert.notEqual(deliveryNonce(7, 0), deliveryNonce(7, 1));
	assert.ok(deliveryNonce(7, 0).length <= 25);
});
