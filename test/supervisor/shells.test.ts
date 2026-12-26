import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	groupsOf,
	type ProcInfo,
	parseEtime,
	parsePs,
	planReap,
	RECORD_SCRIPT,
	ShellReaper,
} from "../../src/daemon/supervisor/shells.ts";
import { tempHome, waitFor } from "../helpers.ts";

const NOW = 1_800_000_000_000;

function proc(pid: number, ppid: number, pgid: number, ageSec: number, command = `cmd${pid}`, cpu = 0): ProcInfo {
	return { pid, ppid, pgid, elapsedSec: ageSec, cpu, command };
}

test("parseEtime reads ps elapsed times", () => {
	assert.equal(parseEtime("00:05"), 5);
	assert.equal(parseEtime("12:34"), 754);
	assert.equal(parseEtime("01:00:00"), 3600);
	assert.equal(parseEtime("2-03:04:05"), 2 * 86400 + 3 * 3600 + 4 * 60 + 5);
	assert.ok(Number.isNaN(parseEtime("garbage")));
});

test("parsePs reads ps lines and skips the rest", () => {
	const out = [
		"  101     1   101   01:20:00  99.0 node vitest worker",
		"bad line",
		"  7  1  7  00:01  0,5 sh -c x",
	].join("\n");
	assert.deepEqual(parsePs(out), [
		{ pid: 101, ppid: 1, pgid: 101, elapsedSec: 4800, cpu: 99, command: "node vitest worker" },
		{ pid: 7, ppid: 1, pgid: 7, elapsedSec: 1, cpu: 0.5, command: "sh -c x" },
	]);
});

test("groupsOf finds a shell's leftovers by group, even re-parented to pid 1", () => {
	const shellStart = NOW - 600_000; // 10 minutes ago
	const procs = [
		proc(1, 0, 1, 99_999, "launchd"),
		proc(50, 1, 50, 9_000, "pi --mode rpc"), // the thread's Pi
		proc(60, 50, 60, 9_000, "pi-lens lsp"), // a helper Pi owns: its own group, not recorded
		proc(200, 1, 200, 590, "sh -c CI=1 bunx vitest run"), // nohup'd job, parent gone
		proc(201, 200, 200, 590, "node vitest worker"),
		proc(202, 201, 300, 580, "node setsid child"), // moved to its own group, parent still in ours
	];
	const [group] = groupsOf(procs, [{ pgid: 200, startedMs: shellStart }], NOW);
	assert.deepEqual(group?.procs.map((p) => p.pid).sort(), [200, 201, 202]);
});

test("groupsOf ignores a reused pgid (processes older than the shell) and protected pids", () => {
	const procs = [proc(400, 1, 400, 86_400, "old daemon"), proc(401, 400, 400, 60, "new child")];
	const [group] = groupsOf(procs, [{ pgid: 400, startedMs: NOW - 120_000 }], NOW, new Set([401]));
	assert.deepEqual(group?.procs, []);
});

test("groupsOf: records with no process match nothing (a non-leader shell)", () => {
	const procs = [proc(500, 50, 50, 10, "bash -c from an extension")];
	const [group] = groupsOf(procs, [{ pgid: 500, startedMs: NOW - 20_000 }], NOW);
	assert.deepEqual(group?.procs, []);
});

test("planReap kills leftovers, keeps servers at turn end, kills everything on archive", () => {
	const test = { record: { pgid: 200, startedMs: 0 }, procs: [proc(200, 1, 200, 1), proc(201, 200, 200, 1)] };
	const server = { record: { pgid: 300, startedMs: 0 }, procs: [proc(300, 1, 300, 1), proc(301, 300, 300, 1)] };
	const done = { record: { pgid: 400, startedMs: 0 }, procs: [] };
	const listening = new Set([301]);

	const turnEnd = planReap([test, server, done], listening, true);
	assert.deepEqual(
		turnEnd.kill.map((p) => p.pid),
		[200, 201],
	);
	assert.deepEqual(
		turnEnd.kept.map((g) => g.record.pgid),
		[300],
	);
	assert.deepEqual(
		turnEnd.spent.map((r) => r.pgid),
		[400],
	);

	const archive = planReap([test, server, done], listening, false);
	assert.deepEqual(
		archive.kill.map((p) => p.pid),
		[200, 201, 300, 301],
	);
	assert.deepEqual(archive.kept, []);
});

