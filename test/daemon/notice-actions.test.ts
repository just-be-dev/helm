import assert from "node:assert/strict";
import { test } from "node:test";
import { noticeActions } from "../../src/daemon/dispatch-host/notice-actions.ts";

test("Pi's MCP status notice offers a sign-in per server that needs one", () => {
	const text =
		"MCP servers need attention:\n  config: bad entry\n  platform: needs sign-in\n  docs: failed: boom\n  linear: needs sign-in\nRun /mcp to fix.";
	assert.deepEqual(noticeActions(text), [
		{ kind: "mcp-login", label: "Sign in to platform", command: "pi mcp login platform", target: "platform" },
		{ kind: "mcp-login", label: "Sign in to linear", command: "pi mcp login linear", target: "linear" },
	]);
});

test("other notices and unsafe names offer nothing", () => {
	assert.deepEqual(noticeActions("Agent list: helm"), []);
	assert.deepEqual(noticeActions("MCP servers need attention:\n  docs: failed: x\nRun /mcp to fix."), []);
	assert.deepEqual(noticeActions("MCP servers need attention:\n  a;rm: needs sign-in"), []);
});
