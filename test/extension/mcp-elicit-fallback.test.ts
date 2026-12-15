/**
 * Fallback mirror (plan elicit-v2 T8): an `approval_required` MCP result becomes the same URL-mode
 * needs-you item an elicitation opens, once per approval, and not for calls already elicited.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HelmClient } from "../../src/client/index.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { elicitationPlugin } from "../../src/daemon/elicitation/index.ts";
import {
	approvalRequired,
	markElicited,
	openParams,
	registerFallback,
} from "../../src/extension/mcp-elicit/fallback.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

type Handler = (event: Record<string, unknown>) => Promise<void> | void;

function fakePi() {
	const handlers: Handler[] = [];
	// SAFETY: registerFallback only calls `pi.on("tool_result", …)`.
	const pi = {
		on: (name: string, h: Handler) => name === "tool_result" && handlers.push(h),
	} as unknown as ExtensionAPI;
	const fire = async (e: Record<string, unknown>) => {
		for (const h of handlers) await h(e);
	};
	return { pi, fire };
}

const pending = (id = "ap1") => ({
	status: "approval_required",
	approvalId: id,
	approvalUrl: `https://agents.example/approvals/${id}`,
	expiresAt: Date.parse("2030-01-01T00:00:00Z"),
});

const result = (toolCallId: string, structuredContent: unknown) => ({
	type: "tool_result",
	toolCallId,
	toolName: "mcp__hub__desk_add_comment",
	input: {},
	content: [{ type: "text", text: "approval required" }],
	structuredContent,
	isError: true,
});

describe("mcp-elicit fallback: parsing", () => {
	it("reads approval_required payloads and ignores the rest", () => {
		assert.deepEqual(approvalRequired(pending()), {
			approvalId: "ap1",
			url: "https://agents.example/approvals/ap1",
			expiresAt: "2030-01-01T00:00:00.000Z",
		});
		// Pi's MCP tools pass the whole CallToolResult as the event's structured content.
		assert.deepEqual(
			approvalRequired({ content: [], isError: true, structuredContent: pending() }),
			approvalRequired(pending()),
		);
		assert.equal(approvalRequired({ content: [], structuredContent: { status: "ok" } }), undefined);
		assert.equal(approvalRequired({ status: "ok" }), undefined);
		assert.equal(approvalRequired({ status: "approval_required" }), undefined);
		assert.equal(approvalRequired({ status: "approval_required", approvalUrl: "javascript:x" }), undefined);
		assert.equal(approvalRequired("approval_required"), undefined);
		const p = openParams("mcp__hub__desk_add_comment", approvalRequired(pending()) as never);
		assert.equal(p.server, "hub");
		assert.equal(p.mode, "url");
		assert.match(p.message, /desk_add_comment/);
		assert.equal(p.expiresAt, "2030-01-01T00:00:00.000Z");
	});

	it("opens once per approval and skips elicited calls", async () => {
		const calls: unknown[] = [];
		// SAFETY: the fallback only calls `request`.
		const client = { request: async (_m: string, p: unknown) => calls.push(p) } as unknown as HelmClient;
		const { pi, fire } = fakePi();
		registerFallback(pi, { client: async () => client });
		markElicited("c0");
		await fire(result("c0", pending("ap0")));
		await fire(result("c1", { status: "done" }));
		await fire(result("c2", pending()));
		await fire(result("c3", pending()));
		assert.equal(calls.length, 1);
	});
});

describe("mcp-elicit fallback: helmd item", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-elicit-fb-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("adds the URL-mode needs-you item on the thread's agent", async () => {
		const world = new FakePiWorld();
		// A fixed clock a month before the approval expires: the expiry timer only fires if advanced.
		const clock = new ManualClock(Date.parse("2029-12-01T00:00:00Z"));
		h = await boot(home, { world, clock, plugins: [elicitationPlugin()] });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const threadClient = await h.child("thread", thread.id);
		const { pi, fire } = fakePi();
		const errors: unknown[] = [];
		registerFallback(pi, { client: async () => threadClient, onError: (e) => errors.push(e) });
		await fire(result("c1", pending()));
		assert.deepEqual(errors, []);
		const harness = h;
		await waitFor(() => harness.digests.current("board").needsYou.some((i) => i.elicitation));
		const item = harness.digests.current("board").needsYou.find((i) => i.elicitation);
		assert.ok(item);
		assert.equal(item.link, "https://agents.example/approvals/ap1");
		assert.deepEqual(
			(item.options ?? []).map((o) => o.label),
			["Open approval", "Decline"],
		);
		assert.deepEqual(item.elicitation, { threadId: thread.id, server: "hub", mode: "url" });
	});
});
