/** Activity summaries: throttle, change detection, idle threads, the off switch, config. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ActivityStore, ActivityTracker } from "../../src/daemon/supervisor/activity.ts";
import { ActivitySummarizer, activityPrompt, cleanSummary } from "../../src/daemon/supervisor/activity-summary.ts";
import type { ModelCall } from "../../src/daemon/work/summarize.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import { resolveConfig } from "../../src/protocol/config.ts";
import type { Agent, Thread } from "../../src/protocol/index.ts";

function thread(id: string, state: Thread["state"] = "running"): Thread {
	return {
		id,
		agentId: "board",
		role: "thread",
		name: `Task ${id}`,
		cwd: "/repo",
		model: { provider: "p", id: "m" },
		thinking: "off",
		sessionFile: `/s/${id}.jsonl`,
		state,
		usage: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

const pi = (event: Record<string, unknown>): PiChildEvent => ({ type: "pi_event", event: event as never });

function setup(model = "pi-sub-anthropic/claude-haiku-4-5") {
	let now = Date.parse("2026-01-01T10:00:00.000Z");
	const threads = [thread("board-1"), thread("board-2")];
	const store: ActivityStore = {
		getThread: (id) => threads.find((t) => t.id === id),
		listThreads: () => threads,
		getAgent: (id) => ({ id, name: "Board" }) as Agent,
	};
	const tracker = new ActivityTracker(store, { now: () => now });
	const calls: ModelCall[] = [];
	let cfgModel = model;
	const summarizer = new ActivitySummarizer({
		tracker,
		model: () => cfgModel,
		run: async (call) => {
			calls.push(call);
			return { text: '"Testing the video overlay."\nextra', costUsd: 0.001 };
		},
		intervalMs: 50_000,
		now: () => now,
	});
	let n = 0;
	const step = (id: string, command: string) => {
		n++;
		tracker.onChildEvent(
			id,
			pi({ type: "tool_execution_start", toolCallId: `c${n}`, toolName: "bash", args: { command } }),
		);
	};
	return {
		tracker,
		summarizer,
		calls,
		threads,
		step,
		advance: (ms: number) => {
			now += ms;
		},
		setModel: (m: string) => {
			cfgModel = m;
		},
	};
}

describe("activity summaries", () => {
	it("calls once per change, at most once per interval, never for idle threads", async () => {
		const s = setup();
		s.tracker.onChildEvent("board-1", { type: "run_start" });
		await s.summarizer.tick();
		assert.equal(s.calls.length, 0, "nothing happened yet");

		s.step("board-1", "npm test");
		await s.summarizer.tick();
		assert.equal(s.calls.length, 1);
		assert.match(s.calls[0]!.prompt, /Task board-1/);
		assert.match(s.calls[0]!.prompt, /running npm test/);
		assert.equal(s.tracker.get("board-1")?.summary?.text, "Testing the video overlay");

		s.advance(60_000);
		await s.summarizer.tick();
		assert.equal(s.calls.length, 1, "no change since: no call");

		s.step("board-1", "git status");
		await s.summarizer.tick();
		assert.equal(s.calls.length, 2, "changed and the interval passed");

		s.step("board-1", "ls");
		s.advance(10_000);
		await s.summarizer.tick();
		assert.equal(s.calls.length, 2, "changed, but within the interval");
		s.advance(45_000);
		await s.summarizer.tick();
		assert.equal(s.calls.length, 3);

		// The run ends: no more calls, and the summary is gone from the picture.
		s.tracker.onChildEvent("board-1", { type: "settled", run: { stopReason: "stop" } } as never);
		s.threads[0]!.state = "idle";
		s.step("board-2", "x");
		s.threads[1]!.state = "idle";
		s.advance(120_000);
		await s.summarizer.tick();
		assert.equal(s.calls.length, 3);
	});

	it("runs one call at a time by default", async () => {
		const s = setup();
		for (const id of ["board-1", "board-2"]) {
			s.tracker.onChildEvent(id, { type: "run_start" });
			s.step(id, "make");
		}
		await s.summarizer.tick();
		assert.equal(s.calls.length, 1);
		await s.summarizer.tick();
		assert.equal(s.calls.length, 2, "the other one next tick");
	});

	it("makes no call when models.activity is off", async () => {
		const s = setup("");
		s.tracker.onChildEvent("board-1", { type: "run_start" });
		s.step("board-1", "npm test");
		await s.summarizer.tick();
		assert.equal(s.calls.length, 0);
		s.setModel("p/m");
		await s.summarizer.tick();
		assert.equal(s.calls.length, 1);
	});

	it("reads models.activity from config (null: off)", () => {
		assert.equal(resolveConfig({}).config.models.activity, "pi-sub-anthropic/claude-haiku-4-5");
		assert.equal(resolveConfig({ models: { activity: null } }).config.models.activity, "");
		assert.equal(resolveConfig({ models: { activity: "a/b" } }).config.models.activity, "a/b");
	});

	it("cleans answers and bounds the prompt", () => {
		assert.equal(cleanSummary("**Writing store tests.**"), "Writing store tests");
		const p = activityPrompt({ title: "t", steps: [], lastText: "x".repeat(20_000) });
		assert.ok(p.length <= 8000);
	});
});
