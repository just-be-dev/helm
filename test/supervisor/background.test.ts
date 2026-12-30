import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { ownProcesses, parseProcesses, watchesHelm } from "../../src/daemon/supervisor/background.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmConfigFile, ThreadBackground } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const FAST = { tickMs: 40, graceMs: 300 };
const RESULT = /\[helm\] Background command/;

interface Setup {
	h: Harness;
	home: string;
	world: FakePiWorld;
	threadId: string;
	/** Messages that began or joined a turn of the thread. */
	got: string[];
	/** Reports the agent got. */
	reports: string[];
	start(
		command: string,
		extra?: { once?: boolean; deadlineMinutes?: number; waitingOn?: string },
	): Promise<ThreadBackground>;
	list(): ThreadBackground[];
	results(): string[];
	/** Stop helmd and start the next one on the same home. */
	restart(whileDown?: () => void | Promise<void>, options?: { bootId?: () => Promise<string> }): Promise<void>;
}

async function setup(t: TestContext, config?: HelmConfigFile): Promise<Setup> {
	const { home, cleanup } = tempHome("helm-bg-");
	const got: string[] = [];
	const reports: string[] = [];
	const world = new FakePiWorld({
		respond: ({ text, child }) => {
			if (roleOf(child) !== "thread") {
				reports.push(text);
				return "ok";
			}
			got.push(text);
			return text.startsWith("busy") ? { text: "busy done", toolSteps: 3, delayMs: 250 } : `did: ${text.slice(0, 40)}`;
		},
	});
	const open = async (bootId?: () => Promise<string>): Promise<Harness> =>
		boot(home, {
			world,
			...(config ? { config } : {}),
			plugin: { background: { ...FAST, ...(bootId ? { bootId } : {}) } },
		});
	const s: Setup = {
		h: await open(),
		home,
		world,
		threadId: "",
		got,
		reports,
		async start(command, extra = {}) {
			const c = await s.h.child("thread", s.threadId);
			const r = await c.request("background.start", { command, waitingOn: "the thing", ...extra });
			return r.background;
		},
		list: () => s.h.supervisor.thread(s.threadId).background ?? [],
		results: () => got.filter((m) => RESULT.test(m)),
		async restart(whileDown, options) {
			await s.h.close();
			await whileDown?.();
			s.h = await open(options?.bootId);
		},
	};
	t.after(async () => {
		// No command outlives its test.
		for (const b of s.threadId ? s.list() : [])
			await s.h.client.request("background.stop", { threadId: s.threadId, id: b.id }).catch(() => undefined);
		await s.h.close();
		cleanup();
	});
	await s.h.client.request("agent.create", { name: "Board", purpose: "p" });
	await waitFor(() => s.h.supervisor.thread("board-agent").state === "idle");
	const { thread } = await s.h.client.request("thread.start", { agentId: "board", name: "Fix", task: "begin" });
	s.threadId = thread.id;
	await idle(s);
	await waitFor(() => reports.some((r) => r.includes("finished")));
	return s;
}

const idle = (s: Setup) =>
	waitFor(() => s.h.supervisor.thread(s.threadId).state === "idle" && s.h.supervisor.busyThreads().length === 0);

const procOf = (s: Setup, id: string): { pid: number; startMs: number; boot: string } | undefined => {
	const file = join(s.home, "agents", "board", "background", `${s.threadId}.json`);
	const { entries } = JSON.parse(readFileSync(file, "utf8"));
	return entries.find((e: { id: string }) => e.id === id)?.proc;
};

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []);

