/**
 * Live activity: plain-language tool summaries, the tracker's picture, throttling, and the
 * `activity.*` methods end to end on a FakePiWorld.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	type ActivityStore,
	ActivityTracker,
	type CancelTimer,
	describeCommand,
	describeTool,
	shortPath,
	Throttle,
} from "../../src/daemon/supervisor/activity.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import type { ActivityNotificationParams, Agent, Thread } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

describe("activity: plain-language tool summaries", () => {
	it("says what a shell command does", () => {
		assert.equal(describeTool("bash", { command: "mise run check" }), "running mise run check");
		assert.equal(describeCommand("cd /repo && npm test -- --watch=false"), "running npm test -- --watch=false");
		assert.equal(describeCommand("cd '/a b' ; cd x && git commit -m 'x'"), "committing");
		assert.equal(describeCommand("git merge --no-ff helm/board/fix-login"), "merging helm/board/fix-login");
		assert.equal(describeCommand("git -C /repo rebase main"), "rebasing onto main");
		assert.equal(describeCommand("sleep 30"), "waiting 30s");
		assert.equal(describeCommand("# comment\nls -la\npwd"), "running ls -la");
		const long = describeCommand(`echo ${"x".repeat(200)}`);
		assert.ok(long.length <= 80 && long.endsWith("…"), long);
	});

	it("names files relative to the thread's directory", () => {
		assert.equal(describeTool("edit", { path: "/repo/src/x.ts" }, "/repo"), "editing src/x.ts");
		assert.equal(describeTool("read", { path: "/elsewhere/a.md" }, "/repo", "/elsewhere"), "reading ~/a.md");
		assert.equal(describeTool("write", { path: "notes.md" }, "/repo"), "writing notes.md");
		assert.equal(shortPath("/repo", "/repo"), ".");
		assert.equal(describeTool("grep", { pattern: "TODO" }), "searching for TODO");
	});

	it("says what Helm's own tools do", () => {
		assert.equal(describeTool("thread_start", { name: "Fix login" }), 'starting thread "Fix login"');
		assert.equal(describeTool("thread_send", { threadId: "board-3" }), "messaging board-3");
		assert.equal(describeTool("thread_read", { threadId: "board-3" }), "checking on board-3");
		assert.equal(describeTool("digest_set", {}), "updating its digest");
		assert.equal(describeTool("ask_agent", { question: "?" }), "asking its agent");
		assert.equal(describeTool("report", { title: "Findings" }), "writing a report: Findings");
	});

	it("falls back to the tool's name", () => {
		assert.equal(describeTool("mcp__linear__create_issue", {}), "using linear: create issue");
		assert.equal(describeTool("lens_diagnostics", null), "using lens diagnostics");
		assert.equal(describeTool("bash", {}), "running a command");
	});
});

function thread(id: string, patch: Partial<Thread> = {}): Thread {
	return {
		id,
		agentId: "board",
		role: id.endsWith("-agent") ? "agent" : "thread",
		name: id,
		cwd: "/repo",
		model: { provider: "p", id: "m" },
		thinking: "off",
		sessionFile: `/s/${id}.jsonl`,
		state: "running",
		usage: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...patch,
	};
}

function fakeStore(threads: Thread[]): ActivityStore & { threads: Thread[] } {
	return {
		threads,
		getThread: (id) => threads.find((t) => t.id === id),
		listThreads: (f = {}) => threads.filter((t) => !f.agentId || t.agentId === f.agentId),
		getAgent: (id) => ({ id, name: "Board" }) as Agent,
	};
}

const pi = (event: Record<string, unknown>): PiChildEvent => ({ type: "pi_event", event: event as never });

describe("activity: the tracker", () => {
	it("follows a run: thinking, tool calls, writing, cost, finished", () => {
		let now = Date.parse("2026-01-01T10:00:00.000Z");
		const store = fakeStore([thread("board-agent"), thread("board-3", { name: "Fix login" })]);
		const tracker = new ActivityTracker(store, { now: () => now });
		let changes = 0;
		tracker.onChange(() => changes++);

		tracker.onChildEvent("board-3", { type: "run_start" });
		let [, workThread] = tracker.snapshot();
		assert.equal(workThread?.doing, "thinking");
		assert.equal(workThread?.runStartedAt, "2026-01-01T10:00:00.000Z");

		now += 1000;
		tracker.onChildEvent(
			"board-3",
			pi({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "mise run check" } }),
		);
		workThread = tracker.snapshot()[1];
		assert.equal(workThread?.doing, "running mise run check");
		assert.equal(workThread?.toolCalls, 1);
		assert.equal(workThread?.doingSince, "2026-01-01T10:00:01.000Z");

		now += 4000;
		tracker.onChildEvent("board-3", pi({ type: "tool_execution_end", toolCallId: "c1", isError: true }));
		workThread = tracker.snapshot()[1];
		assert.equal(workThread?.doing, "thinking");
		assert.deepEqual(workThread?.recent, [
			{
				at: "2026-01-01T10:00:01.000Z",
				text: "running mise run check",
				tool: "bash",
				toolCallId: "c1",
				durationMs: 4000,
				error: true,
			},
		]);

		const before = changes;
		tracker.onChildEvent("board-3", pi({ type: "message_update", assistantMessageEvent: { type: "text_delta" } }));
		tracker.onChildEvent("board-3", pi({ type: "message_update", assistantMessageEvent: { type: "text_delta" } }));
		assert.equal(changes, before + 1, "streaming deltas change the picture once");
		assert.equal(tracker.snapshot()[1]?.doing, "writing");

		tracker.onChildEvent(
			"board-3",
			pi({ type: "message_end", message: { role: "assistant", usage: { cost: { total: 0.125 } } } }),
		);
		assert.equal(tracker.snapshot()[1]?.costUsd, 0.125);

		tracker.onChildEvent("board-3", {
			type: "settled",
			run: {
				text: "done",
				aborted: false,
				usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
				assistantMessages: 1,
			},
		});
		const last = tracker.get("board-3");
		assert.equal(last?.doing, "finished");
		assert.ok(last?.runEndedAt);
	});

	it("lists running and queued threads, agents first; parallel tools show the newest", () => {
		const store = fakeStore([
			thread("board-3"),
			thread("board-agent"),
			thread("board-4", { state: "idle", queuedSince: "2026-01-01T09:00:00.000Z" }),
			thread("board-5", { state: "idle" }),
		]);
		const tracker = new ActivityTracker(store);
		tracker.onChildEvent("board-3", { type: "run_start" });
		tracker.onChildEvent("board-3", pi({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: {} }));
		tracker.onChildEvent("board-3", pi({ type: "tool_execution_start", toolCallId: "b", toolName: "ls", args: {} }));
		const snap = tracker.snapshot();
		assert.deepEqual(
			snap.map((t) => [t.threadId, t.doing]),
			[
				["board-agent", "starting"],
				["board-4", "waiting for a free slot"],
				["board-3", "listing files"],
			],
		);
		assert.equal(snap[0]?.name, "Board", "an agent's thread carries the agent's name");
		tracker.onChildEvent("board-3", pi({ type: "tool_execution_end", toolCallId: "b" }));
		assert.equal(tracker.get("board-3")?.doing, "reading a file");
	});

	it("shows retries and compaction, and a stopped thread is not running any more", () => {
		const store = fakeStore([thread("board-3")]);
		const tracker = new ActivityTracker(store);
		tracker.onChildEvent("board-3", pi({ type: "auto_retry_start", attempt: 2, maxAttempts: 3 }));
		assert.equal(tracker.get("board-3")?.doing, "retrying after a provider error (2 of 3)");
		tracker.onChildEvent("board-3", pi({ type: "auto_retry_end" }));
		tracker.onChildEvent("board-3", pi({ type: "compaction_start" }));
		assert.equal(tracker.get("board-3")?.doing, "compacting its context");
		store.threads[0]!.state = "stopped";
		tracker.onThreadState("board-3", "stopped");
		assert.equal(tracker.snapshot().length, 0);
		assert.equal(tracker.get("board-3")?.doing, "stopped");
	});
});

describe("activity: Helm's background compaction", () => {
	const status = (text?: string): PiChildEvent => ({
		type: "ui",
		request: {
			type: "extension_ui_request",
			id: "u",
			method: "setStatus",
			statusKey: "helm-compaction",
			statusText: text,
		} as never,
	});

	it("shows the background summary as a step with its duration, without changing what the thread does", () => {
		let now = 1000;
		const tracker = new ActivityTracker(fakeStore([thread("board-3")]), { now: () => now });
		tracker.onChildEvent("board-3", { type: "run_start" });
		tracker.onChildEvent(
			"board-3",
			pi({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "ls" } }),
		);
		tracker.onChildEvent("board-3", status("summarising context in the background"));
		const during = tracker.get("board-3");
		assert.equal(during?.doing, "running ls");
		assert.equal(during?.recent.at(-1)?.text, "summarising context in the background");
		now += 4000;
		tracker.onChildEvent("board-3", status(undefined));
		assert.equal(tracker.get("board-3")?.recent.at(-1)?.durationMs, 4000);
		// Other extensions' statuses are not steps.
		const before = tracker.get("board-3")?.recent.length;
		tracker.onChildEvent("board-3", {
			type: "ui",
			request: {
				type: "extension_ui_request",
				id: "v",
				method: "setStatus",
				statusKey: "other",
				statusText: "x",
			} as never,
		});
		assert.equal(tracker.get("board-3")?.recent.length, before);
	});

	it("shows a compaction at a turn boundary and one while idle, without starting a run", () => {
		const store = fakeStore([thread("board-3")]);
		const tracker = new ActivityTracker(store);
		tracker.onChildEvent("board-3", { type: "run_start" });
		tracker.onChildEvent("board-3", pi({ type: "entry_appended", entry: { type: "compaction", id: "c1" } }));
		assert.equal(tracker.get("board-3")?.recent.at(-1)?.text, "compacting its context");
		tracker.onChildEvent("board-3", pi({ type: "entry_appended", entry: { type: "custom", id: "x" } }));
		assert.equal(tracker.get("board-3")?.recent.length, 1);
		tracker.onChildEvent("board-3", {
			type: "settled",
			run: { text: "ok", aborted: false, usage: {} as never, assistantMessages: 1 },
		});
		store.threads[0]!.state = "idle";
		// Idle: Helm applies a summary that got ready after the run (ctx.compact()).
		tracker.onChildEvent("board-3", pi({ type: "compaction_start", reason: "manual" }));
		tracker.onChildEvent("board-3", pi({ type: "compaction_end", reason: "manual", result: {} }));
		const last = tracker.get("board-3");
		assert.equal(last?.doing, "finished", "the finished run stays finished");
		assert.equal(last?.recent.filter((s) => s.text === "compacting its context").length, 2);
		assert.equal(typeof last?.recent.at(-1)?.durationMs, "number");
		assert.equal(tracker.snapshot().length, 0, "not shown as running");
	});
});

describe("activity: throttle", () => {
	it("runs the first call at once and coalesces the rest into one per window", () => {
		let now = 0;
		const pending: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
		const timers = {
			now: () => now,
			setTimeout: (fn: () => void, ms: number): CancelTimer => {
				const t = { at: now + ms, fn, cancelled: false };
				pending.push(t);
				return () => {
					t.cancelled = true;
				};
			},
		};
		const advance = (ms: number) => {
			now += ms;
			for (const t of pending.splice(0)) {
				if (t.cancelled) continue;
				if (t.at <= now) t.fn();
				else pending.push(t);
			}
		};
		let calls = 0;
		const throttle = new Throttle(() => calls++, 1000, timers);
		throttle.trigger();
		assert.equal(calls, 1);
		throttle.trigger();
		throttle.trigger();
		advance(500);
		assert.equal(calls, 1);
		advance(500);
		assert.equal(calls, 2, "one trailing call for the burst");
		advance(5000);
		throttle.trigger();
		assert.equal(calls, 3, "a call after a quiet window runs at once");
		throttle.trigger();
		throttle.dispose();
		advance(2000);
		assert.equal(calls, 3, "nothing after dispose");
	});
});

describe("activity: helmd methods", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-activity-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("pushes the running threads' activity to subscribers and answers activity.get", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" && text.includes("work") ? { text: "done", delayMs: 60_000 } : "ok",
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread: workThread } = await h.client.request("thread.start", {
			agentId: "board",
			name: "Fix",
			task: "plan",
		});
		await waitFor(() => h?.supervisor.thread(workThread.id).state === "idle");

		const pushed: ActivityNotificationParams[] = [];
		h.client.onNotification("activity", (p) => pushed.push(p as ActivityNotificationParams));
		const sub = await h.client.request("activity.subscribe", {});
		assert.ok(!sub.threads.some((t) => t.threadId === workThread.id));

		await h.client.request("thread.send", { threadId: workThread.id, text: "work" });
		await waitFor(() => h?.supervisor.thread(workThread.id).state === "running");
		const child = world.children.find((c) => c.options.sessionFile === workThread.sessionFile && c.status === "ready");
		assert.ok(child);
		child.inject(
			pi({
				type: "tool_execution_start",
				toolCallId: "t1",
				toolName: "edit",
				args: { path: `${workThread.cwd}/a.ts` },
			}),
		);
		const seen = await waitFor(
			() => pushed.find((p) => p.threads.some((t) => t.threadId === workThread.id && t.doing === "editing a.ts")),
			4000,
		);
		assert.equal(seen.subscriptionId, sub.subscriptionId);

		const got = await h.client.request("activity.get", { threadId: workThread.id });
		assert.equal(got.threads[0]?.doing, "editing a.ts");
		assert.equal(got.threads[0]?.recent[0]?.tool, "edit");
		const all = await h.client.request("activity.get", {});
		assert.ok(all.threads.some((t) => t.threadId === workThread.id));

		assert.deepEqual(await h.client.request("activity.unsubscribe", { subscriptionId: sub.subscriptionId }), {
			unsubscribed: true,
		});
		await h.client.request("thread.stop", { threadId: workThread.id });
	});
});
