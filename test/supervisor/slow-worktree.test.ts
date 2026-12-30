/**
 * Threads whose worktree takes long to make (docs/DESIGN.md "Starting a thread"): `thread.start`
 * answers first, and a stop, an archive, a failure or a restart meanwhile leaves one thread and no
 * leftovers. The slow step is a real one: a `post-checkout` hook that waits for a file.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pendingDir } from "../../src/daemon/supervisor/pending.ts";
import { runGroup } from "../../src/daemon/supervisor/run-group.ts";
import { leftBehind } from "../../src/daemon/supervisor/thread-worktree.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { git, makeRepo, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

describe("a worktree that takes long to make", () => {
	let home: string;
	let cleanup: () => void;
	let repo: string;
	let h: Harness | undefined;
	/** Texts the thread's Pi got, one entry per run. */
	let runs: string[];

	const go = () => writeFileSync(join(home, "go"), "");
	const hook = (body: string) =>
		writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	/** Times git got as far as the hook. */
	const makes = () => (existsSync(join(home, "log")) ? readFileSync(join(home, "log"), "utf8").trim().split("\n") : []);
	const alive = (pid: string) => {
		try {
			process.kill(Number(pid), 0);
			return true;
		} catch {
			return false;
		}
	};
	const world = () =>
		new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) !== "thread") return "ok";
				runs.push(text);
				return "done";
			},
		});
	const start = (name = "Fix", extra: { startId?: string } = {}) =>
		h!.client.request("thread.start", { agentId: "board", name, task: "the task", ...extra }, { timeoutMs: 2000 });
	const branch = (name: string) => git(repo, "branch", "--list", name);
	const thread = (id: string) => h!.supervisor.thread(id);

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-slow-"));
		runs = [];
		repo = makeRepo(join(home, "proj"));
		hook(`echo $$ >> '${home}/log'\nwhile [ ! -f '${home}/go' ]; do sleep 0.05; done`);
		h = await boot(home, { world: world() });
		await h.client.request("agent.create", { name: "Board", purpose: "p", projectDir: repo, firstMessage: "hi" });
	});
	afterEach(async () => {
		go();
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("thread.start answers before it is made; the thread runs once, with what came meanwhile", async () => {
		const { thread: t, delivery } = await start();
		assert.equal(delivery, "waiting");
		assert.ok(t.worktreePending);
		await waitFor(() => makes().length === 1);
		const { threads } = await h!.client.request("activity.get", {});
		assert.equal(threads.find((a) => a.threadId === t.id)?.doing, "making its worktree");
		const { worktrees } = await h!.client.request("worktree.list", { includeRemoved: true });
		assert.equal(worktrees[0]?.removable, false);
		const sent = await h!.client.request("thread.send", { threadId: t.id, text: "also this" });
		assert.equal(sent.delivery, "waiting");
		assert.deepEqual(runs, []);
		go();
		await waitFor(() => thread(t.id).lastTurnAt !== undefined && thread(t.id).state === "idle");
		assert.equal(thread(t.id).worktreePending, undefined);
		assert.equal(runs.length, 1);
		assert.match(runs[0]!, /the task[\s\S]*also this/);
		assert.equal(h!.ctx.store.listThreads({ role: "thread" }).length, 1);
		assert.equal(makes().length, 1);
	});

	it("the same startId gives the same thread, also at once; the same name gives another worktree", async () => {
		const [a, b] = await Promise.all([start("Fix", { startId: "s1" }), start("Fix", { startId: "s1" })]);
		assert.equal(a.thread.id, b.thread.id);
		assert.equal((await start("Fix", { startId: "s1" })).thread.id, a.thread.id);
		const other = await start("Fix", { startId: "s2" });
		assert.notEqual(other.thread.id, a.thread.id);
		assert.notEqual(other.thread.worktree?.path, a.thread.worktree?.path);
		assert.notEqual(other.thread.worktree?.branch, a.thread.worktree?.branch);
		go();
		await waitFor(() => runs.length === 2);
	});

	it("a failure becomes a failed thread its agent is told about; a message tries again", async () => {
		hook("echo no space left >&2; exit 1");
		const { thread: t } = await start();
		await waitFor(() => thread(t.id).state === "error");
		assert.match(thread(t.id).error ?? "", /could not create a worktree: .*no space left/s);
		const report = await h!.event("agent.message", (e) => e.source === "report" && e.text.includes(t.id));
		assert.match(report.text, /no space left/);
		assert.equal(existsSync(t.worktree!.path), false);
		assert.equal(branch(t.worktree!.branch), "");
		assert.deepEqual(runs, []);

		hook("exit 0");
		await h!.client.request("thread.send", { threadId: t.id, text: "try again" });
		await waitFor(() => runs.length === 1);
		assert.match(runs[0]!, /the task[\s\S]*try again/);
		assert.equal(thread(t.id).error, undefined);
	});

	it("a stop ends git and removes what it made; the next message makes it again", async () => {
		const { thread: t } = await start();
		await waitFor(() => makes().length === 1);
		const { thread: stopped } = await h!.client.request("thread.stop", { threadId: t.id });
		assert.equal(stopped.state, "stopped");
		await waitFor(() => !alive(makes()[0]!) && !existsSync(t.worktree!.path) && branch(t.worktree!.branch) === "");
		assert.equal(thread(t.id).state, "stopped");
		assert.deepEqual(runs, []);
		go();
		await h!.client.request("thread.send", { threadId: t.id, text: "go on" });
		await waitFor(() => runs.length === 1);
		assert.match(runs[0]!, /the task[\s\S]*go on/);
	});

	it("an archive meanwhile leaves no worktree, branch or run; helm open is refused", async () => {
		const { thread: t } = await start();
		await waitFor(() => makes().length === 1);
		await assert.rejects(
			h!.client.request("thread.release", { threadId: t.id, heldBy: "test" }),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
		const { thread: archived } = await h!.client.request("thread.archive", { threadId: t.id, removeWorktree: true });
		assert.equal(archived.state, "archived");
		await waitFor(() => !existsSync(t.worktree!.path) && branch(t.worktree!.branch) === "");
		go();
		// The repository is free for the next thread.
		const next = await start("Next");
		await waitFor(() => runs.length === 1);
		assert.equal(thread(next.thread.id).state === "error", false);
		assert.equal(thread(t.id).state, "archived");
	});

	it("a pause meanwhile holds the first run until the resume", async () => {
		const { thread: t } = await start();
		await waitFor(() => makes().length === 1);
		await h!.client.request("thread.pause", { threadId: t.id });
		go();
		await waitFor(() => thread(t.id).worktreePending === undefined);
		assert.equal(thread(t.id).state, "paused");
		assert.deepEqual(runs, []);
		await h!.client.request("thread.resume", { threadId: t.id });
		await waitFor(() => runs.length === 1);
	});

	it("a restart meanwhile makes it again: one thread, one run", async () => {
		const { thread: t } = await start();
		await waitFor(() => makes().length === 1);
		await h!.close();
		// Killed, it may take a moment to leave the process table. Left running, it would wait for `go` forever.
		await waitFor(() => !alive(makes()[0]!), 3000, { what: "helmd took its git along" });
		h = await boot(home, { world: world() });
		await waitFor(() => makes().length === 2);
		go();
		await waitFor(() => runs.length === 1);
		assert.equal(h.ctx.store.listThreads({ role: "thread" }).length, 1);
		assert.equal(git(t.worktree!.path, "branch", "--show-current"), t.worktree!.branch);
	});

	it("after helmd was killed, the git it left running is ended, and a task not yet queued is not lost", async () => {
		const { thread: t } = await start();
		await waitFor(() => makes().length === 1);
		await h!.close();
		const { path, branch: name } = t.worktree!;
		rmSync(path, { recursive: true, force: true });
		git(repo, "worktree", "prune", "--expire=now");
		if (branch(name)) git(repo, "branch", "-D", name);
		const orphan = runGroup("git", ["worktree", "add", "-b", name, "--", path, "main"], {
			cwd: repo,
			timeoutMs: 60_000,
		}).then(
			() => "made",
			() => "killed",
		);
		await waitFor(() => makes().length === 2);
		rmSync(pendingDir(h!.ctx.store, "board"), { recursive: true, force: true });
		h = await boot(home, { world: world() });
		assert.equal(await orphan, "killed");
		go();
		await waitFor(() => runs.length === 1);
		assert.match(runs[0]!, /the task/);
	});
});

describe("leftBehind", () => {
	it("finds the group leaders that make this worktree, and nothing else", () => {
		const path = "/h/worktrees/a/fix";
		const ps = [
			`  10    10 git worktree add -b helm/a/fix -- ${path} main`,
			`  11    10 git worktree add -b helm/a/fix -- ${path} main`,
			`  20    20 git worktree add -b helm/a/fix-2 -- ${path}-2 main`,
			`  30    30 /usr/bin/perl -e ... /repo/node_modules ${path}/.node_modules.helm-seed-1-2 2000`,
			`  40    40 vim ${path}/README.md`,
		].join("\n");
		assert.deepEqual(leftBehind(ps, path), [10, 30]);
	});
});
