/**
 * Thread pauses and restarts (docs/DESIGN.md "Pause", "Restart"): a pause lets the current step
 * finish and stops before the next model call; messages wait and go out on the resume; a restart
 * pauses every running thread, restarts helmd and resumes only the threads it paused; a user's
 * pause survives the restart; `at` schedules survive a stop.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseRestartAt } from "../../src/cli/daemon.ts";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import {
	RESUME_AFTER_CANCELLED_RESTART_NOTE,
	RESUME_AFTER_PAUSE_NOTE,
	RESUME_AFTER_RESTART_NOTE,
} from "../../src/daemon/supervisor/messages.ts";
import { loadPending } from "../../src/daemon/supervisor/pending.ts";
import { restartStatusText } from "../../src/extension/dispatch/restart.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { HelmStore } from "../../src/store/store.ts";
import { sleep, tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "../supervisor/harness.ts";

/** Every text the world's children received, over all helmd starts. */
function received(world: FakePiWorld): string[] {
	return world.children.flatMap((c) => c.received.map((m) => m.text));
}

/** Threads whose task says "steps" run STEPS tool steps of 80ms each; everything else answers at once. */
/** Long enough that a loaded machine cannot finish the run before the test pauses it. */
const STEPS = 30;

function stepWorld(hold?: (step: number) => Promise<void> | void): FakePiWorld {
	return new FakePiWorld({
		respond: ({ text, child }) =>
			roleOf(child) === "thread" && text.includes("steps")
				? { text: "all steps done", toolSteps: STEPS, delayMs: 80, ...(hold ? { hold } : {}) }
				: `ok: ${text.slice(0, 24)}`,
	});
}

/** Holds the run at the end of its second tool step (step 1) until `release()`: the test acts mid-run. */
function holdSecondStep(): { hold: (step: number) => Promise<void> | undefined; release: () => void } {
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { hold: (step) => (step === 1 ? held : undefined), release };
}

async function startThread(h: Harness, name: string, task: string): Promise<string> {
	const agent = await h.child("agent", "board-agent");
	const { thread } = await agent.request("thread.start", { name, task, worktree: false });
	return thread.id;
}

describe("thread pause (supervisor)", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-pause-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("finishes the step in flight, then pauses; messages wait and go out after the resume note", async () => {
		const second = holdSecondStep();
		const world = stepWorld(second.hold);
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		const id = await startThread(h, "Steps", "do the steps");
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "running");
		const session = h.ctx.store.getThread(id)?.sessionFile ?? "";
		await waitFor(() => world.toolSteps.get(session) === 1); // inside the second step, held

		const result = await h.client.request("thread.pause", { threadId: id });
		assert.equal(result.threads[0]?.state, "running", "still on its way to the boundary");
		assert.equal(result.threads[0]?.pause?.reason, "user");
		const stepsAtPause = world.toolSteps.get(session) ?? 0;
		second.release();
		const paused = await h.event("thread.state", (e) => e.threadId === id && e.state === "paused");
		assert.equal(paused.pause?.reason, "user");
		assert.equal(paused.pause?.midRun, true);
		const steps = world.toolSteps.get(session) ?? 0;
		assert.equal(steps, stepsAtPause + 1, "the step in flight finished, no further one started");
		await sleep(250);
		assert.equal(world.toolSteps.get(session), steps, "no step after the pause");
		assert.ok(!h.events.some((e) => e.type === "thread.report" && e.threadId === id), "no report for a pause");
		assert.deepEqual(h.supervisor.busyThreads(), []);

		// A message to the paused thread waits on disk.
		const agent = await h.child("agent", "board-agent");
		const sent = await agent.request("thread.send", { threadId: id, text: "also this" });
		assert.equal(sent.delivery, "waiting");
		assert.deepEqual(
			loadPending(new HelmStore(h.daemon.paths), "board", id).inbox.map((d) => d.text),
			["also this"],
		);
		await sleep(50);
		assert.ok(!received(world).includes("also this"));

		world.respond = ({ text }) => `ok: ${text.slice(0, 24)}`;
		const resumed = await h.client.request("thread.resume", { threadId: id });
		assert.equal(resumed.threads[0]?.pause, undefined);
		// The resume note goes first; what waited joins it in the same message.
		const sessionTexts = (): string[] =>
			world.children.filter((c) => c.options.sessionFile === session).flatMap((c) => c.received.map((m) => m.text));
		await waitFor(() => sessionTexts().some((t) => t.includes("also this")));
		const last = sessionTexts().at(-1) ?? "";
		assert.ok(last.startsWith(RESUME_AFTER_PAUSE_NOTE), last);
		assert.ok(last.endsWith("also this"), last);
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "idle");
		assert.equal(h.ctx.store.getThread(id)?.pause, undefined);
	});

	it("pauses an idle thread at once and holds its messages until the resume", async () => {
		h = await boot(home, { world: stepWorld() });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		const id = await startThread(h, "Quick", "quick");
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "idle");
		const { threads } = await h.client.request("thread.pause", { threadId: id });
		assert.equal(threads[0]?.state, "paused");
		assert.equal(threads[0]?.pause?.midRun, undefined);
		const agent = await h.child("agent", "board-agent");
		assert.equal((await agent.request("thread.send", { threadId: id, text: "later" })).delivery, "waiting");
		await h.client.request("thread.resume", { threadId: id });
		await waitFor(() => received(h!.world).includes("later"));
		assert.ok(!received(h.world).includes(RESUME_AFTER_PAUSE_NOTE), "nothing to continue");
		// `all` resumes nothing more.
		assert.deepEqual((await h.client.request("thread.resume", { all: true })).threads, []);
	});
});