test("a result wakes a sleeping thread once, and its report is held until then", async (t) => {
	const s = await setup(t);
	const before = s.reports.length;
	const go = join(s.home, "go");
	const b = await s.start(`echo hello; until [ -e ${go} ]; do sleep 0.05; done; exit 3`);
	await s.h.client.request("thread.send", { threadId: s.threadId, text: "note", mode: "queue" });
	await idle(s);
	assert.equal(s.list()[0]?.id, b.id);
	const tasks = await s.h.client.request("task.list", { agentId: "board" });
	assert.equal(tasks.tasks.find((x) => x.task.id === s.threadId)?.phase, "running", "its task is not finished");
	const activity = await s.h.client.request("activity.get", {});
	const mine = activity.threads.find((x) => x.threadId === s.threadId);
	assert.equal(mine?.doing, "waiting on the thing");
	assert.equal(mine?.background?.length, 1);
	// `background.start` answers once the wrapper runs, which may be before the command printed.
	const read = await waitFor(async () => {
		const r = await s.h.client.request("background.read", { threadId: s.threadId, id: b.id });
		return r.output !== "" && r;
	});
	assert.equal(read.running, true);
	assert.equal(read.output, "hello");

	writeFileSync(go, "");
	await waitFor(() => s.results().length === 1);
	await idle(s);
	assert.match(s.results()[0]!, /exit 3/);
	assert.match(s.results()[0]!, /hello/);
	assert.deepEqual(s.list(), []);
	await waitFor(() => s.reports.slice(before).some((r) => r.includes("finished")));
	await pause(200);
	assert.equal(s.results().length, 1);
	assert.ok(s.h.eventsOf("thread.background").length >= 2);
});

test("a turn that ends to wait is not reported; an answer to a message is, as still waiting", async (t) => {
	const s = await setup(t);
	const before = s.reports.length;
	await s.start("sleep 30");
	// Woken by helm's own note (another command's result), it goes back to waiting: nothing to report.
	await s.start("true", { waitingOn: "a short one" });
	await waitFor(() => s.results().length === 1);
	await idle(s);
	await pause(150);
	assert.equal(s.reports.length, before, "held");
	await s.h.client.request("thread.send", { threadId: s.threadId, text: "how is it going?" });
	await waitFor(() => s.reports.length > before);
	assert.match(s.reports.at(-1)!, /still waits/);
	assert.match(s.reports.at(-1)!, /Still waiting on: the thing/);
});

test("a result joins a running turn", async (t) => {
	const s = await setup(t);
	await s.h.client.request("thread.send", { threadId: s.threadId, text: "busy" });
	await waitFor(() => s.h.supervisor.thread(s.threadId).state === "running");
	await s.start("true");
	const turns = () =>
		s.h.eventsOf("thread.state").filter((e) => e.threadId === s.threadId && e.state === "running").length;
	const n = turns();
	await waitFor(() => s.list().length === 0);
	assert.equal(s.h.supervisor.thread(s.threadId).state, "running", "during the turn");
	await waitFor(() => s.results().length === 1);
	await idle(s);
	assert.equal(turns(), n, "no turn of its own");
	assert.equal(s.results().length, 1);
});

test("a command that ends as the turn ends gives one result", async (t) => {
	const s = await setup(t);
	const go = join(s.home, "go");
	// Ends right before the turn's end, at it, and right after it.
	for (const [i, wait] of [600, 730, 800].entries()) {
		await s.h.client.request("thread.send", { threadId: s.threadId, text: `busy ${i}` });
		await waitFor(() => s.h.supervisor.thread(s.threadId).state === "running");
		await s.start(`until [ -e ${go}${i} ]; do sleep 0.01; done`, { waitingOn: `round ${i}` });
		await pause(wait);
		writeFileSync(`${go}${i}`, "");
		await waitFor(() => s.results().length === i + 1);
		await idle(s);
		await pause(100);
		assert.equal(s.results().length, i + 1, `round ${i}`);
	}
});

test("a waiting thread holds no slot, and a result queues for one", async (t) => {
	const s = await setup(t, { limits: { maxRunningThreads: 1 } });
	const go = join(s.home, "go");
	await s.start(`until [ -e ${go} ]; do sleep 0.05; done`);
	const other = await s.h.client.request("thread.start", { agentId: "board", name: "Other", task: "busy work" });
	await waitFor(() => s.h.supervisor.thread(other.thread.id).state === "running");
	writeFileSync(go, "");
	await waitFor(() => s.h.supervisor.thread(s.threadId).queuedSince !== undefined);
	assert.equal(s.results().length, 0);
	await waitFor(() => s.results().length === 1);
	assert.notEqual(s.h.supervisor.thread(other.thread.id).state, "running");
});

