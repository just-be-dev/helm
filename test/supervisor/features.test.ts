/**
 * Digests, schedules, worktrees, routing corrections, and captain updates.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { nextDue, validateSpec } from "../../src/daemon/supervisor/schedule-time.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

function makeRepo(dir: string): void {
	mkdirSync(join(dir, "app"), { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	writeFileSync(join(dir, "app", "README.md"), "hi\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
}

describe("schedule times", () => {
	it("computes interval, daily, and once times without catching up", () => {
		const created = new Date("2026-01-01T00:00:00Z");
		const interval = validateSpec({ kind: "interval", everyMinutes: 60 });
		assert.equal(nextDue(interval, created, created)?.toISOString(), "2026-01-01T01:00:00.000Z");
		// Far in the future: the next slot after now, not a backlog.
		const later = new Date("2026-01-03T05:30:00Z");
		assert.equal(nextDue(interval, later, created)?.toISOString(), "2026-01-03T06:00:00.000Z");

		const daily = validateSpec({ kind: "daily", time: "09:30", days: ["mon"] });
		const from = new Date(2026, 0, 1, 12, 0); // Thursday, local
		const next = nextDue(daily, from, from);
		assert.equal(next?.getDay(), 1);
		assert.equal(next?.getHours(), 9);
		assert.equal(next?.getMinutes(), 30);
		assert.ok((next?.getTime() ?? 0) - from.getTime() < 6 * 24 * 3600 * 1000);

		const once = validateSpec({ kind: "once", at: "2026-01-01T10:00:00Z" });
		assert.equal(nextDue(once, new Date("2026-01-01T11:00:00Z"), created), undefined);
		assert.throws(() => validateSpec({ kind: "daily", time: "25:00" }));
		assert.throws(() => validateSpec({ kind: "interval", everyMinutes: 0 }));
		assert.throws(() => validateSpec({ kind: "weekly" }));
	});
});

describe("supervisor: digests, schedules, worktrees, routing", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-sx-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("sets digests, tracks needs-you, renders DIGEST.md, and flags needs-you changes in captain.reply", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const captain = await h.child("captain", "board-captain");
		const set = await captain.request("digest.set", {
			digest: { headline: "Restyle in progress", inProgress: [{ text: "Inspector" }] },
		});
		assert.equal(set.digest.headline, "Restyle in progress");
		// In progress is derived from the captain's active tasks (none yet), not written by it.
		assert.deepEqual(set.digest.inProgress, []);
		const changed = await h.event("digest.changed", (e) => e.captainId === "board");
		assert.equal(changed.needsYouChanged, false);

		// A needs-you item added during a captain turn shows up in captain.reply.
		world.respond = async ({ text }) => {
			if (text === "need") await captain.request("digest.needsYou", { add: { text: "Merge #41?", id: "merge-41" } });
			return `ok ${text}`;
		};
		const sent = await h.client.request("captain.send", { captainId: "board", text: "need" });
		const reply = await h.event("captain.reply", (e) => e.inReplyTo === sent.messageId);
		assert.equal(reply.needsYouChanged, true);
		assert.equal(reply.inReplyToUser, true);

		const got = await h.client.request("digest.get", { captainId: "board" });
		assert.match(got.markdown, /## Needs you\n\n- Merge #41\?/);
		await waitFor(() => readFileSync(join(home, "DIGEST.md"), "utf8").includes("Merge #41?"));
		const global = await h.client.request("digest.get", {});
		assert.equal(global.captains.length, 1);
		assert.match(global.markdown, /1 captain · 0 running · 1 needs you/);

		const resolved = await h.client.request("digest.needsYou", { captainId: "board", resolve: "merge-41" });
		assert.equal(resolved.digest.needsYou.length, 0);
		assert.equal(resolved.digest.done.length, 0, "a resolved item does not go to done");
		await assert.rejects(
			h.client.request("digest.needsYou", { captainId: "board", resolve: "nope" }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
		await assert.rejects(
			h.client.request("digest.set", { captainId: "board", digest: { headline: 3 } as never }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
	});

	it("fires schedules, persists their times, and fires a missed run only once after a restart", async () => {
		let now = new Date("2026-03-02T08:00:00Z");
		const world = new FakePiWorld();
		h = await boot(home, { world, plugin: { now: () => now, schedulerTickMs: 20 } });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		const captain = await h.child("captain", "board-captain");
		const { schedule } = await captain.request("schedule.set", {
			task: "Check CI",
			spec: { kind: "interval", everyMinutes: 30 },
		});
		assert.equal(schedule.nextRunAt, "2026-03-02T08:30:00.000Z");
		assert.equal((await h.client.request("schedule.list", { captainId: "board" })).schedules.length, 1);
		now = new Date("2026-03-02T08:31:00Z");
		await h.scheduler.tick();
		const fired = await h.event("schedule.fired");
		assert.equal(fired.schedule.id, schedule.id);
		const msg = await h.event("captain.message", (e) => e.source === "schedule");
		assert.match(msg.text, /Scheduled task .*: Check CI/);
		const stored = JSON.parse(readFileSync(join(home, "captains", "board", "schedules.json"), "utf8"));
		assert.equal(stored[0].lastRunAt, "2026-03-02T08:31:00.000Z");
		assert.equal(stored[0].nextRunAt, "2026-03-02T09:00:00.000Z");
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		await h.close();

		// helmd was down for a day: one run, not 48.
		now = new Date("2026-03-03T09:10:00Z");
		h = await boot(home, { world: new FakePiWorld(), plugin: { now: () => now, schedulerTickMs: 20 } });
		await h.event("schedule.fired");
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(
			h.eventsOf("schedule.fired").filter((e) => e.seq > (h?.eventsOf("daemon.started").at(-1)?.seq ?? 0)).length,
			1,
		);
		const after = (await h.client.request("schedule.list", { captainId: "board" })).schedules[0];
		assert.equal(after?.nextRunAt, "2026-03-03T09:30:00.000Z");
		assert.equal((await h.client.request("schedule.cancel", { scheduleId: schedule.id })).cancelled, true);
		assert.equal((await h.client.request("schedule.list", {})).schedules.length, 0);
	});

	it("runs crew of a git project in its own worktree and branch, and keeps it on archive", async () => {
		const repo = join(home, "proj");
		makeRepo(repo);
		h = await boot(home);
		await h.client.request("captain.create", {
			name: "Board",
			purpose: "p",
			projectDir: join(repo, "app"),
			firstMessage: "hi",
		});
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Fix E2E", task: "t" });
		assert.equal(thread.worktree?.branch, "helm/board/fix-e2e");
		assert.equal(thread.worktree?.baseBranch, "main");
		assert.equal(thread.worktree?.path, join(home, "worktrees", "board", "fix-e2e"));
		assert.equal(thread.cwd, join(home, "worktrees", "board", "fix-e2e", "app"));
		assert.ok(existsSync(join(thread.cwd, "README.md")));
		assert.equal(git(thread.worktree?.path ?? "", "branch", "--show-current"), "helm/board/fix-e2e");

		// A second thread with the same name gets its own branch.
		const second = await h.client.request("thread.start", { captainId: "board", name: "Fix E2E", task: "t" });
		assert.equal(second.thread.worktree?.branch, "helm/board/fix-e2e-2");
		const plain = await h.client.request("thread.start", {
			captainId: "board",
			name: "Plain",
			task: "t",
			worktree: false,
		});
		assert.equal(plain.thread.worktree, undefined);
		assert.equal(plain.thread.cwd, join(repo, "app"));

		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		await h.client.request("thread.archive", { threadId: thread.id });
		assert.ok(existsSync(thread.worktree?.path ?? ""), "kept on archive");
		await waitFor(() => h?.supervisor.thread(second.thread.id).state === "idle");
		writeFileSync(join(second.thread.cwd, "dirty.txt"), "x");
		await assert.rejects(
			h.client.request("thread.archive", { threadId: second.thread.id, removeWorktree: true }),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
		git(second.thread.worktree?.path ?? "", "add", ".");
		git(second.thread.worktree?.path ?? "", "commit", "-q", "-m", "work");
		const archived = await h.client.request("thread.archive", { threadId: second.thread.id, removeWorktree: true });
		assert.equal(archived.thread.state, "archived");
		assert.equal(existsSync(second.thread.worktree?.path ?? ""), false);
		assert.match(git(repo, "branch", "--list", "helm/board/fix-e2e-2"), /fix-e2e-2/, "branch kept");

		// Not a git project: crew runs in the project directory.
		const plainDir = join(home, "plain");
		mkdirSync(plainDir);
		await h.client.request("captain.create", { name: "Docs", purpose: "p", projectDir: plainDir, firstMessage: "hi" });
		const docs = await h.client.request("thread.start", { captainId: "docs", name: "Write", task: "t" });
		assert.equal(docs.thread.cwd, plainDir);
		assert.equal(docs.thread.worktree, undefined);
	});

	it("worktree.list and worktree.remove: only finished worktrees go, never forced, branches only when merged", async () => {
		const repo = join(home, "proj");
		makeRepo(repo);
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo, firstMessage: "hi" });
		const start = async (name: string) =>
			(await h!.client.request("thread.start", { captainId: "board", name, task: "t" })).thread;
		const nothing = await start("Nothing"); // no commits: its branch is trivially merged
		const work = await start("Work"); // a commit not yet merged
		const dirty = await start("Dirty"); // an untracked file
		for (const t of [nothing, work, dirty]) await waitFor(() => h?.supervisor.thread(t.id).state === "idle");
		writeFileSync(join(work.cwd, "feature.txt"), "x");
		git(work.cwd, "add", ".");
		git(work.cwd, "commit", "-q", "-m", "feature");
		writeFileSync(join(dirty.cwd, "scratch.txt"), "x");
		const list = async () =>
			Object.fromEntries(
				(await h!.client.request("worktree.list", { captainId: "board" })).worktrees.map((w) => [w.threadId, w]),
			);
		let wts = await list();
		assert.deepEqual(
			[wts[nothing.id]?.removable, wts[work.id]?.removable, wts[dirty.id]?.removable],
			[true, false, false],
		);
		assert.equal(wts[work.id]?.merged, false);
		assert.equal(wts[dirty.id]?.dirty, true);
		assert.match(wts[dirty.id]?.note ?? "", /\(\?\? scratch\.txt\); commit, move or delete them/u, "names the files");
		assert.match(wts[nothing.id]?.note ?? "", /will be archived/u);

		// Not finished: refused, and nothing changes.
		for (const t of [work, dirty]) {
			await assert.rejects(
				h.client.request("worktree.remove", { threadId: t.id }),
				(e: HelmError) => e.code === ErrorCode.InvalidState,
			);
			assert.ok(existsSync(t.worktree!.path));
		}
		await h.client.request("thread.archive", { threadId: dirty.id });
		await assert.rejects(h.client.request("worktree.remove", { threadId: dirty.id }), /uncommitted or untracked/u);
		assert.ok(existsSync(join(dirty.cwd, "scratch.txt")), "untracked work survives");

		// Finished and merged: archived, removed, branch deleted.
		const r1 = await h.client.request("worktree.remove", { threadId: nothing.id });
		assert.deepEqual([r1.archived, r1.removed, r1.branchDeleted], [true, true, true]);
		assert.equal(h.supervisor.thread(nothing.id).state, "archived");
		assert.equal(existsSync(nothing.worktree!.path), false);
		assert.equal(git(repo, "branch", "--list", nothing.worktree!.branch), "");

		// Archived but not merged: the worktree goes, the branch stays.
		await h.client.request("thread.archive", { threadId: work.id });
		const r2 = await h.client.request("worktree.remove", { threadId: work.id });
		assert.deepEqual([r2.removed, r2.branchDeleted], [true, false]);
		assert.match(git(repo, "branch", "--list", work.worktree!.branch), /work/u);
		wts = await list();
		assert.equal(wts[work.id], undefined, "a removed worktree with an unmerged branch is not listed by default");
		// Once merged, the leftover branch can go too.
		git(repo, "merge", "-q", "--no-edit", work.worktree!.branch);
		wts = await list();
		assert.equal(wts[work.id]?.removable, true);
		const r3 = await h.client.request("worktree.remove", { threadId: work.id });
		assert.deepEqual([r3.removed, r3.branchDeleted], [false, true]);
		assert.equal(git(repo, "branch", "--list", work.worktree!.branch), "");
	});

	it("crew_start with a cwd in the project still gets a worktree, working in that place of it", async () => {
		const repo = join(home, "proj");
		makeRepo(repo);
		mkdirSync(join(repo, "app", "src"));
		writeFileSync(join(repo, "app", "src", "x.ts"), "x\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "src");
		const elsewhere = join(home, "elsewhere");
		mkdirSync(elsewhere);
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });

		const inside = await h.client.request("thread.start", {
			captainId: "board",
			name: "Src",
			task: "t",
			cwd: join(repo, "app", "src"),
		});
		assert.equal(inside.thread.worktree?.branch, "helm/board/src");
		assert.equal(inside.thread.cwd, join(home, "worktrees", "board", "src", "app", "src"));
		assert.ok(existsSync(join(inside.thread.cwd, "x.ts")));

		// A directory outside the project is used as given.
		const outside = await h.client.request("thread.start", {
			captainId: "board",
			name: "Out",
			task: "t",
			cwd: elsewhere,
		});
		assert.equal(outside.thread.worktree, undefined);
		assert.equal(outside.thread.cwd, elsewhere);
		await assert.rejects(
			h.client.request("thread.start", { captainId: "board", name: "Bad", task: "t", cwd: elsewhere, worktree: true }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		// worktree: false is the explicit way into the user's checkout.
		const direct = await h.client.request("thread.start", {
			captainId: "board",
			name: "Direct",
			task: "t",
			cwd: join(repo, "app"),
			worktree: false,
		});
		assert.equal(direct.thread.worktree, undefined);
		assert.equal(direct.thread.cwd, join(repo, "app"));
		for (const t of [inside, outside, direct]) await waitFor(() => h?.supervisor.thread(t.thread.id).state === "idle");
	});

	it("routing.correct records the correction and resends the message", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.client.request("captain.create", { name: "Warp", purpose: "q", firstMessage: "hi" });
		await h.client.request("routing.log", {
			record: { messageId: "u1", text: "fix the flaky test", step: "classifier", target: "board" },
		});
		const result = await h.client.request("routing.correct", { toCaptainId: "warp" });
		assert.equal(result.record.fromCaptainId, "board");
		assert.equal(result.record.toCaptainId, "warp");
		assert.equal(result.record.messageId, "u1");
		assert.equal(result.send?.captainId, "warp");
		assert.equal(result.send?.messageId, "u1");
		const reply = await h.event("captain.reply", (e) => e.captainId === "warp" && e.inReplyTo === "u1");
		assert.equal(reply.inReplyToUser, true);
		const recent = await h.client.request("routing.recent", { kind: "correction" });
		assert.equal(recent.records.length, 1);
		await assert.rejects(
			h.client.request("routing.correct", { messageId: "nope", toCaptainId: "warp" }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
	});

	it("captain.update restarts the captain's process for a new model", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		assert.equal(h.supervisor.hasProcess("board-captain"), true);
		const updated = await h.client.request("captain.update", {
			captainId: "board",
			patch: { model: { provider: "anthropic", id: "claude-haiku-4-5" }, alias: "bd", purpose: "new purpose" },
		});
		assert.equal(updated.captain.alias, "bd");
		await waitFor(() => !h?.supervisor.hasProcess("board-captain"));
		await h.client.request("captain.send", { captainId: "board", text: "hello" });
		assert.equal(world.children.at(-1)?.options.model?.id, "claude-haiku-4-5");
		const cleared = await h.client.request("captain.update", { captainId: "board", patch: { alias: null } });
		assert.equal(cleared.captain.alias, undefined);
		await assert.rejects(
			h.client.request("captain.update", { captainId: "board", patch: { thinking: "lots" as never } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
	});

	it("captain.update: thinking restarts the captain, crew models apply to new crew, limits are checked and can be reset", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const updated = await h.client.request("captain.update", {
			captainId: "board",
			patch: {
				thinking: "low",
				crewModels: { coding: { provider: "anthropic", id: "claude-sonnet-5-5" } },
				limits: { maxCrew: 1 },
			},
		});
		assert.equal(updated.captain.crewModels.coding.id, "claude-sonnet-5-5");
		assert.equal(updated.captain.crewModels.trivial.id, "claude-haiku-5-5", "other kinds keep their model");
		await waitFor(() => !h?.supervisor.hasProcess("board-captain"));
		await h.client.request("captain.send", { captainId: "board", text: "hello" });
		assert.equal(world.children.at(-1)?.options.thinking, "low");
		const crew = await h.client.request("thread.start", {
			captainId: "board",
			name: "t",
			task: "x",
			kind: "coding",
			worktree: false,
		});
		assert.equal(crew.thread.model.id, "claude-sonnet-5-5");
		await assert.rejects(
			h.client.request("thread.start", { captainId: "board", name: "t2", task: "x", worktree: false }),
			(e: HelmError) => e.code === ErrorCode.LimitReached,
		);
		for (const maxCrew of [0, 1.5, -1]) {
			await assert.rejects(
				h.client.request("captain.update", { captainId: "board", patch: { limits: { maxCrew } } }),
				(e: HelmError) => e.code === ErrorCode.InvalidParams && /at least 1/u.test(e.message),
			);
		}
		const reset = await h.client.request("captain.update", { captainId: "board", patch: { limits: null } });
		assert.equal(reset.captain.limits, undefined);
	});

	it("a project directory may start with ~/ (Dispatch and CLI pass what the user typed)", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		mkdirSync(join(home, "user", "code"), { recursive: true });
		const realHome = process.env.HOME;
		process.env.HOME = join(home, "user"); // os.homedir() reads HOME: never the real one in a test
		let captain: Awaited<ReturnType<typeof h.client.request<"captain.create">>>["captain"];
		try {
			({ captain } = await h.client.request("captain.create", { name: "Home", purpose: "p", projectDir: "~/code" }));
		} finally {
			process.env.HOME = realHome;
		}
		assert.equal(captain.projectDir, join(home, "user", "code"));
		// A relative path needs a projects root (here: none, the home has no ~/Code).
		mkdirSync(join(home, "empty-home"));
		process.env.HOME = join(home, "empty-home");
		try {
			await assert.rejects(
				h.client.request("captain.update", { captainId: captain.id, patch: { projectDir: "relative/x" } }),
				/no projects root/u,
			);
		} finally {
			process.env.HOME = realHome;
		}
	});
});