describe("restart = pause all, restart, resume", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-restart-pause-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("pauses running threads at their boundary, restarts, and resumes only the threads it paused", async () => {
		const second = holdSecondStep();
		const world = stepWorld(second.hold);
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		const userPaused = await startThread(h, "Mine", "quick");
		await waitFor(() => h!.ctx.store.getThread(userPaused)?.state === "idle");
		await h.client.request("thread.pause", { threadId: userPaused });
		const running = await startThread(h, "Steps", "do the steps");
		await waitFor(() => h!.ctx.store.getThread(running)?.state === "running");
		const session = h.ctx.store.getThread(running)?.sessionFile ?? "";
		await waitFor(() => world.toolSteps.get(session) === 1); // inside the second step, held

		const result = h.ctx.lifecycle.restart("test");
		assert.equal(result.pending?.phase, "pausing");
		assert.deepEqual(result.pending?.waitingFor, [running]);
		assert.equal(h.supervisor.pausingForRestart, true);
		const pausing = await h.event("daemon.restart", (e) => e.phase === "pausing");
		assert.equal(restartStatusText(pausing.pending!, Date.parse(pausing.time)), "Restarting helmd: pausing 1 thread");
		// A message to an idle agent waits on disk.
		assert.equal((await h.client.request("agent.send", { agentId: "board", text: "later" })).delivery, "waiting");
		// Only now may the run reach its boundary (helmd restarts at once after it).
		second.release();

		const paused = await h.event("thread.state", (e) => e.threadId === running && e.state === "paused");
		assert.equal(paused.restart, "paused");
		assert.equal(paused.pause?.reason, "restart");
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
		const stepsBefore = world.toolSteps.get(session) ?? 0;
		assert.ok(stepsBefore >= 1 && stepsBefore < STEPS, `paused between steps (${stepsBefore})`);
		assert.equal(h.ctx.store.getThread(running)?.pause?.midRun, true);
		assert.deepEqual(h.supervisor.pendingFor("board-agent").reports, [], "no report about a pause");
		await h.close();

		world.respond = ({ text }) => `ok: ${text.slice(0, 24)}`;
		h = await boot(home, { world });
		const started = await h.event("daemon.started", (e) => e.resumed !== undefined);
		assert.deepEqual(started.resumed, [running]);
		assert.deepEqual(started.interrupted, []);
		const resumed = await h.event("thread.state", (e) => e.threadId === running && e.restart === "resumed");
		assert.equal(resumed.state, "running");
		const children = world.children.filter((c) => c.options.sessionFile === session);
		assert.equal(children.length, 2, "a new Pi process on the same session");
		assert.equal(children.at(-1)?.received[0]?.text, RESUME_AFTER_RESTART_NOTE);
		await waitFor(() => h!.ctx.store.getThread(running)?.state === "idle");
		assert.equal(h.ctx.store.getThread(running)?.pause, undefined);
		await h.event("agent.reply", (e) => e.agentId === "board" && e.text === "ok: later");
		assert.equal(received(world).filter((t) => t === "later").length, 1, "delivered once");

		// The user's pause stays over the restart.
		const mine = h.ctx.store.getThread(userPaused);
		assert.equal(mine?.state, "paused");
		assert.equal(mine?.pause?.reason, "user");
	});

	it("stops a run that does not reach its boundary in time, and resumes it all the same", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" && text.includes("long")
					? { text: "x", delayMs: 60_000 }
					: `ok: ${text.slice(0, 24)}`,
		});
		h = await boot(home, { world, restartTimeouts: { pauseMs: 100, stopMs: 5000 } });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		const id = await startThread(h, "Long", "long task");
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "running");
		h.ctx.lifecycle.restart("test");
		const paused = await h.event("thread.state", (e) => e.threadId === id && e.state === "paused");
		assert.equal(paused.pause?.reason, "restart");
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
		await h.close();
		world.respond = ({ text }) => `ok: ${text.slice(0, 24)}`;
		h = await boot(home, { world });
		await h.event("thread.state", (e) => e.threadId === id && e.restart === "resumed");
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "idle");
	});

	it("counts a compaction as running, and restarts once it ends", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply");
		await waitFor(() => h!.supervisor.busyThreads().length === 0);
		const child = h.world.live()[0];
		assert.ok(child);
		child.inject({ type: "pi_event", event: { type: "compaction_start", reason: "threshold" } as never });
		assert.deepEqual(h.supervisor.busyThreads(), ["board-agent"]);
		h.ctx.lifecycle.restart("test");
		await sleep(100);
		assert.equal(h.daemon.restartRequested, false);
		assert.deepEqual(h.ctx.lifecycle.pendingRestart()?.waitingFor, ["board-agent"]);
		child.inject({ type: "pi_event", event: { type: "compaction_end", reason: "threshold" } as never });
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
	});

	it("resumes the threads it paused and starts what waited when the restart is cancelled", async () => {
		const world = stepWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		await h.client.request("agent.create", { name: "Mob", purpose: "q", firstMessage: "hi" });
		await h.event("agent.reply", (e) => e.agentId === "mob");
		const id = await startThread(h, "Steps", "do the steps");
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "running");
		// Something else stays busy, so the restart does not fire once the thread is paused.
		h.ctx.lifecycle.addBusyCheck("test", () => ["other"]);
		h.ctx.lifecycle.restart("test");
		await h.event("thread.state", (e) => e.threadId === id && e.state === "paused");
		assert.equal((await h.client.request("agent.send", { agentId: "mob", text: "queued" })).delivery, "waiting");
		world.respond = ({ text }) => `ok: ${text.slice(0, 24)}`;
		assert.ok(h.ctx.lifecycle.cancelRestart());
		assert.equal(h.supervisor.pausingForRestart, false);
		await h.event("agent.reply", (e) => e.agentId === "mob" && e.text === "ok: queued");
		await h.event("thread.state", (e) => e.threadId === id && e.restart === "resumed");
		assert.ok(received(world).includes(RESUME_AFTER_CANCELLED_RESTART_NOTE));
		assert.equal(h.daemon.restartRequested, false);
	});
});