test("a restart keeps the command and gives one result", async (t) => {
	const s = await setup(t);
	const go = join(s.home, "go");
	const ran = join(s.home, "ran");
	const b = await s.start(`echo x >> ${ran}; until [ -e ${go} ]; do sleep 0.05; done; echo end`);
	const pid = procOf(s, b.id)!.pid;
	await s.restart(() => assert.ok(alive(pid), "it runs without helmd"));
	await pause(200);
	assert.equal(s.list()[0]?.id, b.id);
	assert.equal(procOf(s, b.id)?.pid, pid);
	writeFileSync(go, "");
	await waitFor(() => s.results().length === 1);
	await s.restart();
	await pause(300);
	assert.equal(s.results().length, 1);
	assert.equal(lines(ran).length, 1);
});

test("a command that ended while helmd was down gives one result", async (t) => {
	const s = await setup(t);
	const go = join(s.home, "go");
	await s.start(`until [ -e ${go} ]; do sleep 0.05; done; exit 4`);
	await s.restart(async () => {
		writeFileSync(go, "");
		await pause(300);
	});
	await waitFor(() => s.results().length === 1);
	await idle(s);
	await pause(200);
	assert.equal(s.results().length, 1);
	assert.match(s.results()[0]!, /exit 4/);
});

test("a killed command is started again without a wake, and never twice at once", async (t) => {
	const s = await setup(t);
	const go = join(s.home, "go");
	const lock = join(s.home, "lock");
	const ran = join(s.home, "ran");
	const b = await s.start(
		`mkdir ${lock} || echo twice >> ${ran}; trap 'rmdir ${lock}' EXIT; echo x >> ${ran}; until [ -e ${go} ]; do sleep 0.05; done`,
	);
	await waitFor(() => lines(ran).length === 1);
	// Only the wrapper dies: what it started lives on until helmd ends it.
	process.kill(procOf(s, b.id)!.pid, "SIGKILL");
	await waitFor(() => s.list()[0]?.restarts === 1);
	await waitFor(() => lines(ran).length === 2);
	assert.deepEqual(lines(ran), ["x", "x"]);
	assert.equal(s.results().length, 0);
	writeFileSync(go, "");
	await waitFor(() => s.results().length === 1);
	assert.match(s.results()[0]!, /exit 0/);
});

test("a killed once command is reported lost, not run again", async (t) => {
	const s = await setup(t);
	const ran = join(s.home, "ran");
	const b = await s.start(`echo x >> ${ran}; sleep 30`, { once: true });
	await waitFor(() => lines(ran).length === 1);
	process.kill(-procOf(s, b.id)!.pid, "SIGKILL");
	await waitFor(() => s.results().length === 1);
	assert.match(s.results()[0]!, /was lost.*once/s);
	await pause(200);
	assert.deepEqual(lines(ran), ["x"]);
});

test("after a reboot a reused pid is not taken for the command, nor killed", async (t) => {
	const s = await setup(t);
	const ran = join(s.home, "ran");
	const b = await s.start(`echo x >> ${ran}; sleep 30`);
	await waitFor(() => lines(ran).length === 1);
	const first = procOf(s, b.id)!;
	const stranger = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
	t.after(() => stranger.kill("SIGKILL"));
	await s.restart(
		() => {
			process.kill(-first.pid, "SIGKILL");
			const file = join(s.home, "agents", "board", "background", `${s.threadId}.json`);
			writeFileSync(file, readFileSync(file, "utf8").replaceAll(`"pid": ${first.pid}`, `"pid": ${stranger.pid}`));
			assert.equal(procOf(s, b.id)?.pid, stranger.pid);
		},
		{ bootId: async () => "the-next-boot" },
	);
	await waitFor(() => lines(ran).length === 2);
	assert.equal(stranger.exitCode ?? stranger.signalCode, null, "the stranger lives");
	assert.equal(s.list()[0]?.restarts, 1);
	assert.equal(s.results().length, 0);
});

test("Stop waiting ends the whole tree and wakes the thread to go on", async (t) => {
	const s = await setup(t);
	const pids = join(s.home, "pids");
	const b = await s.start(
		`trap '' TERM; (trap '' TERM; sleep 31) & echo $! >> ${pids}; echo $$ >> ${pids}; wait; sleep 32`,
	);
	await waitFor(() => lines(pids).length === 2);
	assert.deepEqual(await s.h.client.request("background.stop", { threadId: s.threadId, id: b.id }), {
		threadId: s.threadId,
		id: b.id,
		stopped: true,
	});
	for (const pid of [procOf(s, b.id)?.pid, ...lines(pids).map(Number)]) assert.ok(pid && !alive(pid), `${pid} is gone`);
	await waitFor(() => s.results().length === 1);
	assert.match(s.results()[0]!, /the user said to stop waiting on the thing.*go on without it/);
	const again = await s.h.client.request("background.stop", { threadId: s.threadId, id: b.id });
	assert.equal(again.stopped, false);
});

