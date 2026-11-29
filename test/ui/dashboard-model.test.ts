import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildDashboardRows,
	buildThreadDetail,
	dashboardText,
	liveLine,
	threadLook,
	threadText,
} from "../../src/extension/ui/dashboard-model.ts";
import { matchCaptains, matchThreads } from "../../src/extension/ui/match.ts";
import { designCaptains, thread } from "./fixtures.ts";

const NOW = Date.parse("2025-01-01T12:05:00Z");

function threads() {
	return [
		thread("board-captain", "board", "captain", "idle", { lastReply: "Started board-2 for the restyle." }),
		thread("board-1", "board", "e2e flake", "running", { updatedAt: "2025-01-01T12:04:00.000Z" }),
		thread("board-2", "board", "restyle", "needs_input", { needs: "Which breakpoint?" }),
		thread("board-3", "board", "old", "archived"),
		thread("warp-captain", "warp", "captain", "running"),
		thread("warp-7", "warp", "codemode", "idle", {
			lastReply: "Tests green.\nDetails follow.",
			queuedSince: "2025-01-01T12:04:30.000Z",
		}),
		thread("ghost-1", "ghost", "orphan", "error", { error: "provider overloaded" }),
	];
}

describe("dashboard rows", () => {
	it("lists captains in widget order, each followed by its crew, attention first, archived hidden", () => {
		const rows = buildDashboardRows(designCaptains(), threads(), NOW);
		assert.deepEqual(
			rows.map((r) => `${r.kind}:${r.threadId}`),
			[
				"captain:board-captain",
				"crew:board-2",
				"crew:board-1",
				"captain:warp-captain",
				"crew:warp-7",
				"captain:gatekeeper-captain",
				"crew:ghost-1",
			],
		);
		const board = rows[0]!;
		assert.equal(board.label, "Board @board");
		assert.equal(board.summary, "needs you: merge #41?");
		assert.equal(board.counts, "2 crew · 2 running");
		assert.equal(rows[1]!.summary, "Which breakpoint?");
		assert.equal(rows[1]!.state, "needs input");
		assert.equal(rows[2]!.age, "1m");
		assert.equal(rows[4]!.state, "queued");
		assert.equal(rows[4]!.summary, "Tests green.");
		assert.equal(rows[6]!.summary, "provider overloaded");
	});

	it("carries a captain's deployment links as a live line", () => {
		const captains = designCaptains();
		const board = captains.find((c) => c.captainId === "board");
		assert.ok(board);
		board.digest = {
			...board.digest,
			deployments: [
				{ url: "https://board.workers.dev", label: "prod", updatedAt: "2025-01-01T12:00:00Z" },
				{ url: "https://docs.board.dev", updatedAt: "2025-01-01T12:00:00Z" },
			],
		};
		const rows = buildDashboardRows(captains, threads(), NOW);
		const row = rows.find((r) => r.threadId === "board-captain");
		assert.equal(row?.links, "live: prod https://board.workers.dev · https://docs.board.dev");
		assert.equal(rows.find((r) => r.threadId === "warp-captain")?.links, "");
		assert.ok(dashboardText(rows).includes("  live: prod https://board.workers.dev · https://docs.board.dev"));
		assert.equal(liveLine(undefined), "");
	});

	it("reads held and queued sub-states", () => {
		assert.equal(threadLook({ state: "stopped", heldBy: "helm open (pid 4)" }).label, "held");
		assert.equal(threadLook({ state: "idle", queuedSince: "x" }).label, "queued");
		assert.equal(threadLook({ state: "interrupted", waitingForNetwork: "x" }).label, "waiting for network");
		assert.equal(threadLook({ state: "running", queuedSince: "x" }).label, "running");
	});

	it("has a plain-text form for RPC hosts", () => {
		const text = dashboardText(buildDashboardRows(designCaptains(), threads(), NOW));
		assert.match(text[0]!, /^⚑ Board @board — needs you: merge #41\? \[2 crew · 2 running\] \(captain idle\)$/);
		assert.match(text[1]!, /^ {4}\? board-2 restyle — needs input · .* · Which breakpoint\?$/);
		assert.deepEqual(dashboardText([]), ["No captains yet."]);
	});
});

describe("thread detail", () => {
	it("summarizes state, model, usage and the transcript", () => {
		const t = thread("board-2", "board", "restyle", "needs_input", { needs: "Which breakpoint?" });
		const d = buildThreadDetail(
			t,
			[
				{ entryId: "1", timestamp: "", role: "user", text: "Restyle the inspector" },
				{ entryId: "2", timestamp: "", role: "tool", toolName: "bash", text: "npm test", isError: true },
				{ entryId: "3", timestamp: "", role: "assistant", text: "Which breakpoint?" },
				{ entryId: "4", timestamp: "", role: "assistant", text: "   " },
			],
			NOW,
		);
		assert.equal(d.title, "board-2 · restyle");
		assert.match(d.meta, /^crew of board · needs input · claude-opus-5-5 · 3 turns · \$0\.42 · updated 5m ago$/);
		assert.deepEqual(d.status, { text: "needs: Which breakpoint?", tone: "warning" });
		assert.deepEqual(
			d.items.map((i) => i.label),
			["user", "tool bash", "assistant"],
		);
		const text = threadText(d);
		assert.equal(text[0], "board-2 · restyle");
		assert.ok(text.includes("[tool bash]"));
	});

	it("falls back to the last reply without a transcript", () => {
		const d = buildThreadDetail(
			thread("warp-7", "warp", "codemode", "idle", { lastReply: "Tests green." }),
			undefined,
			NOW,
		);
		assert.deepEqual(threadText(d).slice(-2), ["Last reply:", "Tests green."]);
	});
});

describe("matching", () => {
	const caps = designCaptains();
	it("matches captains by alias, slug, name start, or a word of the name", () => {
		assert.deepEqual(
			matchCaptains(caps, "@board").map((c) => c.captainId),
			["board"],
		);
		assert.deepEqual(
			matchCaptains(caps, "agent").map((c) => c.captainId),
			["warp"],
		);
		assert.deepEqual(
			matchCaptains(caps, "Gate").map((c) => c.captainId),
			["gatekeeper"],
		);
		assert.deepEqual(matchCaptains(caps, "zzz"), []);
	});
	it("matches threads by id, by captain, or by prefix", () => {
		const ts = threads();
		assert.deepEqual(
			matchThreads(ts, caps, "board-2").map((t) => t.id),
			["board-2"],
		);
		assert.deepEqual(
			matchThreads(ts, caps, "warp").map((t) => t.id),
			["warp-captain"],
		);
		assert.deepEqual(
			matchThreads(ts, caps, "ghost").map((t) => t.id),
			["ghost-1"],
		);
	});
});