describe("restart when quiet (live reload)", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-quiet-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	/** Threads whose task says "tool" run tool steps with a 400ms tool call each; the agent answers "slow" in 600ms. */
	function toolWorld(): FakePiWorld {
		return new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" && text.includes("tool")
					? { text: "tools done", toolSteps: 3, delayMs: 20, toolMs: 400 }
					: text.includes("slow")
						? { text: "slow done", delayMs: 600 }
						: `ok: ${text.slice(0, 24)}`,
		});
	}

	it("waits for a running tool call to end before pausing, then restarts and resumes", async () => {
		const world = toolWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		const id = await startThread(h, "Tools", "run the tool");
		await waitFor(() => h!.supervisor.quietBlockers().length > 0);

		const result = h.ctx.lifecycle.restart("new code", { whenQuiet: true });
		assert.equal(result.pending?.phase, "waiting");
		assert.deepEqual(result.pending?.waitingFor, [`${id} (tool call)`]);
		assert.equal(h.supervisor.pausingForRestart, false, "nothing paused while waiting");
		await h.event("daemon.restart", (e) => e.phase === "waiting");

		const pausing = await h.event("daemon.restart", (e) => e.phase === "pausing");
		assert.ok(Date.parse(pausing.time) > 0);
		// Not `quietBlockers()` here: by the time the event reaches the test the thread may be in its
		// next tool call. The log line below says the wait ended on a quiet moment, not the cap.
		await h.event("thread.state", (e) => e.threadId === id && e.state === "paused");
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
		assert.ok(
			h.logs.some((l) => /restarting \(waited .*for a quiet moment(?! \(none came)/.test(l)),
			"the log says how long it waited",
		);
		await h.close();

		h = await boot(home, { world });
		await h.event("thread.state", (e) => e.threadId === id && e.restart === "resumed");
		await waitFor(() => h!.ctx.store.getThread(id)?.state === "idle", 10_000);
	});

	it("waits for an agent's turn to end", async () => {
		const world = toolWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		await h.client.request("agent.send", { agentId: "board", text: "slow one" });
		await waitFor(() => h!.supervisor.quietBlockers().length === 1);

		const result = h.ctx.lifecycle.restart("new code", { whenQuiet: true });
		assert.equal(result.pending?.phase, "waiting");
		const reply = await h.event("agent.reply", (e) => e.agentId === "board" && e.text === "slow done");
		// Nothing runs once the turn ended: it restarts without a pausing phase.
		const restarting = await h.event("daemon.restart", (e) => e.phase === "restarting");
		assert.ok(restarting.seq > reply.seq, "the turn ended before the restart");
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
	});

	it("restarts at once when quiet, gives up waiting after the cap, and a restart asked for now cuts the wait short", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread"
					? { text: "x", toolSteps: 1, delayMs: 10, toolMs: 60_000 }
					: `ok: ${text.slice(0, 24)}`,
		});
		h = await boot(home, { world, restartTimeouts: { quietMs: 300, pauseMs: 100, stopMs: 5000 } });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply", (e) => e.agentId === "board");

		// Quiet: no waiting phase at all (nothing runs, so it restarts right away).
		assert.notEqual(h.ctx.lifecycle.restart("quiet", { whenQuiet: true }).pending?.phase, "waiting");
		await h.daemon.closed;
		await h.close();

		h = await boot(home, { world, restartTimeouts: { quietMs: 300, pauseMs: 100, stopMs: 5000 } });
		const id = await startThread(h, "Stuck", "a long tool");
		await waitFor(() => h!.supervisor.quietBlockers().length > 0);
		assert.equal(h.ctx.lifecycle.restart("new code", { whenQuiet: true }).pending?.phase, "waiting");
		await h.event("daemon.restart", (e) => e.phase === "pausing");
		await h.event("thread.state", (e) => e.threadId === id && e.state === "paused");
		await h.daemon.closed;
		assert.ok(h.logs.some((l) => /none came; gave up/.test(l)));
		await h.close();

		h = await boot(home, { world, restartTimeouts: { quietMs: 60_000, pauseMs: 100, stopMs: 5000 } });
		await h.event("thread.state", (e) => e.threadId === id && e.restart === "resumed");
		await waitFor(() => h!.supervisor.quietBlockers().length > 0);
		assert.equal(h.ctx.lifecycle.restart("new code", { whenQuiet: true }).pending?.phase, "waiting");
		assert.equal(h.ctx.lifecycle.restart("helm daemon restart").pending?.phase, "pausing");
		await h.daemon.closed;
		assert.ok(h.logs.some((l) => /cut short by a restart asked for now/.test(l)));
	});
});