test("the thread's own background_stop is silent", async (t) => {
	const s = await setup(t);
	const b = await s.start("sleep 30");
	const c = await s.h.child("thread", s.threadId);
	assert.equal((await c.request("background.stop", { id: b.id })).stopped, true);
	assert.deepEqual(s.list(), []);
	await pause(200);
	assert.equal(s.results().length, 0);
});

test("the normal Stop is not undone by a result, which comes with the next turn", async (t) => {
	const s = await setup(t);
	const go = join(s.home, "go");
	await s.start(`until [ -e ${go} ]; do sleep 0.05; done`);
	await s.h.client.request("thread.send", { threadId: s.threadId, text: "busy" });
	await waitFor(() => s.h.supervisor.thread(s.threadId).state === "running");
	await s.h.client.request("thread.stop", { threadId: s.threadId });
	assert.equal(s.list().length, 1, "it goes on");
	writeFileSync(go, "");
	await waitFor(() => s.list().length === 0);
	await pause(200);
	assert.equal(s.h.supervisor.thread(s.threadId).state, "stopped");
	await s.restart();
	await pause(200);
	assert.equal(s.h.supervisor.thread(s.threadId).state, "stopped", "nor by a restart");
	assert.equal(s.results().length, 0);
	await s.h.client.request("thread.send", { threadId: s.threadId, text: "go on" });
	await waitFor(() => s.results().length === 1);
});

test("a result steered into a turn that is then stopped does not wake the thread", async (t) => {
	const s = await setup(t);
	await s.h.client.request("thread.send", { threadId: s.threadId, text: "busy" });
	await waitFor(() => s.h.supervisor.thread(s.threadId).state === "running");
	await s.start("true");
	await waitFor(() => s.list().length === 0);
	await s.h.client.request("thread.stop", { threadId: s.threadId });
	await pause(300);
	assert.equal(s.h.supervisor.thread(s.threadId).state, "stopped");
});

test("the deadline ends the command and tells the thread", async (t) => {
	const s = await setup(t);
	const b = await s.start("echo so far; sleep 30", { deadlineMinutes: 0.005 });
	const pid = procOf(s, b.id)!.pid;
	await waitFor(() => s.results().length === 1);
	assert.match(s.results()[0]!, /deadline passed.*so far/s);
	assert.ok(!alive(pid));
});

test("helmd dies after it noted the end but before it killed the command: the next one kills it", async (t) => {
	const s = await setup(t);
	const b = await s.start("sleep 30");
	const { pid } = procOf(s, b.id)!;
	await s.restart(() => {
		const file = join(s.home, "agents", "board", "background", `${s.threadId}.json`);
		const { entries } = JSON.parse(readFileSync(file, "utf8"));
		entries[0].ended = { kind: "deadline", at: Date.now() };
		writeFileSync(file, JSON.stringify({ entries }));
		assert.ok(alive(pid));
	});
	await waitFor(() => s.results().length === 1);
	assert.ok(!alive(pid));
	assert.match(s.results()[0]!, /deadline passed/);
});

test("limits: three per thread, quick loops, watching Helm, and whose thread", async (t) => {
	const s = await setup(t);
	for (let i = 0; i < 3; i++) await s.start("sleep 30");
	await assert.rejects(s.start("sleep 30"), /3 background commands already run/);
	for (const b of s.list()) await (await s.h.child("thread", s.threadId)).request("background.stop", { id: b.id });
	for (let i = 0; i < 3; i++) {
		await s.start("true");
		await waitFor(() => s.list().length === 0);
	}
	await assert.rejects(s.start("sleep 30"), /each ended within a minute/);
	await assert.rejects(s.start("while true; do helm threads; sleep 5; done"), /do not watch other threads/);
	await assert.rejects(s.start("true", { deadlineMinutes: 181 }), /at most 180/);
	const agent = await s.h.child("agent", "board-agent");
	await assert.rejects(
		agent.request("background.start", { threadId: s.threadId, command: "true", waitingOn: "x" }),
		/own thread/,
	);
	assert.equal(watchesHelm("helm tasks"), false);
	assert.equal(watchesHelm("gh pr checks 3 --watch"), false);
});

