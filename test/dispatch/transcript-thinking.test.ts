import assert from "node:assert/strict";
import { test } from "node:test";
import { toDispatchItem } from "../../src/daemon/dispatch-host/transcript.ts";

const entry = (content: unknown) =>
	({ type: "message", id: "a1", timestamp: "", message: { role: "assistant", content } }) as never;

test("assistant items carry their thinking, truncated when huge", () => {
	const item = toDispatchItem(
		entry([
			{ type: "thinking", thinking: " first " },
			{ type: "thinking", thinking: "second" },
			{ type: "text", text: "Hi" },
		]),
	);
	assert.equal(item?.thinking, "first\n\nsecond");
	const big = toDispatchItem(
		entry([
			{ type: "thinking", thinking: "x".repeat(9000) },
			{ type: "text", text: "ok" },
		]),
	);
	assert.equal(big?.thinking?.length, 8000);
	assert.equal(toDispatchItem(entry([{ type: "text", text: "plain" }]))?.thinking, undefined);
});
