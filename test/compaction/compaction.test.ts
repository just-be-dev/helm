/**
 * Helm's background compaction: config, the planner, the controller (thresholds, never inside a
 * turn, the swap at a boundary and through Pi's hook, fallbacks, persistence), the summary call
 * and the prompt. No model calls: a fake session and a fake summariser.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPiCompactionRefusal } from "../../src/daemon/supervisor/supervisor.ts";
import {
	type CompactionDeps,
	CompactionController,
	forceTokens,
	HELD_ENTRY_TYPE,
} from "../../src/extension/compaction/controller.ts";
import { registerCompaction } from "../../src/extension/compaction/index.ts";
import {
	checkHeld,
	estimateEntriesTokens,
	estimateMessageTokens,
	isCutPoint,
	piKeepRecentTokens,
	piWouldRefuseCompaction,
	planCatchUp,
	planSummary,
	promptAfterBase,
	tokenScale,
} from "../../src/extension/compaction/plan.ts";
import {
	buildSummaryPrompt,
	capSummary,
	cleanPointers,
	finishSummary,
	hasTemplate,
	MAX_POINTERS,
	parsePointer,
	pointersOf,
	RECALL_BLOCK_START,
	recallNote,
	STATE_BLOCK_END,
	STATE_BLOCK_START,
	SUMMARY_MAX_TOKENS,
	SUMMARY_SECTIONS,
	stripHelmBlocks,
	stripStateBlock,
	summaryTokens,
	withStateBlock,
} from "../../src/extension/compaction/prompt.ts";
import {
	fitTranscript,
	resolveSummaryModel,
	serializeWithRefs,
	summarizeWithModel,
} from "../../src/extension/compaction/summarize.ts";
import {
	capText,
	capToolOutputs,
	TOOL_OUTPUT_MAX_CHARS,
	toolOutputMaxChars,
} from "../../src/extension/compaction/tool-cap.ts";
import {
	type CompactionSettings,
	compactionSettings,
	DEFAULT_CONFIG,
	resolveConfig,
} from "../../src/protocol/config.ts";
import { FakeSession, FakeSummarizer, grow, SETTINGS, templateSummary, tick } from "./helpers.ts";

// ---------------------------------------------------------------- config

describe("compaction config", () => {
	it("has absolute per-role defaults: agent 120k/160k (15k kept), thread 110k/140k (15k kept), 40k growth, haiku", () => {
		const agent = compactionSettings(DEFAULT_CONFIG, "agent");
		assert.deepEqual(agent, {
			enabled: true,
			model: "anthropic/claude-haiku-5-5",
			startTokens: 120_000,
			swapTokens: 160_000,
			keepRecentTokens: 15_000,
			minGrowthTokens: 40_000,
			maxFailures: 2,
			waitMs: 60_000,
			idleCompactMinutes: 50,
			idleCompactMinTokens: 60_000,
		});
		const workThread = compactionSettings(DEFAULT_CONFIG, "thread");
		assert.equal(workThread.startTokens, 110_000);
		assert.equal(workThread.swapTokens, 140_000);
		assert.equal(workThread.keepRecentTokens, 15_000);
		assert.equal(workThread.minGrowthTokens, 40_000);
		// Post-compaction ~23k fixed prompt + ~4k summary + 15k kept leaves ~95k of headroom, well
		// under Pi's own threshold on a 200k window.
		assert.ok(workThread.swapTokens - (23_000 + 4_000 + workThread.keepRecentTokens) >= 2 * workThread.minGrowthTokens);
		assert.equal(workThread.idleCompactMinutes, 0, "only agents compact when idle");
		assert.equal(compactionSettings(DEFAULT_CONFIG, "dispatch").swapTokens, 160_000);
		assert.equal(compactionSettings(DEFAULT_CONFIG, "dispatch").keepRecentTokens, 25_000);
	});

	it("applies shared values and per-role overrides", () => {
		const { config, warnings } = resolveConfig({
			compaction: {
				model: "openai/gpt-mini",
				keepRecentTokens: 30_000,
				waitSeconds: 10,
				maxFailures: 3,
				minGrowthTokens: 30_000,
				agent: { startTokens: 80_000, swapTokens: 100_000, model: "anthropic/claude-sonnet-5-5" },
				thread: { enabled: false, keepRecentTokens: 40_000, minGrowthTokens: 0 },
			},
		});
		assert.deepEqual(warnings, []);
		const agent = compactionSettings(config, "agent");
		assert.equal(agent.startTokens, 80_000);
		assert.equal(agent.swapTokens, 100_000);
		assert.equal(agent.model, "anthropic/claude-sonnet-5-5");
		assert.equal(agent.keepRecentTokens, 30_000);
		assert.equal(agent.waitMs, 10_000);
		assert.equal(agent.maxFailures, 3);
		assert.equal(agent.minGrowthTokens, 30_000);
		const workThread = compactionSettings(config, "thread");
		assert.equal(workThread.enabled, false);
		assert.equal(workThread.keepRecentTokens, 40_000);
		assert.equal(workThread.model, "openai/gpt-mini");
		assert.equal(workThread.minGrowthTokens, 0);
		assert.equal(workThread.swapTokens, 140_000, "unset role values keep their defaults");
	});

	it("a role may turn itself on when compaction is off globally", () => {
		const { config } = resolveConfig({ compaction: { enabled: false, agent: { enabled: true } } });
		assert.equal(compactionSettings(config, "agent").enabled, true);
		assert.equal(compactionSettings(config, "thread").enabled, false);
	});

	it("warns about wrong values and unknown keys, and keeps start at or below swap", () => {
		const { config, warnings } = resolveConfig({
			compaction: {
				enabled: "yes",
				model: "no-slash",
				swapTokens: 5,
				agent: { startTokens: 200_000, swapTokens: 150_000, keep: 1 },
				thread: "big",
			},
		});
		assert.ok(warnings.some((w) => w.includes("ignoring compaction.enabled")));
		assert.ok(warnings.some((w) => w.includes("ignoring compaction.model")));
		assert.ok(warnings.some((w) => w.includes("unknown key compaction.swapTokens")));
		assert.ok(warnings.some((w) => w.includes("unknown key compaction.agent.keep")));
		assert.ok(warnings.some((w) => w.includes("ignoring compaction.thread (expected an object)")));
		assert.ok(warnings.some((w) => w.includes("startTokens (200000) is above swapTokens (150000)")));
		assert.equal(config.compaction.enabled, true);
		assert.equal(compactionSettings(config, "agent").startTokens, 150_000);
	});
});

// ---------------------------------------------------------------- planner

describe("compaction planner", () => {
	it("cuts so that about keepRecentTokens stay verbatim, never at a tool result", () => {
		const s = new FakeSession();
		s.system();
		for (let i = 0; i < 8; i++) s.turn(20_000);
		const plan = planSummary(s.entries, 25_000);
		assert.ok(plan);
		const cutIndex = s.entries.findIndex((e) => e.sourceEntry.id === plan.cutEntryId);
		const cut = s.entries[cutIndex]!;
		assert.ok(isCutPoint(cut));
		assert.notEqual(cut.sourceEntry.message?.role, "toolResult");
		assert.ok(plan.keptTokens >= 25_000, `kept ${plan.keptTokens}`);
		assert.ok(plan.keptTokens < 25_000 + 20_000, "not much more than one turn extra");
		// Everything before the cut is summarised (system messages left out), nothing after it.
		assert.equal(plan.messages.length, cutIndex - 1);
		assert.ok(plan.messages.every((m) => (m as { role: string }).role !== "system"));
		assert.equal(plan.baseId, null);
		assert.equal(plan.previousSummary, undefined);
	});

	it("scales its estimate by the provider's usage, so keepRecentTokens are real tokens", () => {
		// Assistant calls that report twice the estimated growth (code and tool output tokenise denser
		// than characters / 4).
		const s = new FakeSession();
		let prompt = 20_000;
		for (let i = 0; i < 10; i++) {
			s.turn(10_000);
			const last = s.entries.at(-1)!;
			(last.messages[0] as { usage?: unknown }).usage = { input: 1, cacheRead: prompt, cacheWrite: 0, output: 0 };
			prompt += 20_000;
		}
		const scale = tokenScale(s.entries);
		assert.ok(scale > 1.9 && scale < 2.1, `scale ${scale}`);
		const plan = planSummary(s.entries, 30_000);
		assert.ok(plan);
		const cutIndex = s.entries.findIndex((e) => e.sourceEntry.id === plan.cutEntryId);
		const keptEstimate = estimateEntriesTokens(s.entries.slice(cutIndex));
		assert.ok(keptEstimate < 20_000, `about 15k estimated (30k real) kept, not 30k estimated: ${keptEstimate}`);
		assert.ok(plan.keptTokens >= 30_000 && plan.keptTokens < 45_000, `kept ${plan.keptTokens}`);
		assert.equal(tokenScale(new FakeSession().entries), 1, "nothing to measure: the plain estimate");
	});

	it("skips usage from before the base compaction and finds the context size after it", () => {
		const usage = (prompt: number) => ({ input: 0, cacheRead: prompt, cacheWrite: 0, output: 0 });
		const entry = (id: string, timestamp: string, message: Record<string, unknown>) => ({
			sourceEntry: { type: "message", id, timestamp, message: { role: message.role as string } },
			messages: [message],
		});
		const big = "x".repeat(40_000); // 10k estimated
		const entries = [
			{
				sourceEntry: { type: "compaction", id: "c", summary: "s", timestamp: "2026-12-01T10:00:00Z" },
				messages: [{ role: "compactionSummary", summary: "s" }],
			},
			// Kept from before the compaction: its usage is of the old, larger context.
			entry("k1", "2026-12-01T09:00:00Z", { role: "assistant", content: big, usage: usage(150_000) }),
			entry("k2", "2026-12-01T09:01:00Z", { role: "toolResult", content: big }),
			entry("n1", "2026-12-01T10:01:00Z", { role: "assistant", content: big, usage: usage(50_000) }),
			entry("n2", "2026-12-01T10:02:00Z", { role: "toolResult", content: big }),
			entry("n3", "2026-12-01T10:03:00Z", { role: "assistant", content: big, usage: usage(80_000) }),
		];
		assert.equal(promptAfterBase(entries), 50_000);
		assert.equal(tokenScale(entries), 1.5, "only n1 to n3: 30k real over 20k estimated");
		assert.equal(promptAfterBase(entries.slice(1)), undefined, "no compaction: no floor");
	});

	it("builds on the previous compaction and has nothing to do for a short session", () => {
		const s = new FakeSession();
		s.turn(10_000);
		assert.equal(planSummary(s.entries, 25_000), undefined, "all of it is recent");
		for (let i = 0; i < 4; i++) s.turn(20_000);
		const first = planSummary(s.entries, 25_000)!;
		s.applyCompaction("old summary", first.cutEntryId);
		for (let i = 0; i < 4; i++) s.turn(20_000);
		const next = planSummary(s.entries, 25_000)!;
		assert.equal(next.baseId, s.entries[0]!.sourceEntry.id);
		assert.equal(next.previousSummary, "old summary");
		assert.ok(next.messages.every((m) => (m as { role: string }).role !== "compactionSummary"));
		assert.equal(planSummary(s.entries, 25_000, 10_000_000), undefined, "below the minimum");
	});

	it("plans a catch-up from the held cut: nothing between the two cuts lost, never at a tool result", () => {
		const s = new FakeSession();
		s.system();
		for (let i = 0; i < 6; i++) s.turn(20_000);
		const first = planSummary(s.entries, 25_000)!;
		for (let i = 0; i < 3; i++) s.turn(20_000);
		const held = { cutEntryId: first.cutEntryId, baseId: first.baseId, summary: "held summary" };
		const plan = planCatchUp(s.entries, held, 25_000)!;
		assert.ok(plan);
		const from = s.entries.findIndex((e) => e.sourceEntry.id === first.cutEntryId);
		const to = s.entries.findIndex((e) => e.sourceEntry.id === plan.cutEntryId);
		assert.ok(isCutPoint(s.entries[to]!));
		assert.notEqual(s.entries[to]!.sourceEntry.message?.role, "toolResult");
		assert.deepEqual(
			plan.messages,
			s.entries.slice(from, to).flatMap((e) => e.messages),
			"exactly the entries from the held cut up to the new cut",
		);
		assert.equal(plan.previousSummary, "held summary");
		assert.equal(plan.baseId, null);
		assert.ok(plan.keptTokens >= 25_000 && plan.keptTokens < 45_000, `kept ${plan.keptTokens}`);
		assert.equal(planCatchUp(s.entries, { ...held, cutEntryId: "nope" }, 25_000), undefined, "cut gone");
		assert.equal(planCatchUp(s.entries, held, 25_000, 1e9), undefined, "too little to move");
		s.applyCompaction("pi's", plan.cutEntryId);
		assert.equal(planCatchUp(s.entries, held, 25_000), undefined, "compacted since");
	});

	it("checks a held summary: compacted since, cut gone, verbatim part too big", () => {
		const s = new FakeSession();
		for (let i = 0; i < 6; i++) s.turn(20_000);
		const plan = planSummary(s.entries, 25_000)!;
		const held = { cutEntryId: plan.cutEntryId, baseId: plan.baseId };
		assert.equal(checkHeld(s.entries, held, 60_000).ok, true);
		s.turn(20_000);
		s.turn(20_000);
		assert.equal((checkHeld(s.entries, held, 60_000) as { why: string }).why, "stale");
		assert.equal((checkHeld(s.entries, { ...held, cutEntryId: "nope" }, 1e9) as { why: string }).why, "gone");
		s.applyCompaction("pi's", plan.cutEntryId);
		assert.equal((checkHeld(s.entries, held, 1e9) as { why: string }).why, "compacted");
	});

	it("estimates tokens from text, skipping thinking and counting images", () => {
		assert.equal(estimateMessageTokens({ role: "user", content: "abcd".repeat(10) }), 10);
		assert.equal(
			estimateMessageTokens({ role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(400) }] }),
			0,
		);
		assert.ok(estimateMessageTokens({ role: "user", content: [{ type: "image", data: "…" }] }) >= 1200);
	});
});

// ---------------------------------------------------------------- controller

interface Rig {
	s: FakeSession;
	sum: FakeSummarizer;
	c: CompactionController;
	compacted: Array<{ byHelm: boolean }>;
	appended: Array<{ type: string; data: unknown }>;
	settings: CompactionSettings;
}

function rig(
	patch: Partial<CompactionSettings> = {},
	stateBlock?: () => Promise<string | undefined>,
	piKeep?: number | (() => number),
	extra: Partial<CompactionDeps> = {},
): Rig {
	const s = new FakeSession();
	const sum = new FakeSummarizer();
	const compacted: Array<{ byHelm: boolean }> = [];
	const appended: Array<{ type: string; data: unknown }> = [];
	const settings = { ...SETTINGS, ...patch };
	const c = new CompactionController({
		role: "agent",
		settings: async () => settings,
		summarize: sum.summarize,
		appendEntry: (type, data) => {
			appended.push({ type, data });
			s.custom.push({ type: "custom", id: `x${appended.length}`, customType: type, data });
		},
		onCompacted: (info) => compacted.push(info),
		historyThreadId: "board-agent",
		...(stateBlock ? { stateBlock } : {}),
		...(piKeep !== undefined ? { piKeepRecentTokens: typeof piKeep === "function" ? piKeep : () => piKeep } : {}),
		...extra,
	});
	c.onSessionStart(s);
	return { s, sum, c, compacted, appended, settings };
}

describe("compaction controller: the background summary", () => {
	it("starts once at startTokens, at a turn boundary, and shows a status while it runs", async () => {
		const { s, sum, c } = rig();
		grow(s, 100_000);
		assert.deepEqual(await c.onTurnEnd(s), []);
		assert.equal(sum.calls.length, 0, "below startTokens");
		grow(s, 125_000);
		assert.deepEqual(await c.onTurnEnd(s), [], "a boundary never blocks on the summary");
		assert.equal(sum.calls.length, 1);
		assert.deepEqual(s.statuses.at(-1), ["helm-compaction", "summarising context in the background"]);
		s.turn(5_000);
		s.tokens = 130_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 1, "one at a time");
		const request = sum.last().request;
		assert.equal(request.model, "anthropic/claude-haiku-5-5");
		assert.equal(request.role, "agent");
		sum.last().resolve();
		await c.idle();
		assert.deepEqual(s.statuses.at(-1), ["helm-compaction", undefined]);
		assert.ok(c.state().held);
		s.turn(5_000);
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 1, "none while one is held");
	});

	it("never summarises the turn in progress: the cut is a completed message and the newest entries stay verbatim", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		// The newest turn is still running: a tool call whose result is the last entry.
		s.user(500, "current-question");
		s.assistant(500, "current-call");
		s.toolResult(500);
		await c.onTurnEnd(s);
		const { request } = sum.last();
		const texts = request.messages.map((m) => JSON.stringify((m as { content: unknown }).content));
		assert.ok(!texts.some((t) => t.includes("current-")), "the current turn is not in the summary");
		const plan = planSummary(s.entries, SETTINGS.keepRecentTokens)!;
		assert.ok(isCutPoint(s.entries.find((e) => e.sourceEntry.id === plan.cutEntryId)!));
	});

	it("does not start when off, and stops after maxFailures failed summaries", async () => {
		const off = rig({ enabled: false });
		grow(off.s, 170_000);
		await off.c.onTurnEnd(off.s);
		await off.c.onSettled(off.s);
		assert.equal(off.sum.calls.length, 0);
		assert.equal(off.s.compactCalls, 0);

		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().reject(new Error("overloaded"));
		await c.idle();
		await c.onTurnEnd(s);
		sum.last().reject(new Error("overloaded"));
		await c.idle();
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 2, "no third try");
		assert.equal(c.state().failures, 2);
	});
});

describe("compaction controller: the swap", () => {
	it("swaps in the held summary at the next boundary past swapTokens, with the state block", async () => {
		let block = "## Helm state\n- board-1 running";
		// keepRecentTokens 36k: the cut keeps ~38k of the 20k turns, under keep + slack (45k), so no catch-up.
		const { s, sum, c, compacted } = rig({ keepRecentTokens: 36_000 }, async () => block);
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve(templateSummary("agent work"));
		await c.idle();
		const cut = c.state().held!.cutEntryId;
		s.turn(2_000);
		s.tokens = 150_000;
		const below = await c.onTurnEnd(s);
		assert.equal(below.length, 1, "below swapTokens only the held summary is saved");
		assert.equal(below[0]!.type, "custom");
		s.commit(below);
		block = "## Helm state\n- board-1 idle";
		s.turn(2_000);
		s.tokens = 165_000;
		const drafts = await c.onBeforeSettle(s, "completed");
		assert.equal(drafts.length, 1);
		const draft = drafts[0]!;
		assert.equal(draft.type, "compaction");
		if (draft.type !== "compaction") return;
		assert.equal(draft.firstKeptEntryId, cut);
		assert.match(draft.summary, /## Goal\n- agent work/);
		assert.ok(draft.summary.includes(`${STATE_BLOCK_START}\n## Helm state\n- board-1 idle\n${STATE_BLOCK_END}`));
		// The recall note sits between the model's text and the state block.
		const recall = draft.summary.indexOf(RECALL_BLOCK_START);
		assert.ok(recall > 0 && recall < draft.summary.indexOf(STATE_BLOCK_START));
		assert.match(draft.summary, /history_read with a ref from Pointers \(e\.g\. ref: "board-agent:<entry>"\)/);
		assert.match(draft.summary, /NOTES\.md and RECENT\.md/);
		// The request carried the history thread and one entry id per message.
		const request = sum.calls[0]!.request;
		assert.equal(request.historyThreadId, "board-agent");
		assert.equal(request.entryIds?.length, request.messages.length);
		assert.deepEqual(draft.usage, { input: 1, output: 2 });
		assert.deepEqual((draft.details as { helm: { path: string } }).helm.path, "boundary");
		assert.deepEqual(compacted, [{ byHelm: true }]);
		assert.equal(sum.calls.length, 1, "no model call at swap time");
		s.commit(drafts);
		assert.equal(s.entries[1]!.sourceEntry.id, cut, "Pi keeps the history from the cut");
		assert.equal(c.state().held, undefined);
		assert.deepEqual(await c.onTurnEnd(s), [], "nothing more until the next cycle (tokens unknown)");
	});

	it("after a compaction, waits for minGrowthTokens of new context before summarising or swapping again", async () => {
		const { s, sum, c } = rig({ keepRecentTokens: 36_000, minGrowthTokens: 40_000 });
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve();
		await c.idle();
		s.turn(2_000);
		s.tokens = 165_000;
		s.commit(await c.onTurnEnd(s));
		assert.equal(s.entries[0]!.sourceEntry.type, "compaction");
		// The compaction freed little: the first size Pi reports is still past startTokens and swapTokens.
		s.turn(2_000);
		s.tokens = 150_000;
		assert.deepEqual(await c.onTurnEnd(s), []);
		s.turn(2_000);
		s.tokens = 185_000;
		await c.onSettled(s);
		assert.deepEqual(await c.onBeforeSettle(s, "completed"), []);
		assert.equal(sum.calls.length, 1, "no summary within 40k of growth");
		assert.equal(s.compactCalls, 0);
		s.turn(20_000);
		s.turn(20_000);
		s.tokens = 190_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 2, "summarises again once the context grew 40k");
	});

	it("a new process takes the floor from the first call after the compaction", async () => {
		const { s, sum, c } = rig({ minGrowthTokens: 40_000 });
		grow(s, 100_000);
		s.entries.unshift({
			sourceEntry: { type: "compaction", id: "c0", summary: "s", timestamp: "2026-12-01T10:00:00Z" },
			messages: [{ role: "compactionSummary", summary: "s" }],
		});
		const last = s.entries.at(-1)!;
		last.sourceEntry.timestamp = "2026-12-01T10:05:00Z";
		(last.messages[0] as { usage?: unknown }).usage = { input: 0, cacheRead: 100_000, cacheWrite: 0, output: 0 };
		c.onSessionStart(s);
		s.tokens = 135_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 0, "35k since the compaction");
		s.tokens = 141_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 1);
	});

	it("at swapTokens folds what arrived since the held cut into a catch-up, so ~keepRecentTokens stay", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve(templateSummary("first part"));
		await c.idle();
		const held = c.state().held!;
		s.turn(20_000);
		s.tokens = 161_000;
		const waiting = await c.onTurnEnd(s);
		assert.ok(
			waiting.every((d) => d.type !== "compaction"),
			"the swap waits for the catch-up",
		);
		assert.equal(sum.calls.length, 2);
		const request = sum.last().request;
		assert.match(request.previousSummary ?? "", /first part/, "built on the held summary");
		const from = s.entries.findIndex((e) => e.sourceEntry.id === held.cutEntryId);
		assert.deepEqual(request.messages[0], s.entries[from]!.messages[0], "starts at the held cut: nothing lost");
		s.turn(2_000);
		s.tokens = 163_000;
		assert.ok(
			(await c.onTurnEnd(s)).every((d) => d.type !== "compaction"),
			"still waiting, thread keeps working",
		);
		sum.last().resolve(templateSummary("first and second part"));
		await c.idle();
		s.turn(2_000);
		s.tokens = 165_000;
		const drafts = await c.onTurnEnd(s);
		const swap = drafts.find((d) => d.type === "compaction");
		assert.ok(swap && swap.type === "compaction");
		assert.notEqual(swap.firstKeptEntryId, held.cutEntryId);
		assert.match(swap.summary, /first and second part/);
		assert.deepEqual(swap.usage, { input: 1, output: 2 }, "the first summary was saved with its own usage");
		const before = estimateEntriesTokens(s.entries);
		s.commit(drafts);
		const after = estimateEntriesTokens(s.entries);
		assert.ok(after < 25_000 + 25_000, `post-swap ~keepRecentTokens: ${after} (was ${before})`);
		assert.notEqual(s.entries[1]!.sourceEntry.message?.role, "toolResult", "no tool result without its call");
		assert.equal(sum.calls.length, 2);
	});

	it("swaps the held summary as it is once the catch-up runs past swapTokens + defer", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve();
		await c.idle();
		const cut = c.state().held!.cutEntryId;
		s.turn(20_000);
		s.tokens = 161_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 2, "catch-up started");
		s.turn(2_000);
		s.tokens = 175_000;
		assert.equal((await c.onTurnEnd(s)).length, 0, "still waits within the defer (2 x keep)");
		s.turn(2_000);
		s.tokens = 191_000;
		const drafts = await c.onTurnEnd(s);
		const swap = drafts.find((d) => d.type === "compaction");
		assert.ok(swap && swap.type === "compaction");
		assert.equal(swap.firstKeptEntryId, cut, "the held summary, not the unfinished catch-up");
		s.commit(drafts);
		assert.equal(sum.calls[1]!.request.signal.aborted, true, "the catch-up is dropped");
	});

	it("when idle past swapTokens, runs the catch-up and then applies it with ctx.compact()", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve();
		await c.idle();
		const cut = c.state().held!.cutEntryId;
		s.turn(20_000);
		s.tokens = 161_000;
		s.idle = true;
		await c.onSettled(s);
		assert.equal(s.compactCalls, 0, "waits for the catch-up");
		assert.equal(sum.calls.length, 2);
		sum.last().resolve();
		await c.idle();
		await tick();
		assert.equal(s.compactCalls, 1);
		assert.notEqual(c.state().held!.cutEntryId, cut, "the caught-up summary is the one Pi gets");
	});

	it("does not swap on an aborted or failed run", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve();
		await c.idle();
		s.tokens = 170_000;
		const drafts = await c.onBeforeSettle(s, "error");
		assert.ok(drafts.every((d) => d.type !== "compaction"));
	});

	it("applies a summary that got ready while idle with ctx.compact(); the hook hands it to Pi", async () => {
		const { s, sum, c } = rig();
		grow(s, 165_000);
		await c.onTurnEnd(s);
		s.idle = true;
		await c.onSettled(s);
		assert.equal(s.compactCalls, 0, "nothing to apply yet");
		sum.last().resolve();
		await c.idle();
		await tick();
		assert.equal(s.compactCalls, 1);
		const result = await c.onBeforeCompact(s, { reason: "manual", preparation: { tokensBefore: 165_123 } });
		assert.ok(result);
		assert.equal(result.compaction.firstKeptEntryId, c.state().held?.cutEntryId);
		assert.equal(result.compaction.tokensBefore, 165_123);
		assert.equal(result.compaction.details.helm.path, "hook");
	});
});

describe("compaction controller: a summary that never finishes (cantrip-2)", () => {
	it("times out as a failure, so the next boundary starts a new summary instead of waiting forever", async () => {
		const logs: string[] = [];
		const { s, sum, c } = rig({}, undefined, undefined, { summaryTimeoutMs: 20, log: (m) => logs.push(m) });
		grow(s, 125_000);
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 1);
		// The call never answers (a stalled stream). Before the timeout it blocked every later summary.
		await tick(40);
		await c.idle();
		assert.equal(c.state().summarising, false);
		assert.equal(c.state().failures, 1);
		assert.ok(sum.calls[0]!.request.signal.aborted, "the hung call is aborted");
		assert.deepEqual(s.statuses.at(-1), ["helm-compaction", undefined]);
		assert.ok(logs.some((l) => /background summary failed \(1\/2\): timed out after/.test(l)));
		s.turn(2_000);
		s.tokens = 130_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 2, "a new summary starts");
		sum.last().resolve();
		await c.idle();
		assert.ok(c.state().held);
	});
});

describe("compaction controller: the guard past 1.5x swapTokens", () => {
	it("is 1.5x swapTokens: 210k for threads, 240k for agents", () => {
		assert.equal(forceTokens(compactionSettings(DEFAULT_CONFIG, "thread")), 210_000);
		assert.equal(forceTokens(compactionSettings(DEFAULT_CONFIG, "agent")), 240_000);
	});

	it("drops a summary stuck in flight, summarises now and compacts at the boundary, and logs it", async () => {
		let clock = 1_000_000;
		const logs: string[] = [];
		const { s, sum, c, compacted } = rig({}, undefined, undefined, {
			now: () => clock,
			forceWaitMs: 5_000,
			log: (m) => logs.push(m),
		});
		grow(s, 125_000);
		await c.onTurnEnd(s);
		const stuck = sum.last();
		// The run goes on past swapTokens with nothing held (the summary hangs).
		grow(s, 200_000);
		assert.deepEqual(await c.onTurnEnd(s), []);
		clock += 10_000;
		grow(s, 245_000);
		const pending = c.onTurnEnd(s);
		await tick();
		assert.ok(stuck.request.signal.aborted, "the stuck summary is dropped");
		assert.equal(sum.calls.length, 2, "a fresh summary started");
		sum.last().resolve(templateSummary("forced"));
		const drafts = await pending;
		assert.equal(drafts.length, 1);
		assert.equal(drafts[0]!.type, "compaction");
		assert.deepEqual(compacted, [{ byHelm: true }]);
		assert.ok(logs.some((l) => /GUARD: prompt at 245000 tokens is past 1.5x the swap threshold \(240000\)/.test(l)));
		assert.ok(
			logs.some((l) => l.includes("summary running for 10s")),
			"the log names the controller state",
		);
	});

	it("ignores the failure count: forces a summary after maxFailures", async () => {
		const { s, sum, c } = rig({}, undefined, undefined, { forceWaitMs: 5_000 });
		grow(s, 125_000);
		for (let i = 0; i < 2; i++) {
			await c.onTurnEnd(s);
			sum.last().reject(new Error("overloaded"));
			await c.idle();
		}
		grow(s, 200_000);
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 2, "the normal path gave up");
		grow(s, 241_000);
		const pending = c.onTurnEnd(s);
		await tick();
		assert.equal(sum.calls.length, 3);
		sum.last().resolve();
		const drafts = await pending;
		assert.equal(drafts[0]?.type, "compaction");
	});

	it("without a summary in time: no swap, retries 20k later, and Pi compacts when the run settles", async () => {
		const logs: string[] = [];
		const { s, sum, c } = rig({}, undefined, undefined, { forceWaitMs: 10, log: (m) => logs.push(m) });
		grow(s, 245_000);
		assert.deepEqual(await c.onTurnEnd(s), []);
		assert.equal(sum.calls.length, 1);
		assert.ok(sum.last().request.signal.aborted, "the forced summary is dropped after the wait");
		assert.ok(logs.some((l) => l.includes("GUARD: no summary in time; trying again at 265000 tokens")));
		// The next boundary does not hold the run again until 20k more.
		s.tokens = 250_000;
		await c.onTurnEnd(s);
		assert.equal(sum.calls.length, 2, "a normal background summary, not awaited");
		assert.equal(c.state().summarising, true);
		// Idle: Pi compacts (its hook waits for or makes the summary).
		s.idle = true;
		await c.onSettled(s);
		assert.equal(s.compactCalls, 1);
		await c.onSettled(s);
		assert.equal(s.compactCalls, 1, "once per cycle");
		c.dispose();
	});

	it("does not fire again right after a compaction that left a big context, nor when off", async () => {
		const { s, sum, c } = rig({ minGrowthTokens: 40_000 }, undefined, undefined, { forceWaitMs: 5_000 });
		grow(s, 245_000);
		const pending = c.onTurnEnd(s);
		await tick();
		sum.last().resolve();
		s.commit(await pending);
		// The first measurement after the compaction is the floor; the guard needs 10k of growth.
		s.tokens = 242_000;
		assert.deepEqual(await c.onTurnEnd(s), []);
		assert.equal(sum.calls.length, 1);

		const off = rig({ enabled: false }, undefined, undefined, { forceWaitMs: 5_000 });
		grow(off.s, 300_000);
		assert.deepEqual(await off.c.onTurnEnd(off.s), []);
		off.s.idle = true;
		await off.c.onSettled(off.s);
		assert.equal(off.sum.calls.length + off.s.compactCalls, 0);
	});
});

describe("compaction controller: Pi's own keepRecentTokens", () => {
	it("keeps at least Pi's keep, so an idle swap passes Pi's check when Helm keeps less", async () => {
		const { s, sum, c } = rig({ keepRecentTokens: 15_000 }, undefined, 20_000);
		grow(s, 165_000);
		await c.onTurnEnd(s);
		s.idle = true;
		await c.onSettled(s);
		sum.last().resolve();
		await c.idle();
		await tick();
		const projected = s.sessionManager.buildSessionProjection().entries;
		const cut = projected.findIndex((e) => e.sourceEntry.id === c.state().held?.cutEntryId);
		assert.ok(cut > 0);
		assert.ok(estimateEntriesTokens(projected.slice(cut)) >= 20_000, "the held cut keeps Pi's 20k");
		assert.equal(piWouldRefuseCompaction(s.sessionManager.getBranch(), projected, 20_000), false);
		assert.equal(s.compactCalls, 1, "the idle swap went to Pi");
	});

	it("leaves the swap to the next boundary when Pi would refuse", async () => {
		// Pi's keep went up after the summary was planned (settings changed): its cut would keep everything.
		let piKeep = 20_000;
		const { s, sum, c } = rig({}, undefined, () => piKeep);
		grow(s, 165_000);
		await c.onTurnEnd(s);
		piKeep = 10_000_000;
		s.idle = true;
		await c.onSettled(s);
		sum.last().resolve();
		await c.idle();
		await tick();
		assert.equal(s.compactCalls, 0, "no ctx.compact() Pi would refuse");
		assert.ok(c.state().held, "still held for the next boundary");
	});

	it("reads Pi's keep: model override, then the setting, then 20000", () => {
		const model = { provider: "p", id: "m/1" };
		assert.equal(piKeepRecentTokens({}, model), 20_000);
		assert.equal(piKeepRecentTokens({ compaction: { keepRecentTokens: 5000 } }, model), 5000);
		const overrides = { modelOverrides: { "p/m/1": { keepRecentTokens: 7000 } } };
		assert.equal(piKeepRecentTokens({ compaction: { keepRecentTokens: 5000, ...overrides } }, model), 7000);
		assert.equal(piKeepRecentTokens({ compaction: { keepRecentTokens: -1 } }), 20_000);
	});

	it("helmd treats Pi's refusals as nothing to do", () => {
		assert.equal(isPiCompactionRefusal("pi compact: Nothing to compact (session too small)"), true);
		assert.equal(isPiCompactionRefusal("pi compact: Already compacted"), true);
		assert.equal(isPiCompactionRefusal("pi compact: overloaded"), false);
	});
});

describe("compaction controller: fallbacks", () => {
	it("drops a summary whose verbatim part grew too big and starts a new one", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve();
		await c.idle();
		for (let i = 0; i < 5; i++) s.turn(20_000);
		s.tokens = 230_000;
		const drafts = await c.onTurnEnd(s);
		assert.ok(
			drafts.every((d) => d.type !== "compaction"),
			"stale: not applied",
		);
		assert.equal(sum.calls.length, 2, "summarising again");
		assert.equal(c.state().failures, 0, "not a failure");
	});

	it("drops a summary whose cut is no longer in the history (rewound)", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		sum.last().resolve();
		await c.idle();
		const cut = c.state().held!.cutEntryId;
		s.entries = s.entries.filter((e) => e.sourceEntry.id !== cut);
		s.tokens = 165_000;
		assert.equal(await c.onBeforeCompact(s, { reason: "threshold" }), undefined, "Pi summarises itself");
	});

	it("Pi compacting on its own waits for the summary in flight, then uses it", async () => {
		const { s, sum, c } = rig({ waitMs: 5000 });
		grow(s, 125_000);
		await c.onTurnEnd(s);
		const pending = c.onBeforeCompact(s, { reason: "threshold", preparation: { tokensBefore: 1 } });
		await tick(20);
		sum.last().resolve(templateSummary("waited for"));
		const result = await pending;
		assert.ok(result);
		assert.match(result.compaction.summary, /waited for/);
	});

	it("Pi compacting with nothing held summarises now with the compaction model, then uses it", async () => {
		const { s, sum, c } = rig({ waitMs: 5000 });
		grow(s, 125_000);
		const pending = c.onBeforeCompact(s, { reason: "manual", preparation: { tokensBefore: 1 } });
		await tick(20);
		assert.equal(sum.calls.length, 1, "one summary started by the hook");
		assert.equal(sum.last().request.model, SETTINGS.model);
		sum.last().resolve(templateSummary("made on demand"));
		const result = await pending;
		assert.match(result?.compaction.summary ?? "", /made on demand/);
	});

	it("Pi compacting on its own falls back when the summary takes too long, on overflow, or on abort", async () => {
		const slow = rig({ waitMs: 50 });
		grow(slow.s, 125_000);
		await slow.c.onTurnEnd(slow.s);
		const started = Date.now();
		assert.equal(await slow.c.onBeforeCompact(slow.s, { reason: "threshold" }), undefined);
		assert.ok(Date.now() - started >= 40);

		const overflow = rig({ waitMs: 60_000 });
		grow(overflow.s, 125_000);
		await overflow.c.onTurnEnd(overflow.s);
		const t0 = Date.now();
		assert.equal(await overflow.c.onBeforeCompact(overflow.s, { reason: "overflow" }), undefined);
		assert.ok(Date.now() - t0 < 1000, "overflow does not wait");

		const aborted = rig({ waitMs: 60_000 });
		grow(aborted.s, 125_000);
		await aborted.c.onTurnEnd(aborted.s);
		const abort = new AbortController();
		const pending = aborted.c.onBeforeCompact(aborted.s, { reason: "manual", signal: abort.signal });
		abort.abort();
		assert.equal(await pending, undefined);
	});

	it("a compaction by Pi cancels the summary in flight without counting a failure", async () => {
		const { s, sum, c, compacted } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		const { request } = sum.last();
		c.onCompacted({ fromExtension: false, compactionEntry: {} });
		assert.equal(request.signal.aborted, true);
		await c.idle();
		assert.equal(c.state().failures, 0);
		assert.equal(c.state().summarising, false);
		assert.deepEqual(compacted, [{ byHelm: false }]);
	});

	it("after maxFailures, asks Pi for its own compaction at the next idle point past swapTokens, once", async () => {
		const { s, sum, c } = rig();
		grow(s, 125_000);
		for (let i = 0; i < 2; i++) {
			await c.onTurnEnd(s);
			sum.last().reject(new Error("no credentials"));
			await c.idle();
		}
		s.tokens = 165_000;
		await c.onTurnEnd(s);
		assert.equal(s.compactCalls, 0, "never inside a run");
		s.idle = true;
		await c.onSettled(s);
		assert.equal(s.compactCalls, 1);
		assert.equal(await c.onBeforeCompact(s, { reason: "manual" }), undefined, "Pi writes the summary");
		await c.onSettled(s);
		assert.equal(s.compactCalls, 1, "once per cycle");
		c.onCompacted({ fromExtension: false });
		assert.equal(c.state().failures, 0, "a compaction starts a new cycle");
	});
});

describe("compaction controller: persistence", () => {
	it("saves the held summary at a boundary or when idle, and a new process picks it up", async () => {
		const { s, sum, c, appended } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		s.idle = true;
		sum.last().resolve(templateSummary("saved"));
		await c.idle();
		await tick();
		assert.equal(appended.length, 1, "saved while idle");
		assert.equal(appended[0]!.type, HELD_ENTRY_TYPE);

		const next = new CompactionController({
			role: "agent",
			settings: async () => SETTINGS,
			summarize: new FakeSummarizer().summarize,
			appendEntry: () => undefined,
		});
		next.onSessionStart(s);
		assert.match(next.state().held?.summary ?? "", /saved/);
		s.tokens = 165_000;
		s.idle = false;
		const drafts = await next.onTurnEnd(s);
		assert.equal(drafts[0]?.type, "compaction");

		// A summary made before another compaction is ignored.
		const stale = new CompactionController({
			role: "agent",
			settings: async () => SETTINGS,
			summarize: new FakeSummarizer().summarize,
			appendEntry: () => undefined,
		});
		s.commit(drafts);
		s.custom.push({ type: "custom", id: "old", customType: HELD_ENTRY_TYPE, data: appended[0]!.data });
		stale.onSessionStart(s);
		assert.equal(stale.state().held, undefined);
	});

	it("an idle compaction (Pi's `compact` command on a fresh process) uses the saved summary", async () => {
		const { s, sum, c, appended } = rig();
		grow(s, 125_000);
		await c.onTurnEnd(s);
		s.idle = true;
		sum.last().resolve(templateSummary("held while idle"));
		await c.idle();
		await tick();
		const fresh = new CompactionController({
			role: "agent",
			settings: async () => SETTINGS,
			summarize: async () => {
				throw new Error("must not summarise again");
			},
			appendEntry: () => undefined,
		});
		fresh.onSessionStart(s);
		assert.equal(appended.length, 1);
		const result = await fresh.onBeforeCompact(s, { reason: "manual" });
		assert.match(result?.compaction.summary ?? "", /held while idle/);
	});
});

// ---------------------------------------------------------------- prompt and summariser

describe("compaction prompt", () => {
	it("has the thin sections, pointer rules with refs, and an update mode that merges the previous summary", () => {
		const fresh = buildSummaryPrompt({ role: "thread", conversation: "[User]: fix it", pointers: true });
		for (const h of SUMMARY_SECTIONS) assert.ok(fresh.includes(`## ${h}`), h);
		for (const h of [
			"Goal",
			"Current State",
			"Decisions",
			"Next Step",
			"User Preferences",
			"Files & Branches",
			"Errors",
			"Pointers",
		])
			assert.ok((SUMMARY_SECTIONS as readonly string[]).includes(h));
		assert.match(fresh, /<conversation>\n\[User\]: fix it\n<\/conversation>/);
		assert.match(fresh, /\[ref helm-102:3f9a1c0e\]/, "explains the ref markers");
		assert.match(fresh, new RegExp(`up to ${MAX_POINTERS} refs`));
		assert.match(fresh, new RegExp(`under ${SUMMARY_MAX_TOKENS} tokens`));
		assert.match(fresh, /Do not copy details a pointer can recover/);
		assert.doesNotMatch(fresh, /previous-checkpoint/);
		const noRefs = buildSummaryPrompt({ role: "dispatch", conversation: "[User]: hi" });
		assert.match(noRefs, /Under Pointers write "- none"/);
		const update = buildSummaryPrompt({
			role: "agent",
			conversation: "[User]: next",
			pointers: true,
			previousSummary: finishSummary("## Goal\n- old", recallNote("agent", "x-agent"), "## Helm state\n- x"),
		});
		assert.match(update, /<previous-checkpoint>\n## Goal\n- old\n<\/previous-checkpoint>/);
		assert.doesNotMatch(update, /helm-state|helm-recall/, "the Helm blocks are rebuilt, not fed back");
		assert.match(update, /Newer history takes precedence/);
		assert.match(update, /NOTES\.md \(its plan and memory\) and RECENT\.md/);
	});

	it("checks the template and replaces the state block", () => {
		assert.equal(hasTemplate(templateSummary()), true);
		assert.equal(hasTemplate("## Goal\n- x"), false);
		const once = withStateBlock("summary", "A");
		const twice = withStateBlock(once, "B");
		assert.equal(twice, `summary\n\n${STATE_BLOCK_START}\nB\n${STATE_BLOCK_END}`);
		assert.equal(stripStateBlock(twice), "summary");
	});

	it("ends with a recall note naming the history thread (none for Dispatch or without a thread id)", () => {
		const note = recallNote("thread", "helm-109");
		assert.match(note ?? "", /history_read with a ref from Pointers \(e\.g\. ref: "helm-109:<entry>"\)/);
		assert.match(note ?? "", /history_search \(thread: "helm-109"\)/);
		assert.doesNotMatch(note ?? "", /NOTES\.md/);
		assert.match(recallNote("agent", "helm-agent") ?? "", /NOTES\.md and RECENT\.md/);
		assert.equal(recallNote("dispatch", "dispatch"), undefined);
		assert.equal(recallNote("thread", undefined), undefined);
		const done = finishSummary("## Goal\n- g", note, "state");
		assert.equal(finishSummary(done, note, "state"), done, "idempotent");
		assert.equal(stripHelmBlocks(done), "## Goal\n- g");
		assert.equal(finishSummary("## Goal\n- g", undefined, undefined), "## Goal\n- g");
	});

	it("parses and cleans pointers: ref format, known refs only, no duplicates, at most 15", () => {
		assert.deepEqual(parsePointer("- `helm-102:3f9a1c0e`: full test failure output"), {
			ref: "helm-102:3f9a1c0e",
			what: "full test failure output",
		});
		assert.deepEqual(parsePointer("* helm-agent:ab12 — user's answer on X"), {
			ref: "helm-agent:ab12",
			what: "user's answer on X",
		});
		assert.deepEqual(parsePointer("- ref helm-34:abb0b8e0: task statement"), {
			ref: "helm-34:abb0b8e0",
			what: "task statement",
		});
		assert.deepEqual(parsePointer("- [ref helm-34:abb0b8e0] task"), { ref: "helm-34:abb0b8e0", what: "task" });
		assert.equal(parsePointer("- none"), undefined);
		assert.equal(parsePointer("- see the logs"), undefined);
		const lines = Array.from({ length: 20 }, (_, i) => `- \`t-1:e${i}\`: moment ${i}`);
		const summary = `${templateSummary("x").replace(/## Pointers\n- x/, `## Pointers\n${lines.join("\n")}\n- \`t-1:e0\`: dup\n- \`t-1:bogus\`: made up\n- prose`)}`;
		const known = new Set(Array.from({ length: 20 }, (_, i) => `t-1:e${i}`));
		const cleaned = cleanPointers(summary, known);
		const pointers = pointersOf(cleaned);
		assert.equal(pointers.length, MAX_POINTERS);
		assert.deepEqual(pointers[0], { ref: "t-1:e0", what: "moment 0" });
		assert.ok(!pointers.some((p) => p.ref === "t-1:bogus"));
		assert.match(cleaned, /^- `t-1:e3`: moment 3$/m, "one canonical line per pointer");
		assert.equal(hasTemplate(cleaned), true);
		assert.match(cleanPointers(templateSummary("x"), known), /## Pointers\n- none$/);
		const bare = templateSummary("x").replace(
			/## Pointers\n- x/,
			"## Pointers\n- `3f9a1c0e`: bare entry id\n- `ffffff`: unknown",
		);
		assert.deepEqual(pointersOf(cleanPointers(bare, new Set(["t-1:3f9a1c0e"]))), [
			{ ref: "t-1:3f9a1c0e", what: "bare entry id" },
		]);
	});

	it("enforces the hard size cap and keeps every heading", () => {
		const long = SUMMARY_SECTIONS.map(
			(s, i) =>
				`## ${s}\n${Array.from({ length: i === 1 ? 300 : 20 }, (_, j) => `- ${s} line ${j} ${"detail ".repeat(5)}`).join("\n")}`,
		).join("\n\n");
		assert.ok(summaryTokens(long) > SUMMARY_MAX_TOKENS);
		const capped = capSummary(long);
		assert.ok(summaryTokens(capped) <= SUMMARY_MAX_TOKENS, `${summaryTokens(capped)} tokens`);
		assert.equal(hasTemplate(capped), true);
		assert.match(capped, /cut to fit the size cap/);
		assert.match(capped, /- Goal line 0 /, "short sections are kept whole");
		assert.equal(capSummary("## Goal\n- short"), "## Goal\n- short");
		const prose = "word ".repeat(SUMMARY_MAX_TOKENS * 2);
		assert.ok(summaryTokens(capSummary(prose)) <= SUMMARY_MAX_TOKENS);
		const huge = `## Goal\n- ${"x".repeat(SUMMARY_MAX_TOKENS * 6)}\n\n## Pointers\n- none`;
		const hugeCapped = capSummary(huge);
		assert.ok(summaryTokens(hugeCapped) <= SUMMARY_MAX_TOKENS);
		assert.match(hugeCapped, /## Pointers/);
	});
});

describe("compaction summariser", () => {
	const reply = (body: string, stopReason = "stop") => ({
		role: "assistant",
		content: [{ type: "text", text: body }],
		stopReason,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.01 } },
	});
	const model = (id: string, contextWindow = 200_000) => ({ provider: "anthropic", id, contextWindow }) as never;

	function ctx(replies: Array<ReturnType<typeof reply>>, found = true, loggedIn = true) {
		const calls: Array<{ model: { id: string }; messages: unknown[]; systemPrompt?: string }> = [];
		return {
			calls,
			ctx: {
				model: model("claude-opus-5-5"),
				modelRegistry: {
					find: (_p: string, id: string) => (found ? model(id) : undefined),
					hasConfiguredAuth: () => loggedIn,
					complete: async (m: { id: string }, context: { messages: unknown[]; systemPrompt?: string }) => {
						calls.push({ model: m, ...context, messages: [...context.messages] });
						const next = replies.shift();
						if (!next) throw new Error("no reply");
						return next as never;
					},
				},
			},
		};
	}
	const request = () => ({
		role: "thread" as const,
		model: "anthropic/claude-haiku-5-5",
		messages: [
			{ role: "user", content: "fix the flake", timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: "on it" }], timestamp: 2 },
		],
		signal: new AbortController().signal,
	});

	it("summarises with the configured model, nudging once when the template is missed", async () => {
		const { ctx: c, calls } = ctx([reply("just prose"), reply(templateSummary("fixed"))]);
		const result = await summarizeWithModel(c as never, request());
		assert.equal(result.model, "anthropic/claude-haiku-5-5");
		assert.match(result.summary, /## Next Step/);
		assert.equal(calls.length, 2);
		assert.match(JSON.stringify(calls[0]!.messages), /fix the flake/);
		assert.match(JSON.stringify(calls[1]!.messages), /did not follow the template/);
		assert.equal((result.usage as { input: number }).input, 20, "usage of both calls");
	});

	it("shows each message's history ref and keeps only pointers to refs it showed", async () => {
		const summary = templateSummary("ok").replace(
			/## Pointers\n- ok/,
			"## Pointers\n- `helm-9:e2`: the plan\n- `helm-9:zzzz`: invented\n- `helm-8:old1`: from before",
		);
		const { ctx: c, calls } = ctx([reply(summary)]);
		const result = await summarizeWithModel(c as never, {
			...request(),
			entryIds: ["e1", "e2"],
			historyThreadId: "helm-9",
			previousSummary: templateSummary("prev").replace(/## Pointers\n- prev/, "## Pointers\n- `helm-8:old1`: earlier"),
		});
		const prompt = JSON.stringify(calls[0]!.messages);
		assert.match(prompt, /\[ref helm-9:e1\]\\n\[User\]: fix the flake/);
		assert.match(prompt, /\[ref helm-9:e2\]\\n\[Assistant\]: on it/);
		assert.deepEqual(
			pointersOf(result.summary).map((p) => p.ref),
			["helm-9:e2", "helm-8:old1"],
			"invented refs are dropped, the previous summary's are kept",
		);
		const plain = serializeWithRefs({ messages: request().messages });
		assert.equal(plain.refs.size, 0);
		assert.doesNotMatch(plain.transcript, /\[ref /);
	});

	it("asks once to shorten a summary over the cap, then caps it hard", async () => {
		const long = SUMMARY_SECTIONS.map((s) => `## ${s}\n${`- ${"word ".repeat(30)}\n`.repeat(40)}`).join("\n");
		const { ctx: c, calls } = ctx([reply(long), reply(long)]);
		const result = await summarizeWithModel(c as never, request());
		assert.equal(calls.length, 2);
		assert.match(JSON.stringify(calls[1]!.messages), /the limit is 2000/);
		assert.ok(summaryTokens(result.summary) <= SUMMARY_MAX_TOKENS);
		assert.equal(hasTemplate(result.summary), true);
		const short = templateSummary("short");
		const second = ctx([reply(long), reply(short)]);
		assert.equal((await summarizeWithModel(second.ctx as never, request())).summary, cleanPointers(short));
	});

	it("fails on a second miss or a model error, and falls back to the session's model", async () => {
		await assert.rejects(summarizeWithModel(ctx([reply("a"), reply("b")]).ctx as never, request()), /template/);
		await assert.rejects(summarizeWithModel(ctx([reply("", "error")]).ctx as never, request()), /failed|error/);
		const { ctx: c } = ctx([], false);
		assert.equal(resolveSummaryModel(c as never, "anthropic/claude-haiku-5-5")?.id, "claude-opus-5-5");
		// The model exists, but the profile has no login for its provider.
		const { ctx: out } = ctx([], true, false);
		assert.equal(resolveSummaryModel(out as never, "pi-sub-anthropic/claude-haiku-5-5")?.id, "claude-opus-5-5");
		const { ctx: ok } = ctx([]);
		assert.equal(resolveSummaryModel(ok as never, "anthropic/claude-haiku-5-5")?.id, "claude-haiku-5-5");
	});

	it("keeps the newest part of a transcript that is too long", () => {
		const long = `${"old line\n".repeat(1000)}${"new line\n".repeat(10)}`;
		const fitted = fitTranscript(long, 200);
		assert.ok(fitted.length < 300);
		assert.match(fitted, /earlier characters of the conversation omitted/);
		assert.match(fitted, /new line\n$/);
		assert.equal(fitTranscript("short", 200), "short");
	});
});

// ---------------------------------------------------------------- tool-output cap and refs

describe("tool-output cap", () => {
	const result = (text: string, id = "call-1") => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "grep",
		content: [{ type: "text", text }],
		isError: false,
	});

	it("caps a tool result's text at ~10k tokens with head, tail and a marker naming the history ref", () => {
		const big = Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join("\n");
		const messages = [{ role: "user", content: "go" }, result("small"), result(big, "call-2")];
		const { messages: out, capped } = capToolOutputs(messages, (id) =>
			id === "call-2" ? "helm-9:abcd1234" : undefined,
		);
		assert.equal(capped, 1);
		assert.equal(out[0], messages[0], "other messages untouched");
		assert.equal(out[1], messages[1], "small results untouched");
		const text = (out[2] as ReturnType<typeof result>).content[0]!.text;
		assert.ok(text.length <= TOOL_OUTPUT_MAX_CHARS, `${text.length} chars`);
		assert.ok(text.startsWith("line 0\nline 1\n"), "keeps the head");
		assert.ok(text.endsWith("line 19999"), "keeps the tail");
		assert.match(text, /characters cut: tool output is capped at ~10000 tokens/);
		assert.match(text, /history_read with ref "helm-9:abcd1234" and maxChars 50000/);
		assert.match(text, /rerun the command \/ read the file with offset and limit/);
		assert.equal((messages[2] as ReturnType<typeof result>).content[0]!.text, big, "input not mutated");
		assert.deepEqual(capToolOutputs(out, () => "x:y").messages, out, "a capped result stays put (stable prompt)");
	});

	it("caps bash and context-mode results tighter, by tool name", () => {
		const mid = "m".repeat(20_000);
		const bash = { ...result(mid, "b"), toolName: "bash" };
		const other = { ...result(mid, "o"), toolName: "my_tool" };
		const { messages: out, capped } = capToolOutputs([bash, other], () => undefined);
		assert.equal(capped, 1);
		const text = (out[0] as typeof bash).content[0]!.text;
		assert.ok(text.length <= toolOutputMaxChars("bash") && toolOutputMaxChars("bash") === 8_000, `${text.length}`);
		assert.match(text, /capped at ~2000 tokens/);
		assert.equal(out[1], other, "other tools keep the general cap");
		assert.deepEqual(capToolOutputs(out, () => undefined).messages, out, "stable");
	});

	it("without a ref points to rerunning; keeps images; caps string content", () => {
		const big = "y".repeat(60_000);
		assert.match(capText(big, 1000, undefined), /Full output: rerun the command or read the file/);
		const withImage = {
			role: "toolResult",
			toolCallId: "c",
			content: [
				{ type: "image", data: "…" },
				{ type: "text", text: big },
				{ type: "text", text: "tail part" },
			],
		};
		const out = capToolOutputs([withImage], () => undefined).messages[0] as typeof withImage;
		assert.equal(out.content.length, 2);
		assert.equal(out.content[0]!.type, "image");
		assert.match(out.content[1]!.text ?? "", /tail part$/);
		const str = capToolOutputs([{ role: "toolResult", content: big }], () => undefined).messages[0] as {
			content: string;
		};
		assert.ok(str.content.length <= TOOL_OUTPUT_MAX_CHARS);
	});

	it("the planner counts a tool result as capped", () => {
		const small = estimateMessageTokens(result("z".repeat(TOOL_OUTPUT_MAX_CHARS)));
		const huge = estimateMessageTokens(result("z".repeat(TOOL_OUTPUT_MAX_CHARS * 5)));
		assert.equal(huge, small);
	});

	it("a summary plan carries the entry id of every summarised message", () => {
		const s = new FakeSession();
		grow(s, 60_000);
		const plan = planSummary(s.entries, 10_000)!;
		assert.equal(plan.entryIds.length, plan.messages.length);
		const ids = new Set(s.entries.map((e) => e.sourceEntry.id));
		assert.ok(plan.entryIds.every((id) => ids.has(id)));
		assert.ok(!plan.entryIds.includes(plan.cutEntryId));
	});
});

describe("tool-output cap in Pi's context event", () => {
	function wire(threadId: string | undefined, role: "thread" | "dispatch" = "thread") {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const pi = {
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			appendEntry() {},
		};
		const helm = {
			client: async () => {
				throw new Error("offline");
			},
			onShutdown() {},
			env: threadId ? { threadId } : {},
		};
		// SAFETY: registerCompaction only calls `on` and `appendEntry` on pi, and the members of helm given here.
		const controller = registerCompaction(pi as never, helm as never, {
			role,
			settings: async () => SETTINGS,
			log: () => {},
		});
		controller.dispose();
		return handlers.get("context")!;
	}
	const branch = [
		{ type: "message", id: "u1", message: { role: "user" } },
		{ type: "message", id: "r2", message: { role: "toolResult", toolCallId: "call-9" } },
	];
	const ctx = { sessionManager: { getBranch: () => branch, buildSessionProjection: () => ({ entries: [] }) } };
	const big = { role: "toolResult", toolCallId: "call-9", content: [{ type: "text", text: "q".repeat(100_000) }] };

	it("caps over-long results with the result entry's history ref, and leaves small contexts alone", async () => {
		const context = wire("helm-109");
		const out = (await context({ type: "context", messages: [big] }, ctx)) as { messages: Array<typeof big> };
		assert.match(out.messages[0]!.content[0]!.text, /history_read with ref "helm-109:r2"/);
		assert.equal(await context({ type: "context", messages: [{ role: "user", content: "hi" }] }, ctx), undefined);
	});

	it("Dispatch (no history tools) gets the rerun marker", async () => {
		const out = (await wire("dispatch", "dispatch")({ type: "context", messages: [big] }, ctx)) as {
			messages: Array<typeof big>;
		};
		assert.match(out.messages[0]!.content[0]!.text, /Full output: rerun the command/);
	});
});
