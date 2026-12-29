/**
 * Main moved under a thread (docs/DESIGN.md): real temporary repositories and helmd with a fake Pi.
 * Who is told what when main gets commits that touch a branch's files, and who is not.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { mainMovesOf, mainMovesPlugin } from "../../src/daemon/main-moves/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { Thread } from "../../src/protocol/model.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf, startThread } from "../supervisor/harness.ts";

const isNotice = (text: string) => text.includes("[helm]") && text.includes("moved:");

describe("main moved under a thread", () => {
	let home: string;
	let cleanup: () => void;
	let repo: string;
	let h: Harness;
	let world: FakePiWorld;
	/** Ends the runs of tasks that say "hang". */
	let release: Array<() => void>;

	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	const commit = (cwd: string, subject: string, files: Record<string, string>) => {
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(join(cwd, name, ".."), { recursive: true });
			writeFileSync(join(cwd, name), text);
		}
		git(cwd, "add", "-A");
		git(cwd, "commit", "-q", "-m", subject);
		return git(cwd, "rev-parse", "--short", "HEAD");
	};

	const start = async () => {
		h = await boot(home, { world, clock: new ManualClock(Date.now()), plugins: [mainMovesPlugin()] });
	};
	/** Two looks: a move counts once it held from one to the next. */
	const look = async () => {
		await mainMovesOf(h.ctx)?.tick();
		await mainMovesOf(h.ctx)?.tick();
	};
	const thread = async (name: string, options: { task?: string; baseBranch?: string } = {}): Promise<Thread> => {
		const { task = "go", baseBranch } = options;
		const params = { agentId: "bark", name, task, ...(baseBranch ? { baseBranch } : {}) };
		const { thread } = await startThread(h, params);
		await waitFor(() => h.supervisor.thread(thread.id).state === (task === "hang" ? "running" : "idle"));
		await look();
		return h.supervisor.thread(thread.id);
	};
	const path = (t: Thread) => t.worktree?.path as string;
	/** Everything Pi was given for a thread, across its processes. */
	const got = (id: string) =>
		world.children.filter((c) => c.options.env?.HELM_THREAD_ID === id).flatMap((c) => c.received);
	const notices = (id: string) => got(id).filter((m) => isNotice(m.text));
	const waiting = (id: string) => {
		const p = h.supervisor.pendingFor(id);
		return [...p.inbox, ...p.deferred].filter((d) => isNotice(d.text)).map((d) => d.text);
	};
	const send = async (id: string, text: string) => {
		const before = got(id).length;
		await h.client.request("thread.send", { threadId: id, text });
		await waitFor(() => got(id).length > before && h.supervisor.thread(id).state === "idle");
		return got(id).at(-1)?.text ?? "";
	};

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-main-moves-"));
		repo = join(home, "proj");
		mkdirSync(repo);
		repo = realpathSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "T");
		git(repo, "config", "user.email", "t@example.com");
		commit(repo, "base", { "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n", "d.ts": "d\n", "e.ts": "e\n" });
		release = [];
		world = new FakePiWorld();
		world.clearsQueue = true;
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread" && text.endsWith("hang")) await new Promise<void>((r) => release.push(r));
			return "ok";
		};
		await start();
		await h.client.request("agent.create", { name: "Bark", purpose: "p", projectDir: repo, firstMessage: "hi" });
		await waitFor(() => h.supervisor.thread("bark-agent").state === "idle");
	});
	afterEach(async () => {
		for (const r of release) r();
		await h.close();
		cleanup();
	});

	it("steers one line into a running thread: what landed, the files, rebase", async () => {
		const t = await thread("One", { task: "hang" });
		commit(path(t), "mine", { "a.ts": "mine\n" });
		const hash = commit(repo, "Rename the thing", { "a.ts": "theirs\n", "b.ts": "theirs\n" });
		await look();
		assert.deepEqual(
			notices(t.id).map((m) => [m.via, m.text]),
			[
				[
					"steer",
					`[helm] main moved: "Rename the thing" (${hash}) changed files your branch changes too: a.ts. Rebase onto main before you report.`,
				],
			],
		);
		await look();
		assert.equal(notices(t.id).length, 1, "once");
		assert.equal(git(path(t), "log", "-1", "--format=%s"), "mine", "the branch is untouched");
	});

	it("counts uncommitted and untracked changes, and does not touch the worktree", async () => {
		const t = await thread("Dirty", { task: "hang" });
		writeFileSync(join(path(t), "a.ts"), "mine\n");
		writeFileSync(join(path(t), "new file.ts"), "mine\n");
		const status = git(path(t), "status", "--porcelain");
		commit(repo, "Land", { "a.ts": "theirs\n", "new file.ts": "theirs\n" });
		await look();
		assert.match(notices(t.id)[0]?.text ?? "", /too: a\.ts, new file\.ts\. Rebase/);
		assert.equal(git(path(t), "status", "--porcelain"), status);
	});

	it("never wakes an idle thread: the line starts its next turn", async () => {
		const t = await thread("Idle");
		commit(path(t), "mine", { "a.ts": "mine\n" });
		const turns = got(t.id).length;
		commit(repo, "Land", { "a.ts": "theirs\n" });
		await look();
		assert.equal(got(t.id).length, turns, "not woken");
		assert.equal(h.supervisor.thread(t.id).state, "idle");
		assert.equal(got("bark-agent").filter((m) => isNotice(m.text)).length + waiting("bark-agent").length, 0);
		const prompt = await send(t.id, "carry on");
		assert.match(prompt, /^\[helm\] main moved: "Land"[^\n]*before you report\.\n[\s\S]*carry on$/);
		assert.doesNotMatch(await send(t.id, "more"), /moved:/);
	});

	it("says nothing without a common file", async () => {
		const running = await thread("Run", { task: "hang" });
		const idle = await thread("Rest");
		for (const t of [running, idle]) commit(path(t), t.name, { "a.ts": "mine\n" });
		commit(repo, "Elsewhere", { "b.ts": "theirs\n" });
		await look();
		assert.equal(notices(running.id).length, 0);
		assert.deepEqual(waiting(idle.id), []);
	});

	it("several moves before delivery are one line, for an idle and a running thread", async () => {
		const idle = await thread("Rest");
		const running = await thread("Run", { task: "hang" });
		for (const t of [idle, running])
			commit(path(t), t.name, { "a.ts": "1\n", "b.ts": "1\n", "c.ts": "1\n", "d.ts": "1\n", "e.ts": "1\n" });
		await h.client.request("thread.send", { threadId: running.id, text: "also this", mode: "steer" });
		commit(repo, "First", { "a.ts": "2\n" });
		await look();
		commit(repo, "Second", { "b.ts": "2\n" });
		await look();
		const third = commit(repo, "Third", { "c.ts": "2\n", "d.ts": "2\n" });
		await look();
		const line =
			/"Third" \(\w+\), "Second" \(\w+\) and 1 more commit changed files your branch changes too: a\.ts, b\.ts, c\.ts and 1 more\./;
		const [text, ...rest] = waiting(idle.id);
		assert.match(text ?? "", line);
		assert.ok(text?.includes(third));
		assert.deepEqual(rest, []);

		// Pi's queue held the first line while the thread worked: only the last one is left in it.
		for (const r of release.splice(0)) r();
		await waitFor(() => h.supervisor.thread(running.id).state === "idle");
		const read = world.history(h.supervisor.thread(running.id).sessionFile).filter((m) => m.role === "user");
		assert.deepEqual(read.map((m) => (isNotice(m.text) ? "notice" : m.text.split("\n").at(-1))).slice(1), [
			"also this",
			"notice",
		]);
		assert.match(read.at(-1)?.text ?? "", line);

		// Read: the next move is a new line about the new commit only.
		commit(repo, "Fourth", { "e.ts": "2\n" });
		await look();
		assert.match(
			waiting(running.id)[0] ?? "",
			/moved: "Fourth" \(\w+\) changed files your branch changes too: e\.ts\./,
		);
	});

	it("a branch that has the commits is not told, and an unread line is taken back after a rebase", async () => {
		const t = await thread("Rebased");
		commit(path(t), "mine", { "a.ts": "a\nmine\n" });
		commit(repo, "Land", { "a.ts": "theirs\na\n" });
		await look();
		assert.equal(waiting(t.id).length, 1);
		git(path(t), "reset", "-q", "--hard", "main");
		commit(path(t), "mine", { "a.ts": "theirs\na\nmine\n" });
		await look();
		assert.deepEqual(waiting(t.id), []);

		// Rebased before helmd looked at all.
		commit(repo, "Land 2", { "b.ts": "theirs\n" });
		git(path(t), "rebase", "-q", "main");
		commit(path(t), "mine too", { "b.ts": "mine\n" });
		await look();
		assert.deepEqual(waiting(t.id), []);
	});

	it("waits while the thread is mid-rebase", async () => {
		const t = await thread("Middle");
		commit(path(t), "mine", { "a.ts": "mine\n" });
		commit(repo, "Land", { "a.ts": "theirs\n" });
		assert.throws(() => git(path(t), "rebase", "main"));
		await look();
		assert.deepEqual(waiting(t.id), []);
		git(path(t), "rebase", "--abort");
		await look();
		assert.equal(waiting(t.id).length, 1);
	});

	it("merged branches (by a merge or a squash) and archived threads are not told", async () => {
		const merged = await thread("Merged");
		const squashed = await thread("Squashed");
		const archived = await thread("Archived");
		commit(path(merged), "m", { "a.ts": "m\n" });
		commit(path(squashed), "s", { "b.ts": "s\n" });
		commit(path(archived), "x", { "c.ts": "x\n" });
		git(repo, "merge", "-q", "--no-ff", "-m", "Merge it", merged.worktree?.branch as string);
		git(repo, "merge", "-q", "--squash", squashed.worktree?.branch as string);
		git(repo, "commit", "-q", "-m", "Squash it");
		commit(repo, "Land", { "c.ts": "theirs\n" });
		await h.client.request("thread.archive", { threadId: archived.id });
		const count = got(archived.id).length;
		await look();
		commit(repo, "After", { "a.ts": "later\n" });
		await look();
		for (const t of [merged, squashed, archived]) assert.deepEqual(waiting(t.id), [], t.name);
		assert.equal(got(archived.id).length, count);
	});

	it("a thread stacked on another branch is not told, however it got there", async () => {
		const base = await thread("Base");
		commit(path(base), "base work", { "a.ts": "base\n" });
		const stacked = await thread("Stacked", { baseBranch: base.worktree?.branch as string });
		commit(path(stacked), "on top", { "a.ts": "top\n" });
		const moved = await thread("Moved");
		git(path(moved), "reset", "-q", "--hard", base.worktree?.branch as string);
		commit(path(moved), "on top too", { "a.ts": "top 2\n" });
		commit(repo, "Land", { "a.ts": "theirs\n" });
		await look();
		assert.equal(waiting(base.id).length, 1, "the branch below is");
		assert.deepEqual(waiting(stacked.id), []);
		assert.deepEqual(waiting(moved.id), []);
	});

	it("a branch that waits for the user's review: its agent is told, without being woken", async () => {
		const t = await thread("Review me");
		commit(path(t), "mine", { "a.ts": "mine\n" });
		commit(repo, "Before", { "a.ts": "theirs\n" });
		await look();
		assert.equal(waiting(t.id).length, 1);
		const agent = await h.child("agent", "bark-agent");
		await agent.request("digest.needsYou", {
			agentId: "bark",
			add: { text: "Merge Review me?", threadId: t.id, link: `helm://review/${t.id}` },
		});
		const turns = got("bark-agent").length;
		commit(repo, "Land", { "a.ts": "theirs 2\n" });
		await look();
		assert.equal(got("bark-agent").length, turns, "not woken");
		assert.deepEqual(waiting(t.id), [], "the agent has it instead");
		const [text, ...rest] = waiting("bark-agent");
		assert.deepEqual(rest, []);
		assert.match(
			text ?? "",
			new RegExp(
				`"Land" \\(\\w+\\), "Before" \\(\\w+\\) changed files the branch of Review me \\(${t.id}\\) changes too: a\\.ts\\.`,
			),
		);
		// Merged after all: nothing left to say.
		git(repo, "merge", "-q", "-X", "ours", "-m", "Merge it", t.worktree?.branch as string);
		await look();
		assert.deepEqual(waiting("bark-agent"), []);
	});

	it("notices a fetch, names origin/main, and a push of the same commits says nothing", async () => {
		await h.client.request("agent.create", { name: "Cloned", purpose: "p", projectDir: cloneOf(repo) });
		const { thread: started } = await startThread(h, { agentId: "cloned", name: "F", task: "go" });
		await waitFor(() => h.supervisor.thread(started.id).state === "idle");
		const t = h.supervisor.thread(started.id);
		const clone = t.worktree?.repo as string;
		await look();
		commit(path(t), "mine", { "a.ts": "mine\n" });
		commit(repo, "Upstream", { "a.ts": "theirs\n" });
		await look();
		assert.deepEqual(waiting(t.id), [], "helmd fetches nothing itself");
		git(clone, "fetch", "-q");
		await look();
		assert.match(waiting(t.id)[0] ?? "", /^\[helm\] origin\/main moved: "Upstream" .* Rebase onto origin\/main before/);
		await send(t.id, "ok");
		git(clone, "merge", "-q", "--ff-only", "origin/main");
		await look();
		assert.deepEqual(waiting(t.id), [], "local main caught up: nothing new");
		commit(clone, "Local", { "a.ts": "local\n" });
		await look();
		assert.match(waiting(t.id)[0] ?? "", /^\[helm\] main moved: "Local" /);
		await send(t.id, "ok");
		git(clone, "push", "-q", "origin", "main:other");
		git(clone, "update-ref", "refs/remotes/origin/main", "main");
		git(clone, "pack-refs", "--all");
		await look();
		assert.deepEqual(waiting(t.id), [], "pushed: nothing new");
	});

	it("survives restarts: a move while helmd is down is seen, a read or unread line is not repeated", async () => {
		const read = await thread("Read");
		const unread = await thread("Unread");
		for (const t of [read, unread]) commit(path(t), t.name, { "a.ts": "mine\n", "b.ts": "mine\n" });
		await h.close();
		commit(repo, "While down", { "a.ts": "theirs\n" });
		await start();
		await look();
		assert.match(waiting(read.id)[0] ?? "", /"While down"/);
		assert.match(await send(read.id, "go on"), /"While down"/);
		await h.close();
		await start();
		await look();
		assert.deepEqual(waiting(read.id), [], "not again");
		assert.equal(h.supervisor.thread(unread.id).state, "idle", "and nobody is woken");
		commit(repo, "Next", { "b.ts": "theirs\n" });
		await look();
		assert.match(waiting(read.id)[0] ?? "", /moved: "Next" \(\w+\) changed/);
		assert.equal(waiting(unread.id).length, 1);
		assert.match(waiting(unread.id)[0] ?? "", /moved: "Next" \(\w+\), "While down" \(\w+\) changed .*: a\.ts, b\.ts\./);
	});

	it("a line left in a run that a restart cut short waits for the next turn", async () => {
		const t = await thread("Cut", { task: "hang" });
		commit(path(t), "mine", { "a.ts": "mine\n" });
		commit(repo, "Land", { "a.ts": "theirs\n" });
		await look();
		assert.equal(notices(t.id).length, 1);
		// helmd dies: what is on disk is all the next one has.
		assert.equal(h.supervisor.pendingFor(t.id).inflight.filter((d) => d.notice).length, 1);
		await h.close();
		await start();
		await waitFor(() => waiting(t.id).length === 1);
		await look();
		assert.equal(waiting(t.id).length, 1);
		assert.equal(got(t.id).filter((m) => m.via === "prompt").length, 1, "no turn was started for it");
	});

	it("a removed worktree or repository does no harm", async () => {
		const t = await thread("Gone");
		commit(path(t), "mine", { "a.ts": "mine\n" });
		git(repo, "worktree", "remove", "--force", path(t));
		commit(repo, "Land", { "a.ts": "theirs\n" });
		await look();
		assert.equal(waiting(t.id).length, 1, "the branch is still there");
		rmSync(join(repo, ".git"), { recursive: true });
		assert.ok(!existsSync(join(repo, ".git")));
		await look();
	});

	function cloneOf(from: string): string {
		const to = join(home, "clone");
		execFileSync("git", ["clone", "-q", from, to], { stdio: "ignore" });
		git(to, "config", "user.name", "T");
		git(to, "config", "user.email", "t@example.com");
		return to;
	}
});
