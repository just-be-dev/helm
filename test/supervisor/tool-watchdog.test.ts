import assert from "node:assert/strict";
import { test } from "node:test";
import { callSummary, formatMinutes, longCallNote, ToolWatchdog } from "../../src/daemon/supervisor/tool-watchdog.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, roleOf } from "./harness.ts";

const MIN = 60_000;

function pi(event: Record<string, unknown>): PiChildEvent {
	// SAFETY: the watchdog reads only `type`, `toolCallId`, `toolName` and `args` of Pi events.
	return { type: "pi_event", event } as unknown as PiChildEvent;
}

test("the watchdog reports a long call once, after the threshold", () => {
	let now = 0;
	const w = new ToolWatchdog({ now: () => now });
	w.onChildEvent(
		"helm-1",
		pi({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "x" } }),
	);
	now = 5 * MIN;
	w.onChildEvent("helm-1", pi({ type: "tool_execution_start", toolCallId: "b", toolName: "read", args: {} }));

	now = 20 * MIN - 1;
	assert.deepEqual(w.check(20 * MIN), []);
	now = 20 * MIN;
	assert.deepEqual(
		w.check(20 * MIN).map((c) => c.toolCallId),
		["a"],
	);
	now = 40 * MIN;
	assert.deepEqual(
		w.check(20 * MIN).map((c) => c.toolCallId),
		["b"],
		"a is not reported again",
	);
	assert.deepEqual(w.check(20 * MIN), []);
});

test("ended calls, ended runs and archived threads are not reported; 0 turns it off", () => {
	let now = 0;
	const w = new ToolWatchdog({ now: () => now });
	const start = (thread: string, id: string) =>
		w.onChildEvent(thread, pi({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: {} }));
	start("t1", "a");
	start("t1", "b");
	start("t2", "c");
	start("t3", "d");
	w.onChildEvent("t1", pi({ type: "tool_execution_end", toolCallId: "a" }));
	// SAFETY: the watchdog reads only `type` of these.
	w.onChildEvent("t1", { type: "exit" } as unknown as PiChildEvent);
	w.onChildEvent("t2", { type: "settled" } as unknown as PiChildEvent);
	w.forget("t3");
	now = 60 * MIN;
	assert.deepEqual(w.check(20 * MIN), []);

	start("t4", "e");
	now = 200 * MIN;
	assert.deepEqual(w.check(0), []);
	assert.equal(w.check(20 * MIN).length, 1);
});

test("the note names the command, the time, the timeout and the CPU", () => {
	const call = {
		threadId: "helm-1",
		toolCallId: "a",
		toolName: "bash",
		args: { command: "mise run typecheck &&\n  mise run test" },
		startedMs: 0,
		alerted: true,
	};
	const note = longCallNote(call, 72 * MIN, { percent: 99.4, processes: 3 });
	assert.match(note, /running for 1h 12m \(no timeout\)/);
	assert.match(note, /`mise run typecheck && mise run test`/);
	assert.match(note, /\(3\) use 99% CPU/);
	assert.match(
		longCallNote({ ...call, args: { command: "x", timeout: 3600 } }, 21 * MIN),
		/21m \(its timeout: 3600s\)/,
	);
	assert.equal(formatMinutes(65 * MIN), "1h 05m");
	assert.equal(callSummary("bash", { command: "a".repeat(300) }).length, 200);
	assert.equal(callSummary("read", { path: "x" }), 'read {"path":"x"}');
});

test("helmd reports a crew thread's long call to its captain, once, without stopping it", async (t) => {
	const { home, cleanup } = tempHome("helm-watchdog-");
	const world = new FakePiWorld({
		respond: ({ text, child }) =>
			roleOf(child) === "thread" && text.includes("work") ? { text: "done", delayMs: 60_000 } : "ok",
	});
	const h = await boot(home, {
		world,
		config: { limits: { toolCallAlertMinutes: 0.001 } },
		plugin: { toolWatchdogTickMs: 20 },
	});
	t.after(async () => {
		await h.close();
		cleanup();
	});
	await h.client.request("agent.create", { name: "Board", purpose: "p" });
	await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
	const { thread: workThread } = await h.client.request("thread.start", {
		agentId: "board",
		name: "Fix",
		task: "plan",
	});
	await waitFor(() => h.supervisor.thread(workThread.id).state === "idle");
	const agentChild = world.children.find((c) => roleOf(c) === "agent" && c.status === "ready");
	assert.ok(agentChild);
	const before = agentChild.received.length;

	await h.client.request("thread.send", { threadId: workThread.id, text: "work" });
	await waitFor(() => h.supervisor.thread(workThread.id).state === "running");
	const child = world.children.find((c) => c.options.sessionFile === workThread.sessionFile && c.status === "ready");
	assert.ok(child);
	child.inject(
		pi({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "bunx vitest" } }),
	);
	const got = await waitFor(
		() => agentChild.received.slice(before).find((m) => m.text.includes("has been running")),
		4000,
	);
	assert.match(got.text, /Fix.*is still running/);
	assert.match(got.text, /`bunx vitest`/);
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(
		agentChild.received.slice(before).filter((m) => m.text.includes("has been running")).length,
		1,
		"reported once",
	);
	assert.equal(h.supervisor.thread(workThread.id).state, "running", "not stopped");
	await h.client.request("thread.stop", { threadId: workThread.id });
});