test("ShellReaper: env, records, reap at turn end and on archive", async (t) => {
	const { home, cleanup } = tempHome();
	t.after(cleanup);
	const dir = join(home, "run", "shells");
	const signals: Array<[number, string | 0]> = [];
	const alive = new Set([200, 201, 300]);
	const reaper = new ShellReaper({
		dir,
		now: () => NOW,
		graceMs: 1,
		listProcesses: async () =>
			[proc(200, 1, 200, 60), proc(201, 200, 200, 60), proc(300, 1, 300, 60), proc(900, 1, 900, 3600)].filter(
				(p) => alive.has(p.pid) || p.pid === 900,
			),
		listening: async (pids) => new Set(pids.filter((p) => p === 300)),
		kill: (pid, signal) => {
			signals.push([pid, signal]);
			if (!alive.has(pid)) return false;
			if (signal === "SIGTERM" && pid !== 201) alive.delete(pid); // 201 ignores SIGTERM
			if (signal === "SIGKILL") alive.delete(pid);
			return true;
		},
	});

	const env = reaper.childEnv("helm-1", { BASH_ENV: "/user/bashenv" });
	assert.equal(readFileSync(env.BASH_ENV!, "utf8"), RECORD_SCRIPT);
	assert.equal(env.HELM_SHELLS_DIR, join(dir, "helm-1"));
	assert.equal(env.HELM_USER_BASH_ENV, "/user/bashenv");

	const shellDir = env.HELM_SHELLS_DIR!;
	mkdirSync(shellDir, { recursive: true });
	for (const pgid of [200, 300, 777]) {
		writeFileSync(join(shellDir, String(pgid)), "");
		utimesSync(join(shellDir, String(pgid)), (NOW - 120_000) / 1000, (NOW - 120_000) / 1000);
	}
	writeFileSync(join(shellDir, "not-a-pid"), "");
	assert.equal(reaper.records("helm-1").length, 3);
	assert.equal(reaper.records("helm-1", NOW - 200_000).length, 0);

	const turn = await reaper.reap("helm-1", { keepServers: true });
	assert.deepEqual(
		turn.killed.map((p) => p.pid),
		[200, 201],
	);
	assert.deepEqual(
		turn.kept.map((g) => g.record.pgid),
		[300],
	);
	assert.ok(
		signals.some(([pid, s]) => pid === 201 && s === "SIGKILL"),
		"SIGKILL after the grace",
	);
	assert.ok(!signals.some(([pid]) => pid === 300 || pid === 900), "servers and strangers untouched");
	assert.ok(!existsSync(join(shellDir, "200")) && !existsSync(join(shellDir, "777")), "done records removed");
	assert.ok(existsSync(join(shellDir, "300")), "the kept server's record stays");

	const archive = await reaper.reap("helm-1", { keepServers: false });
	assert.deepEqual(
		archive.killed.map((p) => p.pid),
		[300],
	);
	assert.ok(!existsSync(shellDir), "the thread's directory is gone after archive");
	assert.ok(!signals.some(([pid]) => pid === 900));
});

test("ShellReaper on real processes: a nohup'd job outlives its shell and is reaped", {
	skip: process.platform === "win32",
}, async (t) => {
	const { home, cleanup } = tempHome("helm-shells-");
	t.after(cleanup);
	const reaper = new ShellReaper({ dir: join(home, "run", "shells"), graceMs: 200 });
	const env = { ...process.env, ...reaper.childEnv("helm-9") };
	const marker = `helm-reap-test-${process.pid}`;
	await new Promise<void>((resolve, reject) => {
		const c = spawn("/bin/bash", ["-c", `nohup bash -c 'exec -a ${marker} sleep 60' >/dev/null 2>&1 & disown`], {
			detached: true,
			env,
			stdio: "ignore",
		});
		c.on("exit", () => resolve());
		c.on("error", reject);
	});
	assert.equal(reaper.records("helm-9").length, 1, "the shell recorded itself");
	// `ps` can take seconds on a loaded machine: poll with the shared (load-scaled) bound.
	await waitFor(async () => (await reaper.processesSince("helm-9", 0)).length > 0, 5000, {
		stepMs: 50,
		what: "the nohup'd job shows up in ps",
	});
	const { killed } = await reaper.reap("helm-9", { keepServers: true });
	assert.ok(killed.length >= 1);
	assert.deepEqual(await reaper.processesSince("helm-9", 0), []);
});