describe("scheduled restarts (daemon.restart at)", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-at-"));
	});
	afterEach(async () => {
		await client?.close();
		client = undefined;
		await daemon?.shutdown("test");
		daemon = undefined;
		cleanup();
	});

	async function start(): Promise<RunningDaemon> {
		daemon = await startDaemon({ home, env: testEnv(home), logger: createMemoryLogger(), plugins: [] });
		client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
		return daemon;
	}

	it("schedules, survives a stop, and can be cancelled", async () => {
		const d = await start();
		const at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
		const result = await client!.request("daemon.restart", { at, reason: "later" });
		assert.equal(result.restarting, false);
		assert.equal(result.pending?.phase, "scheduled");
		assert.equal(result.pending?.at, at);
		assert.ok(existsSync(d.paths.restartSchedule));
		assert.equal((await client!.request("status", {})).daemon.pendingRestart?.phase, "scheduled");
		await client!.close();
		await d.shutdown("stop");

		const again = await start();
		assert.equal(again.ctx.lifecycle.pendingRestart()?.at, at, "restored after the stop");
		assert.deepEqual((await client!.request("daemon.restart", { cancel: true })).cancelled, true);
		assert.equal(existsSync(again.paths.restartSchedule), false);
		assert.equal(again.ctx.lifecycle.pendingRestart(), undefined);
	});

	it("begins pausing at the time, then restarts", async () => {
		const d = await start();
		let busy = ["board-agent"];
		d.ctx.lifecycle.addBusyCheck("test", () => busy);
		await client!.request("daemon.restart", { at: new Date(Date.now() + 100).toISOString() });
		assert.equal(d.ctx.lifecycle.pendingRestart()?.phase, "scheduled");
		await waitFor(() => d.ctx.lifecycle.pendingRestart()?.phase === "pausing");
		assert.equal(existsSync(d.paths.restartSchedule), false, "no longer a schedule");
		busy = [];
		await d.closed;
		assert.equal(d.restartRequested, true);
		daemon = undefined;
	});

	it("waits for a quiet moment when new code joins it", async () => {
		const d = await start();
		let running = ["board-agent"];
		d.ctx.lifecycle.addQuietCheck("test", () => running);
		d.ctx.lifecycle.addBusyCheck("test", () => running);
		const told: string[] = [];
		d.ctx.lifecycle.addPauser({ pause: () => told.push("pause"), stop() {}, resume() {} });
		await client!.request("daemon.restart", { at: new Date(Date.now() + 3_600_000).toISOString() });
		const { pending } = d.ctx.lifecycle.restart("new code", { whenQuiet: true });
		assert.equal(pending?.phase, "waiting");
		assert.deepEqual(told, [], "the agent's turn goes on");
		running = [];
		await d.closed;
		assert.equal(d.restartRequested, true);
		daemon = undefined;
	});

	it("drops a saved schedule whose time has passed", async () => {
		const first = await start();
		await client!.request("daemon.restart", { at: new Date(Date.now() + 60_000).toISOString() });
		await client!.close();
		await first.shutdown("stop");
		const { writeFileSync, readFileSync } = await import("node:fs");
		const saved = JSON.parse(readFileSync(first.paths.restartSchedule, "utf8"));
		writeFileSync(
			first.paths.restartSchedule,
			JSON.stringify({ ...saved, at: new Date(Date.now() - 1000).toISOString() }),
		);
		const d = await start();
		assert.equal(d.ctx.lifecycle.pendingRestart(), undefined);
		assert.equal(existsSync(d.paths.restartSchedule), false);
	});

	it("refuses a bad time", async () => {
		await start();
		await assert.rejects(client!.request("daemon.restart", { at: "tomorrow-ish" }), /ISO 8601/);
	});
});

describe("parseRestartAt", () => {
	const now = new Date("2026-03-02T10:00:00");
	it("reads relative times, clock times and ISO times", () => {
		assert.equal(parseRestartAt("+10m", now), now.getTime() + 10 * 60_000);
		assert.equal(parseRestartAt("+1h30m", now), now.getTime() + 90 * 60_000);
		assert.equal(parseRestartAt("+45s", now), now.getTime() + 45_000);
		assert.equal(parseRestartAt("14:30", now), new Date("2026-03-02T14:30:00").getTime());
		assert.equal(parseRestartAt("09:00", now), new Date("2026-03-03T09:00:00").getTime(), "tomorrow");
		assert.equal(parseRestartAt("2026-03-02T12:00:00Z", now), Date.parse("2026-03-02T12:00:00Z"));
		assert.throws(() => parseRestartAt("soon", now), /--at takes/);
		assert.throws(() => parseRestartAt("25:00", now), /no such time/);
	});
});
