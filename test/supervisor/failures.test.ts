/**
 * The supervisor under failure: crashes, hangs, races for slots, messages during start-up,
 * turns, and shutdown, report loops, and helmd restarts with work queued.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { type FakePiChild, FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChildOptions } from "../../src/pi-child/types.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { advanceUntil, deferred, sleep, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const FAST = {
	commandTimeoutMs: 200,
	stopTimeoutMs: 100,
	killWaitMs: 200,
};

function sessionOf(home: string, agentId: string, threadId: string): string {
	return join(home, "agents", agentId, "sessions", `${threadId}.jsonl`);
}

/** No thread is `running` without a live process behind it. */
function assertNoOrphanRunning(h: Harness): void {
	for (const t of h.ctx.store.listThreads({ includeArchived: true })) {
		if (t.state === "running") assert.ok(h.supervisor.hasProcess(t.id), `${t.id} is running without a process`);
	}
}

describe("supervisor: failures and races", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-sf-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function agentWithThreads(world: FakePiWorld, config = {}, plugin = {}, clock?: ManualClock): Promise<Harness> {
		h = await boot(home, { world, config, plugin: { ...FAST, ...plugin }, ...(clock ? { clock } : {}) });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		return h;
	}

	it("a child that crashes mid-turn: error state, no orphan, agent told, queued message kept", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => (roleOf(child) === "thread" ? { text, delayMs: 5000 } : `c: ${text.slice(0, 30)}`),
		});
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "long work" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		const queued = await h.client.request("thread.send", { threadId: "board-1", text: "also this" });
		assert.equal(queued.delivery, "queued");
		const child = world.children.find((c) => c.options.env?.HELM_THREAD_ID === "board-1") as FakePiChild;
		child.crash(137);
		const state = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error");
		assert.match(state.error ?? "", /exited unexpectedly \(code 137/);
		assertNoOrphanRunning(h);
		const report = await h.event("agent.message", (e) => e.source === "report" && e.text.includes("board-1"));
		assert.match(report.text, /failed/);
		assert.match(report.text, /1 message\(s\) queued for it are kept/);
		assert.equal(h.supervisor.pendingFor("board-1").deferred.length, 1);
		assert.equal(h.supervisor.stats().processes > 0, true); // the agent may still be alive
		assert.equal(h.supervisor.hasProcess("board-1"), false);

		// The next message restarts it and carries the kept one along.
		world.respond = ({ text }) => `got: ${text}`;
		const again = await h.client.request("thread.send", { threadId: "board-1", text: "resume" });
		assert.equal(again.delivery, "started");
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		const history = world.history(sessionOf(home, "board", "board-1"));
		assert.ok(history.some((m) => m.role === "user" && m.text.includes("also this") && m.text.includes("resume")));
		assert.equal(h.supervisor.pendingFor("board-1").deferred.length, 0);
	});

	it("a child that never settles is aborted at the turn timeout, and killed when abort hangs", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) !== "thread") return "c";
				if (text === "hang hard") return new Promise(() => {}); // abort cannot interrupt this
				return { text: "never", delayMs: 60_000 };
			},
		});
		// helmd's clock is manual: the turn timeout fires when the test says so, however busy the machine.
		const clock = new ManualClock();
		const h = await agentWithThreads(world, {}, { turnTimeoutMs: 1000 }, clock);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "slow" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		const erroring = h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error", 5000);
		// The turn timeout, then the abort and its settling (also on helmd's clock).
		await advanceUntil(clock, () => h.supervisor.thread("board-1").state === "error", 100);
		const err = await erroring;
		assert.match(err.error ?? "", /longer than/);
		assertNoOrphanRunning(h);
		const reply = h.eventsOf("thread.reply").find((e) => e.threadId === "board-1");
		assert.equal(reply?.aborted, true);

		await h.client.request("thread.send", { threadId: "board-1", text: "hang hard" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		// The turn timeout, then the abort's command timeout, then the kill wait.
		await advanceUntil(clock, () => h.supervisor.thread("board-1").state === "error", 100);
		assert.equal(h.supervisor.hasProcess("board-1"), false);
		assertNoOrphanRunning(h);
		assert.ok(h.logs.some((l) => l.includes("abort failed")));
	});

	it("a stalled child that stops answering is killed", async () => {
		const world = new FakePiWorld({
			respond: ({ child }) => (roleOf(child) === "thread" ? { text: "x", delayMs: 60_000 } : "c"),
		});
		const h = await agentWithThreads(world, {}, { stallCheckMs: 100 });
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "t" });
		const child = world.children.find((c) => c.options.env?.HELM_THREAD_ID === "board-1") as FakePiChild;
		child.getSessionInfo = () => new Promise(() => {}); // wedged: answers nothing
		const err = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error", 5000);
		assert.match(err.error ?? "", /stopped answering/);
		assertNoOrphanRunning(h);
	});

	it("start failures keep the message and set error; helmd keeps serving", async () => {
		const world = new FakePiWorld({
			failStart: (o: PiChildOptions) => (o.env?.HELM_THREAD_ID === "board-1" ? "spawn pi ENOENT" : undefined),
		});
		const h = await agentWithThreads(world);
		await assert.rejects(
			h.client.request("thread.start", { agentId: "board", name: "A", task: "the task" }),
			(e: HelmError) => e.code === ErrorCode.PiError,
		);
		const t = h.supervisor.thread("board-1");
		assert.equal(t.state, "error");
		assert.match(t.error ?? "", /ENOENT/);
		assert.equal(h.supervisor.pendingFor("board-1").deferred[0]?.text, "the task");
		assert.equal(h.supervisor.hasProcess("board-1"), false);
		assertNoOrphanRunning(h);
		// The agent hears about it.
		await h.event("agent.message", (e) => e.source === "report" && e.text.includes("ENOENT"));
		world.failStart = undefined;
		await h.client.request("thread.send", { threadId: "board-1", text: "go" });
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		const users = world.history(sessionOf(home, "board", "board-1")).filter((m) => m.role === "user");
		assert.match(users[0]?.text ?? "", /the task[\s\S]*go/);
	});

	it("messages that arrive while the child starts join its first run", async () => {
		let openGate!: () => void;
		const gate = new Promise<void>((r) => (openGate = r));
		// The first run's reply is held too, so "second" joins it however late it arrives.
		const firstReply = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "first") await firstReply.promise;
				return `ok: ${text}`;
			},
		});
		const h0 = await agentWithThreads(world);
		// Know when helmd has the message, instead of sleeping and hoping it arrived.
		const delivering = deferred();
		const deliver = h0.supervisor.deliver.bind(h0.supervisor);
		h0.supervisor.deliver = (threadId, input) => {
			if (input.text === "second") delivering.resolve();
			return deliver(threadId, input);
		};
		// Slow down the start of children made from now on (world.factory calls world.spawn).
		const original = world.spawn.bind(world);
		world.spawn = (options) => {
			const child = original(options);
			const start = child.start.bind(child);
			child.start = async () => {
				await gate;
				return start();
			};
			return child;
		};
		const startP = h0.client.request("thread.start", { agentId: "board", name: "A", task: "first" });
		await waitFor(() => h0.ctx.store.getThread("board-1"));
		const sendP = h0.client.request("thread.send", { threadId: "board-1", text: "second" });
		await delivering.promise;
		openGate();
		const [started, sent] = await Promise.all([startP, sendP]);
		firstReply.resolve();
		assert.equal(started.delivery, "started");
		assert.equal(sent.delivery, "queued");
		// Wait for the run's end on the event stream, not in helmd's store: events reach the test's
		// client over the socket in seq order, so once this one is in, every reply before it is too.
		await h0.event("thread.state", (e) => e.threadId === "board-1" && e.prev === "running" && e.state === "idle");
		assert.equal(h0.eventsOf("thread.reply").filter((e) => e.threadId === "board-1").length, 1);
		assert.deepEqual(
			world.history(sessionOf(home, "board", "board-1")).map((m) => m.text),
			["first", "ok: first", "second", "ok: second"],
		);
	});

	it("queue, steer, and interrupt on a running thread", async () => {
		// "one" runs until the interrupt aborts it; "NOW" answers at once.
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" ? { text: `r:${text}`, delayMs: text === "NOW" ? 0 : 60_000 } : "c",
		});
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "one" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		assert.equal((await h.client.request("thread.send", { threadId: "board-1", text: "two" })).delivery, "queued");
		assert.equal(
			(await h.client.request("thread.send", { threadId: "board-1", text: "three", mode: "steer" })).delivery,
			"steered",
		);
		const child = world.children.find((c) => c.options.env?.HELM_THREAD_ID === "board-1") as FakePiChild;
		assert.deepEqual(
			child.received.map((r) => r.via),
			["prompt", "followUp", "steer"],
		);
		const interrupted = await h.client.request("thread.send", { threadId: "board-1", text: "NOW", mode: "interrupt" });
		assert.equal(interrupted.delivery, "interrupted");
		await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "idle");
		const replies = h.eventsOf("thread.reply").filter((e) => e.threadId === "board-1");
		assert.equal(replies.length, 2);
		assert.equal(replies[0]?.aborted, true);
		assert.equal(replies[1]?.aborted, false);
		// The fake drops queued messages on abort (it has no clear_queue), so the interrupt's
		// message is what the new run answers.
		assert.equal(replies[1]?.text, "r:NOW");
		// Only one report: the aborted run does not report.
		const reports = h.eventsOf("agent.message").filter((e) => e.source === "report" && e.text.includes("board-1"));
		await waitFor(() => h.eventsOf("agent.message").some((e) => e.source === "report"));
		assert.ok(reports.length <= 1);
		assertNoOrphanRunning(h);
	});

	it("two sends racing for the last slot: one starts, one waits, then it runs", async () => {
		// Thread runs are held until both starts have answered, so the first cannot free the slot early.
		const hold = deferred();
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) !== "thread") return "c";
				await hold.promise;
				return `r:${text}`;
			},
		});
		const h = await agentWithThreads(world, { limits: { maxRunningThreads: 1, idleStopSeconds: 0 } });
		// Create two threads without running them: start both while the agent runs.
		const [a, b] = await Promise.all([
			h.client.request("thread.start", { agentId: "board", name: "A", task: "a" }),
			h.client.request("thread.start", { agentId: "board", name: "B", task: "b" }),
		]);
		const outcomes = [a.delivery, b.delivery].sort();
		assert.deepEqual(outcomes, ["started", "waiting"]);
		const waiting = a.delivery === "waiting" ? a.thread : b.thread;
		assert.ok(waiting.queuedSince, "queuedSince is set while waiting");
		assert.equal((await h.client.request("status", {})).counts.waiting, 1);
		assert.equal((await h.client.request("status", {})).counts.running, 1);
		hold.resolve();
		await waitFor(
			() => h.supervisor.thread("board-1").state === "idle" && h.supervisor.thread("board-2").state === "idle",
			5000,
		);
		assert.equal(h.supervisor.thread(waiting.id).queuedSince, undefined);
		// Never more than one running at a time.
		let running = 0;
		let max = 0;
		for (const e of h.eventsOf("thread.state")) {
			if (e.state === "running") running++;
			if (e.prev === "running") running--;
			max = Math.max(max, running);
		}
		assert.equal(max, 1);
		// Reports woke the agent after the thread finished (agent threads go first in the queue).
		await waitFor(() => h.eventsOf("agent.message").some((e) => e.source === "report"));
	});

	it("the report loop guard stops agent and threads from waking each other forever", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world, {}, { maxTalkOnlyReports: 2 });
		const agent = await h.child("agent", "board-agent");
		// The agent answers every report by thanking the thread; the thread says "you're welcome".
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread") return "You're welcome!";
			if (text.includes("[helm] Thread report")) {
				await agent.request("thread.send", { threadId: "board-1", text: "Thanks!" });
				return "Thanked the thread.";
			}
			return "ok";
		};
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "say hi" });
		await waitFor(() => h.logs.some((l) => l.includes("report loop guard")), 5000);
		await sleep(150);
		const threadRuns = h.eventsOf("thread.reply").filter((e) => e.threadId === "board-1").length;
		const agentRuns = h.eventsOf("thread.reply").filter((e) => e.threadId === "board-agent").length;
		assert.ok(threadRuns <= 5, `thread ran ${threadRuns} times`);
		assert.ok(agentRuns <= 6, `agent ran ${agentRuns} times`);
		const quiet = h.supervisor.pendingFor("board-agent").reports.filter((r) => r.quiet);
		assert.equal(quiet.length, 1);
		// A user message wakes the agent and hands over the held report.
		world.respond = () => "done";
		await h.client.request("agent.send", { agentId: "board", text: "status?" });
		await waitFor(() => h.supervisor.pendingFor("board-agent").reports.length === 0);
	});

	it("dialogs from children are cancelled and the thread is told to use ask_agent", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" && text === "need a choice"
					? {
							text: "asked",
							delayMs: 30,
							dialog: { type: "extension_ui_request", id: "d1", method: "confirm", title: "Deploy?", message: "?" },
						}
					: "fine",
		});
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "need a choice" });
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		const child = world.children.find((c) => c.options.env?.HELM_THREAD_ID === "board-1") as FakePiChild;
		const dialog = child.events.find((e) => e.type === "dialog");
		assert.deepEqual(dialog?.type === "dialog" ? dialog.answer : undefined, { cancelled: true });
		const notice = child.received.find((r) => r.text.includes("ask_agent"));
		assert.equal(notice?.via, "steer");
		assert.match(notice?.text ?? "", /"Deploy\?"/);
	});

	it("idle children are stopped and start again on the next message", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world, { limits: { idleStopSeconds: 0.05 } });
		await waitFor(() => !h.supervisor.hasProcess("board-agent"));
		assert.equal(h.supervisor.thread("board-agent").state, "idle");
		assert.equal((await h.client.request("status", {})).counts.processes, 0);
		const before = world.children.length;
		const sent = await h.client.request("agent.send", { agentId: "board", text: "wake" });
		assert.equal(sent.delivery, "started");
		await h.event("agent.reply", (e) => e.inReplyTo === sent.messageId);
		assert.equal(world.children.length, before + 1);
		assert.equal(world.children.at(-1)?.options.sessionFile, sessionOf(home, "board", "board-agent"));
	});

	it("a message sent while Pi compacts longer than commandTimeoutMs waits and is delivered", async () => {
		const world = new FakePiWorld({ respond: ({ text, child }) => (roleOf(child) === "thread" ? `r:${text}` : "c") });
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "first" });
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		const workThread = world.live().find((c) => roleOf(c) === "thread");
		assert.ok(workThread);
		workThread.compactFor(FAST.commandTimeoutMs * 3);
		const agent = await h.child("agent", "board-agent");
		await agent.request("thread.send", { threadId: "board-1", text: "after compaction" });
		await waitFor(() => workThread.received.some((m) => m.text.includes("after compaction")), 5000);
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		assert.equal(h.supervisor.thread("board-1").error, undefined);
	});

	it("release holds messages until reclaim", async () => {
		// "a" runs until the release aborts it; "later" answers at once.
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" ? { text: `r:${text}`, delayMs: text === "a" ? 60_000 : 0 } : "c",
		});
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		const released = await h.client.request("thread.release", { threadId: "board-1", heldBy: "helm open (pid 1)" });
		assert.equal(released.thread.state, "stopped");
		assert.equal(released.thread.heldBy, "helm open (pid 1)");
		assert.equal(released.sessionFile, sessionOf(home, "board", "board-1"));
		assert.equal(h.supervisor.hasProcess("board-1"), false);
		const agent = await h.child("agent", "board-agent");
		assert.equal((await agent.request("thread.send", { threadId: "board-1", text: "later" })).delivery, "waiting");
		assert.equal(h.supervisor.hasProcess("board-1"), false);
		const reclaimed = await h.client.request("thread.reclaim", { threadId: "board-1" });
		assert.equal(reclaimed.delivered, 1);
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		assert.equal(h.supervisor.thread("board-1").heldBy, undefined);
	});

	it("releasing an idle thread keeps it idle, and hands the CLI the thread's token for helm open", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		const cli = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli" },
			reconnect: false,
		});
		h.clients.push(cli);
		const released = await cli.request("thread.release", { threadId: "board-1", heldBy: "helm open", withToken: true });
		assert.equal(released.thread.state, "idle");
		assert.ok(released.token);
		// The token works for a thread connection of that thread, as it does for helmd's own children.
		const workThread = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "thread", threadId: "board-1", token: released.token },
			reconnect: false,
		});
		h.clients.push(workThread);
		assert.equal((await workThread.request("thread.get", {})).thread.id, "board-1");
		// Dispatch cannot get a token.
		const viaDispatch = await h.client.request("thread.release", {
			threadId: "board-agent",
			heldBy: "x",
			withToken: true,
		});
		assert.equal(viaDispatch.token, undefined);
		const reclaimed = await cli.request("thread.reclaim", { threadId: "board-1" });
		assert.equal(reclaimed.thread.state, "idle");
		assert.equal(reclaimed.thread.heldBy, undefined);
	});

	it("thread.stop aborts the run, keeps queued messages, and tells the agent only about user stops", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => (roleOf(child) === "thread" ? { text: `r:${text}`, delayMs: 5000 } : "c"),
		});
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		const stopped = await h.client.request("thread.stop", { threadId: "board-1" });
		assert.equal(stopped.thread.state, "stopped");
		await h.event("agent.message", (e) => e.source === "report" && e.text.includes("The user stopped this thread"));
		assertNoOrphanRunning(h);
		const agent = await h.child("agent", "board-agent");
		await agent.request("thread.send", { threadId: "board-1", text: "b" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		await agent.request("thread.stop", { threadId: "board-1" });
		await sleep(50);
		const reports = h.eventsOf("agent.message").filter((e) => e.source === "report" && e.text.includes("stopped"));
		assert.equal(reports.length, 1);
	});

	it("stopping an agent's run ends the user's wait with a stopped agent.reply", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "agent" && text.includes("try again") ? { text: "c", delayMs: 5000 } : "c",
		});
		const h = await agentWithThreads(world);
		const sent = await h.client.request("agent.send", { agentId: "board", text: "try again" });
		await waitFor(() => h.supervisor.thread("board-agent").state === "running");
		await h.client.request("thread.stop", { threadId: "board-agent" });
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === sent.messageId);
		assert.equal(reply.stopped, true);
		assert.equal(h.supervisor.thread("board-agent").state, "stopped");
	});

	it("messages during shutdown are refused; queued work survives a restart", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => (roleOf(child) === "thread" ? { text: `r:${text}`, delayMs: 10_000 } : "c"),
		});
		const h1 = await agentWithThreads(world, { limits: { maxRunningThreads: 1 } });
		h = undefined;
		await h1.client.request("thread.start", { agentId: "board", name: "A", task: "long a" });
		const b = await h1.client.request("thread.start", { agentId: "board", name: "B", task: "task b" });
		assert.equal(b.delivery, "waiting");
		assert.equal(
			(await h1.client.request("thread.send", { threadId: "board-1", text: "follow a" })).delivery,
			"queued",
		);
		const agent = await h1.child("agent", "board-agent");
		const closing = h1.daemon.shutdown("test restart");
		await assert.rejects(agent.request("thread.send", { threadId: "board-2", text: "x" }));
		await closing;
		for (const c of h1.clients) await c.close().catch(() => undefined);
		assert.ok(existsSync(join(home, "agents", "board", "pending", "board-2.json")));
		assert.ok(existsSync(join(home, "agents", "board", "pending", "board-1.json")));

		const world2 = new FakePiWorld({ respond: ({ text }) => `again: ${text.slice(0, 60)}` });
		h = await boot(home, { world: world2, plugin: FAST, config: { limits: { maxRunningThreads: 1 } } });
		const h2 = h;
		const started = await h2.event("daemon.started", (e) => e.interrupted.length > 0);
		assert.deepEqual(started.interrupted, ["board-1"]);
		await waitFor(
			() =>
				["board-1", "board-2", "board-agent"].every((id) => h2.supervisor.thread(id).state === "idle") &&
				h2.supervisor.pendingFor("board-agent").reports.length === 0,
			5000,
		);
		// The queued follow-up and the waiting task both ran; the agent heard about the interruption.
		const a = world2.history(sessionOf(home, "board", "board-1")).map((m) => m.text);
		assert.ok(a.includes("follow a"), JSON.stringify(a));
		const bh = world2.history(sessionOf(home, "board", "board-2")).map((m) => m.text);
		assert.ok(bh.includes("task b"), JSON.stringify(bh));
		const cap = world2.history(sessionOf(home, "board", "board-agent")).map((m) => m.text);
		assert.ok(
			cap.some((t) => t.includes("was interrupted")),
			JSON.stringify(cap),
		);
		assert.equal(existsSync(join(home, "agents", "board", "pending", "board-2.json")), false);
		assertNoOrphanRunning(h2);
	});

	it("a model change while the agent's process starts does not orphan the run", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world, { limits: { idleStopSeconds: 0 } });
		await waitFor(() => !h.supervisor.hasProcess("board-agent"));
		let openGate!: () => void;
		const gate = new Promise<void>((r) => (openGate = r));
		const original = world.spawn.bind(world);
		world.spawn = (options) => {
			const child = original(options);
			const start = child.start.bind(child);
			child.start = async () => {
				await gate;
				return start();
			};
			return child;
		};
		const sendP = h.client.request("agent.send", { agentId: "board", text: "hello" });
		await waitFor(() => world.children.length === 2);
		await h.client.request("agent.update", {
			agentId: "board",
			patch: { model: { provider: "anthropic", id: "claude-haiku-4-5" } },
		});
		openGate();
		const sent = await sendP;
		await h.event("agent.reply", (e) => e.inReplyTo === sent.messageId);
		await h.event("thread.state", (e) => e.threadId === "board-agent" && e.state === "idle" && e.seq > 8);
		assertNoOrphanRunning(h);
		assert.equal(h.supervisor.slots.inUse, 0);
	});

	it("the loop guard also stops an agent retrying a thread that keeps failing", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world, {}, { maxTalkOnlyReports: 2 });
		const agent = await h.child("agent", "board-agent");
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread") return { text: "", error: "prompt is too long" };
			if (text.includes("[helm] Thread report")) {
				await agent.request("thread.send", { threadId: "board-1", text: "retry" });
				return "Asked it to retry.";
			}
			return "ok";
		};
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "work" });
		await waitFor(() => h.logs.some((l) => l.includes("report loop guard")), 5000);
		await sleep(100);
		const threadRuns = h.eventsOf("thread.reply").filter((e) => e.threadId === "board-1").length;
		assert.ok(threadRuns <= 5, `thread ran ${threadRuns} times`);
		assert.equal(h.supervisor.thread("board-1").state, "error");
	});

	it("messages waiting when an agent is archived run after it is unarchived", async () => {
		let release: (() => void) | undefined;
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) !== "thread" && text === "hold") await new Promise<void>((r) => (release = r));
				return `r:${text}`;
			},
		});
		const h = await agentWithThreads(world, { limits: { maxRunningThreads: 1 } });
		await h.client.request("agent.send", { agentId: "board", text: "hold" });
		await waitFor(() => release);
		const started = await h.client.request("thread.start", { agentId: "board", name: "A", task: "waiting task" });
		assert.equal(started.delivery, "waiting");
		const archiving = h.client.request("agent.archive", { agentId: "board" });
		await waitFor(() => h.supervisor.thread("board-agent").state !== "running", 5000).catch(() => undefined);
		release?.();
		await archiving;
		assertNoOrphanRunning(h);
		await h.client.request("agent.unarchive", { agentId: "board" });
		await waitFor(
			() => world.history(sessionOf(home, "board", "board-1")).some((m) => m.text === "waiting task"),
			5000,
		);
	});

	it("reclaiming an agent delivers thread reports that arrived while it was held", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world);
		await h.client.request("thread.release", { threadId: "board-agent", heldBy: "helm open (pid 2)" });
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "t" });
		await waitFor(() => h.supervisor.pendingFor("board-agent").reports.length === 1);
		assert.equal(h.supervisor.hasProcess("board-agent"), false);
		const reclaimed = await h.client.request("thread.reclaim", { threadId: "board-agent" });
		assert.equal(reclaimed.delivered, 0);
		await h.event("agent.message", (e) => e.source === "report");
		await waitFor(() => h.supervisor.pendingFor("board-agent").reports.length === 0);
	});

	it("a message racing thread.archive does not revive the thread", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => (roleOf(child) === "thread" ? { text, delayMs: 5000 } : "c"),
		});
		const h = await agentWithThreads(world);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await waitFor(() => h.supervisor.thread("board-1").state === "running");
		const archiving = h.client.request("thread.archive", { threadId: "board-1" });
		const racing = h.client.request("thread.send", { threadId: "board-1", text: "late" });
		const [archived, sent] = await Promise.allSettled([archiving, racing]);
		assert.equal(archived.status, "fulfilled");
		assert.equal(sent.status, "rejected");
		await sleep(50);
		assert.equal(h.supervisor.thread("board-1").state, "archived");
		assert.equal(h.supervisor.hasProcess("board-1"), false);
		assertNoOrphanRunning(h);
	});
});