test("an agent's own command wakes it with the plain result", async (t) => {
	const s = await setup(t);
	const agent = await s.h.child("agent", "board-agent");
	await agent.request("background.start", { command: "echo deployed", waitingOn: "the deploy" });
	await waitFor(() => s.reports.some((r) => RESULT.test(r)));
	const mine = s.reports.filter((r) => RESULT.test(r));
	assert.equal(mine.length, 1);
	assert.match(mine[0]!, /deployed/);
});

test("archiving ends the commands before the worktree goes", async (t) => {
	const s = await setup(t);
	const b = await s.start("sleep 30");
	const pid = procOf(s, b.id)!.pid;
	const { thread } = await s.h.client.request("thread.archive", { threadId: s.threadId });
	assert.ok(!alive(pid));
	assert.equal(thread.background, undefined);
	assert.ok(!existsSync(join(s.home, "run", "background", b.id)));
	await pause(200);
	assert.equal(s.results().length, 0);
	s.threadId = "";
});

test("a result saved but not cleared when helmd died is not sent twice, nor one the session has", async (t) => {
	const s = await setup(t);
	const file = () => join(s.home, "agents", "board", "background", `${s.threadId}.json`);
	const pending = () => join(s.home, "agents", "board", "pending", `${s.threadId}.json`);
	const b = await s.start("sleep 30");
	const ended = (entries: Array<Record<string, unknown>>) =>
		entries.map((e) => (e.id === b.id ? { ...e, ended: { kind: "exit", exitCode: 0, at: Date.now() } } : e));
	const text = `[helm] Background command ${b.id} (waiting on: the thing) ended: exit 0.`;
	const delivery = { text, mode: "steer", source: "system", background: [b.id], time: new Date().toISOString() };
	await s.restart(() => {
		process.kill(-procOf(s, b.id)!.pid, "SIGKILL");
		const { entries } = JSON.parse(readFileSync(file(), "utf8"));
		writeFileSync(file(), JSON.stringify({ entries: ended(entries) }));
		mkdirSync(dirname(pending()), { recursive: true });
		writeFileSync(pending(), JSON.stringify({ inbox: [], deferred: [], reports: [], inflight: [delivery] }));
	});
	await waitFor(() => s.results().length === 1);
	await idle(s);
	await pause(200);
	assert.equal(s.results().length, 1);
	assert.deepEqual(s.list(), []);

	const { sessionFile } = s.h.supervisor.thread(s.threadId);
	await s.restart(() => {
		mkdirSync(dirname(sessionFile), { recursive: true });
		writeFileSync(sessionFile, `${JSON.stringify({ type: "message", message: { role: "user", content: text } })}\n`);
		mkdirSync(dirname(pending()), { recursive: true });
		writeFileSync(pending(), JSON.stringify({ inbox: [], deferred: [], reports: [], inflight: [delivery] }));
	});
	await pause(300);
	assert.equal(s.results().length, 1);
});

test("process identity: only the group that is still the command's", () => {
	const rows = parseProcesses(
		[
			"  100     1   100 Ss   Tue Mar  3 10:00:00 2026",
			"  101   100   100 S    Tue Mar  3 10:00:01 2026",
			"  102   101   102 S    Tue Mar  3 10:00:02 2026",
			"  103   100   100 Z    Tue Mar  3 10:00:02 2026",
			"  200     1   200 S    Tue Mar  3 10:00:02 2026",
		].join("\n"),
	);
	const at = Date.UTC(2026, 2, 3, 10, 0, 0);
	const pids = (startMs: number, r = rows, endedAt?: number) =>
		ownProcesses(r, { pid: 100, startMs }, endedAt).map((p) => p.pid);
	assert.deepEqual(pids(at).sort(), [100, 101, 102]);
	assert.deepEqual(pids(at - 60_000), [], "the pid is another process now");
	const orphans = rows.filter((p) => p.pid !== 100);
	assert.deepEqual(pids(at, orphans).sort(), [101, 102]);
	assert.deepEqual(pids(at - 60_000, orphans, at - 30_000), [], "a later group with the same number");
});
