/**
 * Draining restarts (docs/DESIGN.md "Restart"): no new turns while draining, messages wait on disk
 * and go out once after the restart, running turns finish or are paused after the grace period
 * and resumed on the next helmd, compaction counts as running, and `at` schedules survive a stop.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseRestartAt } from "../../src/cli/daemon.ts";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { RESUME_AFTER_RESTART_NOTE } from "../../src/daemon/supervisor/messages.ts";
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

describe("draining restart (supervisor)", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-drain-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("lets a running turn finish, holds new turns on disk, and delivers them once after the restart", async () => {
		let release: (() => void) | undefined;
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "work") await new Promise<void>((resolve) => (release = resolve));
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("captain.reply", (e) => e.captainId === "board");
		await h.client.request("captain.create", { name: "Mob", purpose: "q", firstMessage: "hi" });
		await h.event("captain.reply", (e) => e.captainId === "mob");

		await h.client.request("captain.send", { captainId: "board", text: "work" });
		await waitFor(() => release !== undefined);
		const result = h.ctx.lifecycle.restart("test", { drain: true });
		assert.equal(result.pending?.phase, "draining");
		assert.deepEqual(result.pending?.waitingFor, ["board-captain"]);
		assert.equal(h.supervisor.drainState, "drain");
		const draining = await h.event("daemon.restart", (e) => e.phase === "draining");
		assert.equal(
			restartStatusText(draining.pending!, Date.parse(draining.time)),
			"helmd restarting in 5m (draining 1 thread)",
		);

		// A message to an idle captain waits (on disk), and so does a crew report's captain wake.
		const sent = await h.client.request("captain.send", { captainId: "mob", text: "later" });
		assert.equal(sent.delivery, "waiting");
		const onDisk = loadPending(new HelmStore(h.daemon.paths), "mob", "mob-captain");
		assert.deepEqual(
			onDisk.inbox.map((d) => d.text),
			["later"],
		);
		// A message to the running captain still joins its turn.
		const more = await h.client.request("captain.send", { captainId: "board", text: "more" });
		assert.equal(more.delivery, "queued");
		await sleep(50);
		assert.equal(h.daemon.restartRequested, false);
		assert.ok(!received(world).includes("later"));

		release?.();
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
		assert.equal(h.ctx.store.getThread("board-captain")?.state, "idle", "it finished, not paused");
		assert.equal(h.ctx.store.getThread("board-captain")?.pausedForRestart, undefined);
		assert.ok(h.events.some((e) => e.type === "captain.reply" && e.text === "ok: more"));
		await h.close();

		h = await boot(home, { world });
		await h.event("captain.reply", (e) => e.captainId === "mob" && e.text === "ok: later");
		await sleep(50);
		assert.equal(received(world).filter((t) => t === "later").length, 1, "delivered once");
		const started = h.eventsOf("daemon.started").at(-1);
		assert.deepEqual(started?.interrupted, []);
		assert.equal(started?.resumed, undefined);
	});

	it("pauses a turn still running after the grace period, and resumes it on the same session after the restart", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "crew" && text.includes("long task") ? { text: "done?", delayMs: 60_000 } : `ok: ${text}`,
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("captain.reply", (e) => e.captainId === "board");
		const captain = await h.child("captain", "board-captain");
		const { thread } = await captain.request("thread.start", { name: "Long", task: "long task", worktree: false });
		await waitFor(() => h!.ctx.store.getThread(thread.id)?.state === "running");
		const session = h.ctx.store.getThread(thread.id)?.sessionFile;

		h.ctx.lifecycle.restart("test", { drain: true, graceMs: 50 });
		const paused = await h.event("thread.state", (e) => e.threadId === thread.id && e.state === "interrupted");
		assert.equal(paused.restart, "paused");
		await h.event("daemon.restart", (e) => e.phase === "pausing");
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
		const stored = h.ctx.store.getThread(thread.id);
		assert.equal(stored?.state, "interrupted");
		assert.ok(stored?.pausedForRestart);
		// No report to the captain about a pause.
		assert.deepEqual(h.supervisor.pendingFor("board-captain").reports, []);
		assert.ok(!h.events.some((e) => e.type === "thread.report" && e.threadId === thread.id));
		await h.close();

		world.respond = ({ text }) => `ok: ${text.slice(0, 20)}`;
		h = await boot(home, { world });
		const started = await h.event("daemon.started", (e) => e.resumed !== undefined);
		assert.deepEqual(started.resumed, [thread.id]);
		assert.deepEqual(started.interrupted, []);
		const resumed = await h.event("thread.state", (e) => e.threadId === thread.id && e.restart === "resumed");
		assert.equal(resumed.state, "running");
		const before = world.children.filter((c) => c.options.sessionFile === session);
		assert.equal(before.length, 2, "a new Pi process on the same session");
		const child = before.at(-1);
		assert.equal(child?.received[0]?.text, RESUME_AFTER_RESTART_NOTE);
		await waitFor(() => h!.ctx.store.getThread(thread.id)?.state === "idle");
		const after = h.ctx.store.getThread(thread.id);
		assert.equal(after?.pausedForRestart, undefined);
		assert.ok(after?.resumedAfterRestart);
		// Nothing tells the captain the thread was interrupted.
		assert.ok(!received(world).some((t) => t.includes("helmd restarted while this thread was running")));
	});

	it("counts a compaction as running, and restarts once it ends", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("captain.reply");
		await waitFor(() => h!.supervisor.busyThreads().length === 0);
		const child = h.world.live()[0];
		assert.ok(child);
		child.inject({ type: "pi_event", event: { type: "compaction_start", reason: "threshold" } as never });
		assert.deepEqual(h.supervisor.busyThreads(), ["board-captain"]);
		h.ctx.lifecycle.restart("test", { drain: true });
		await sleep(100);
		assert.equal(h.daemon.restartRequested, false);
		assert.deepEqual(h.ctx.lifecycle.pendingRestart()?.waitingFor, ["board-captain"]);
		child.inject({ type: "pi_event", event: { type: "compaction_end", reason: "threshold" } as never });
		await h.daemon.closed;
		assert.equal(h.daemon.restartRequested, true);
	});

	it("starts what waited and resumes paused threads when the restart is cancelled", async () => {
		const world = new FakePiWorld({
			respond: ({ text }) => (text === "long" ? { text: "x", delayMs: 60_000 } : `ok: ${text.slice(0, 12)}`),
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("captain.reply", (e) => e.captainId === "board");
		await h.client.request("captain.create", { name: "Mob", purpose: "q", firstMessage: "hi" });
		await h.event("captain.reply", (e) => e.captainId === "mob");
		await h.client.request("captain.send", { captainId: "board", text: "long" });
		await waitFor(() => h!.supervisor.busyThreads().includes("board-captain"));
		// Something else stays busy, so the restart does not fire once the captain is paused.
		h.ctx.lifecycle.addBusyCheck("test", () => ["other"]);
		h.ctx.lifecycle.restart("test", { drain: true, graceMs: 30 });
		await h.event("thread.state", (e) => e.threadId === "board-captain" && e.restart === "paused");
		assert.equal((await h.client.request("captain.send", { captainId: "mob", text: "queued" })).delivery, "waiting");
		assert.ok(h.ctx.lifecycle.cancelRestart());
		assert.equal(h.supervisor.drainState, "off");
		await h.event("captain.reply", (e) => e.captainId === "mob" && e.text === "ok: queued");
		await h.event("thread.state", (e) => e.threadId === "board-captain" && e.restart === "resumed");
		assert.equal(h.daemon.restartRequested, false);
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
		assert.equal(result.pending?.mode, "drain");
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

	it("begins draining at the time, then restarts", async () => {
		const d = await start();
		let busy = ["board-captain"];
		d.ctx.lifecycle.addBusyCheck("test", () => busy);
		await client!.request("daemon.restart", { at: new Date(Date.now() + 100).toISOString() });
		assert.equal(d.ctx.lifecycle.pendingRestart()?.phase, "scheduled");
		await waitFor(() => d.ctx.lifecycle.pendingRestart()?.phase === "draining");
		assert.ok(d.ctx.lifecycle.pendingRestart()?.deadline);
		assert.equal(existsSync(d.paths.restartSchedule), false, "no longer a schedule");
		busy = [];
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
