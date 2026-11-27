import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { daemonRestart, daemonStatus } from "../../src/cli/daemon.ts";
import type { CliIO } from "../../src/cli/io.ts";
import { ensureDaemon } from "../../src/client/ensure-daemon.ts";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { WhenIdle } from "../../src/daemon/lifecycle.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { helmPaths } from "../../src/store/index.ts";
import { deferred, sleep, tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

describe("WhenIdle", () => {
	it("fires once nothing has been busy for the quiet period, and a busy look restarts it", () => {
		let now = 0;
		let busy: string[] = ["crew-1"];
		const seen: string[][] = [];
		let fired = 0;
		const gate = new WhenIdle({
			busy: () => busy,
			quietMs: () => 100,
			now: () => now,
			onWaiting: (w) => seen.push(w),
			action: () => fired++,
		});
		gate.check();
		assert.deepEqual(gate.waitingFor(), ["crew-1"]);
		busy = [];
		now = 10;
		gate.check(); // quiet from 10
		now = 90;
		gate.check();
		busy = ["captain"]; // a captain turn woken by the crew report
		now = 100;
		gate.check();
		busy = [];
		now = 150;
		gate.check(); // quiet from 150
		now = 240;
		gate.check();
		assert.equal(fired, 0);
		now = 250;
		gate.check();
		assert.equal(fired, 1);
		assert.equal(gate.finished, true);
		now = 1000;
		gate.check();
		assert.equal(fired, 1, "once");
		assert.deepEqual(seen, [["crew-1"], [], ["captain"], []]);
	});

	it("can be cancelled", () => {
		let fired = 0;
		const gate = new WhenIdle({ busy: () => [], quietMs: () => 0, action: () => fired++ });
		gate.cancel();
		gate.check();
		assert.equal(fired, 0);
	});
});

describe("daemon.restart", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rs-"));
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

	it("waits for idle, shows the pending restart in status, and can be cancelled", async () => {
		const d = await start();
		let busy = ["board-captain"];
		d.ctx.lifecycle.addBusyCheck("test", () => busy);
		const first = await client!.request("daemon.restart", { whenIdle: true, reason: "new code" });
		assert.equal(first.restarting, false);
		assert.deepEqual(first.pending?.waitingFor, ["board-captain"]);
		const status = await client!.request("status", {});
		assert.equal(status.daemon.pendingRestart?.reason, "new code");
		assert.deepEqual((await client!.request("daemon.restart", { cancel: true })).cancelled, true);
		assert.equal((await client!.request("status", {})).daemon.pendingRestart, undefined);
		assert.deepEqual((await client!.request("daemon.restart", { cancel: true })).cancelled, false);

		await client!.request("daemon.restart", { whenIdle: true });
		await sleep(50);
		assert.equal(d.restartRequested, false);
		busy = [];
		// dev.quietSeconds (default 10) must pass with nothing busy before it fires.
		await waitFor(() => d.ctx.lifecycle.pendingRestart()?.waitingFor.length === 0);
		assert.equal(d.restartRequested, false, "still in the quiet period");
		d.ctx.lifecycle.cancelRestart();
	});

	it("restarts at once without whenIdle, leaving no stopped marker", async () => {
		const d = await start();
		const result = await client!.request("daemon.restart", {});
		assert.equal(result.restarting, true);
		await d.closed;
		assert.equal(d.restartRequested, true);
		assert.equal(existsSync(d.paths.stopped), false);
		daemon = undefined;
	});

	it("is the user's: captain and crew connections may not call it", async () => {
		const { METHOD_ROLES } = await import("../../src/protocol/methods.ts");
		assert.deepEqual(METHOD_ROLES["daemon.restart"], ["dispatch", "cli"]);
	});
});

describe("supervisor: busy threads and recycling", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rcy-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("names running threads as busy, and stops idle Pi processes on new extension code", async () => {
		const hold = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "work") await hold.promise;
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world, config: { dev: { quietSeconds: 0 } } });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("captain.reply");
		await h.client.request("captain.create", { name: "Mob", purpose: "q", firstMessage: "hi" });
		await h.event("captain.reply", (e) => e.captainId === "mob");
		await waitFor(() => h!.supervisor.busyThreads().length === 0);
		assert.ok(h.supervisor.hasProcess("board-captain") && h.supervisor.hasProcess("mob-captain"));

		await h.client.request("captain.send", { captainId: "board", text: "work" });
		await waitFor(() => h!.ctx.lifecycle.busy().includes("board-captain"));
		assert.deepEqual(h.ctx.lifecycle.busy(), ["board-captain"]);

		h.ctx.lifecycle.recycle("test");
		// The idle captain stops now; the busy one keeps running.
		await waitFor(() => !h!.supervisor.hasProcess("mob-captain"));
		assert.ok(h.supervisor.hasProcess("board-captain"));
		hold.resolve();
		await h.event("captain.reply", (e) => e.captainId === "board" && e.text === "ok: work");
		// ...and stops as soon as its turn is over, not after limits.idleStopSeconds.
		await waitFor(() => !h!.supervisor.hasProcess("board-captain"));
		// A message starts it again (on the new code).
		await h.client.request("captain.send", { captainId: "board", text: "again" });
		await h.event("captain.reply", (e) => e.text === "ok: again");
		const state = h.ctx.store.getThread("board-captain")?.state;
		assert.equal(state, "idle");
	});
});

describe("helm daemon restart (a real helmd)", () => {
	it("starts the successor on the same socket, and the CLI reports it", async () => {
		const { home, cleanup } = tempHome("helmr-");
		const env = testEnv(home);
		const out: string[] = [];
		const io: CliIO = {
			env,
			stdout: (t) => out.push(t),
			stderr: (t) => out.push(t),
			readStdin: async () => "",
		};
		const paths = helmPaths(home, env);
		let pid: number | undefined;
		try {
			const started = await ensureDaemon({ home, env });
			assert.equal(started.started, true);
			const client = await HelmClient.connect({ socketPath: started.socket, hello: { role: "cli" } });
			const before = (await client.request("status", {})).daemon.pid;

			assert.equal(await daemonRestart(io, { json: false, whenIdle: false, cancel: false, timeoutSeconds: 20 }), 0);
			assert.match(out.join(""), new RegExp(`helmd restarted \\(pid ${before} → \\d+\\)`));
			// The client that was connected reconnects to the successor by itself.
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline && pid === undefined) {
				try {
					const s = await client.request("status", {});
					if (s.daemon.pid !== before) pid = s.daemon.pid;
				} catch {
					await sleep(100);
				}
			}
			assert.ok(pid && pid !== before);
			assert.equal(existsSync(paths.stopped), false);

			out.length = 0;
			assert.equal(await daemonRestart(io, { json: false, whenIdle: true, cancel: false, timeoutSeconds: 20 }), 0);
			assert.match(out.join(""), /restarts once/);
			out.length = 0;
			await daemonStatus(io, { json: false });
			assert.match(out.join(""), /restart pending/);
			assert.match(out.join(""), /reload: following main/);
			out.length = 0;
			assert.equal(await daemonRestart(io, { json: false, whenIdle: false, cancel: true, timeoutSeconds: 20 }), 0);
			assert.match(out.join(""), /cancelled/);

			await client.request("shutdown", {});
			await client.close();
			await waitFor(() => {
				try {
					process.kill(pid as number, 0);
					return false;
				} catch {
					return true;
				}
			}, 5000);
		} finally {
			if (pid) {
				try {
					process.kill(pid, "SIGTERM");
				} catch {
					// gone
				}
			}
			cleanup();
		}
	});
});
