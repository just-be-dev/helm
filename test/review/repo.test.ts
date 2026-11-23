/**
 * Independent review (WP8): damage to or pollution of the user's git repositories.
 *
 * Regression tests for the review findings (each names its finding), and tests marked SOUND for
 * things that were checked and held before any fix.
 *
 * Run: node --test --test-timeout=30000 test/review/repo.test.ts < /dev/null
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { withoutGitRepoEnv } from "../../src/protocol/env.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

function makeRepo(dir: string, files: Record<string, string> = { "README.md": "hi\n" }): string {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), body);
	}
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return realpathSync(dir);
}

const inside = (child: string, parent: string): boolean => {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
};

describe("review: user's git repositories", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rv-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	const idle = async (threadId: string) => waitFor(() => h?.supervisor.thread(threadId).state === "idle", 5000);

	// Finding #1 (high), fixed: a captain without a projectDir that passes `cwd` = a git
	// repository (as its prompt tells it to) used to put the crew straight into the user's
	// checkout. Now the thread gets its own worktree of that repository.
	it("a cwd in a git repository gets a worktree even when the captain has no project", async () => {
		const repo = makeRepo(join(home, "userrepo"), { "README.md": "hi\n", "pkg/x.ts": "x\n" });
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		const { thread } = await h.client.request("thread.start", {
			captainId: "board",
			name: "Fix bug",
			task: "t",
			cwd: join(repo, "pkg"),
		});
		await idle(thread.id);
		assert.ok(thread.worktree, "a thread sent into a git repository gets its own worktree");
		assert.equal(thread.worktree.repo, repo);
		assert.equal(thread.worktree.baseBranch, "main");
		assert.equal(thread.cwd, join(thread.worktree.path, "pkg"));
		assert.ok(!inside(thread.cwd, repo));
		// worktree: false is still the explicit way into the checkout.
		const direct = await h.client.request("thread.start", {
			captainId: "board",
			name: "Direct",
			task: "t",
			cwd: repo,
			worktree: false,
		});
		await idle(direct.thread.id);
		assert.equal(direct.thread.cwd, repo);
		assert.equal(direct.thread.worktree, undefined);
	});

	// Finding #2 (high), fixed: a cwd in another repository than the project was used as given.
	it("a cwd in another git repository than the project gets a worktree of that repository", async () => {
		const repoA = makeRepo(join(home, "a"));
		const repoB = makeRepo(join(home, "b"));
		h = await boot(home);
		await h.client.request("captain.create", { name: "Alpha", purpose: "p", projectDir: repoA });
		const { thread } = await h.client.request("thread.start", { captainId: "alpha", name: "X", task: "t", cwd: repoB });
		await idle(thread.id);
		assert.equal(thread.worktree?.repo, repoB);
		assert.ok(!inside(thread.cwd, repoB), `crew cwd ${thread.cwd} is the user's checkout of ${repoB}`);
		assert.equal(git(repoB, "branch", "--show-current"), "main");
	});

	// Finding #2 (high), fixed: the main checkout of the project's repository, when projectDir is a
	// linked worktree, counted as "outside" (top levels differ) and was used as given.
	it("a cwd in another checkout of the project's repository gets a worktree", async () => {
		const repo = makeRepo(join(home, "main"));
		const linked = join(home, "linked");
		git(repo, "worktree", "add", "-q", "-b", "feature", linked);
		h = await boot(home);
		await h.client.request("captain.create", { name: "Alpha", purpose: "p", projectDir: realpathSync(linked) });
		const { thread } = await h.client.request("thread.start", { captainId: "alpha", name: "X", task: "t", cwd: repo });
		await idle(thread.id);
		assert.ok(thread.worktree);
		assert.equal(thread.worktree.baseBranch, "main", "starts from the branch of the checkout cwd names");
		assert.ok(!inside(thread.cwd, repo), `crew cwd ${thread.cwd} is the user's main checkout ${repo}`);
	});

	// Finding #5 (low/medium), fixed: baseBranch was the last positional argument of `git worktree
	// add` with no `--`, so "--no-checkout" was parsed as an option (an empty worktree whose
	// tracked files all show as deleted).
	it("rejects a baseBranch that looks like an option or is not a commit; accepts a real one", async () => {
		const repo = makeRepo(join(home, "proj"));
		git(repo, "branch", "dev");
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });
		for (const baseBranch of ["--no-checkout", "-f", "no-such-branch"]) {
			await assert.rejects(
				h.client.request("thread.start", { captainId: "board", name: "Inject", task: "t", baseBranch }),
				(e: HelmError) => e.code === ErrorCode.InvalidParams,
				baseBranch,
			);
		}
		assert.equal(existsSync(join(home, "worktrees", "board", "inject")), false);
		const ok = await h.client.request("thread.start", {
			captainId: "board",
			name: "Dev",
			task: "t",
			baseBranch: "dev",
		});
		await idle(ok.thread.id);
		assert.equal(ok.thread.worktree?.baseBranch, "dev");
		assert.ok(existsSync(join(ok.thread.cwd, "README.md")));
	});

	// Finding #4 (medium), fixed: numbering restarts when a captain is deleted and recreated with
	// the same name, so a scratch dir `<slug>-<n>` could be the old captain's git worktree. Now a
	// captain id whose worktrees directory remains is not reused, and a scratch dir is always new.
	it("does not reuse a deleted captain's worktrees: new id, and scratch dirs are always new", async () => {
		const repo = makeRepo(join(home, "proj"));
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });
		const a = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		const b = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		await idle(a.thread.id);
		await idle(b.thread.id);
		await h.client.request("captain.delete", { captainId: "board" }); // worktrees kept (default)

		const again = await h.client.request("captain.create", { name: "Board", purpose: "p" });
		assert.equal(again.captain.id, "board-2", "worktrees/board still exists");
		await assert.rejects(
			h.client.request("captain.create", { name: "Board", purpose: "p", id: "board" }),
			(e: HelmError) => e.code === ErrorCode.Conflict,
		);
		// A leftover directory in the way of a scratch dir is skipped, not reused.
		const leftover = join(home, "worktrees", "board-2", "notes-1");
		mkdirSync(leftover, { recursive: true });
		writeFileSync(join(leftover, "stale.txt"), "old\n");
		const n1 = await h.client.request("thread.start", { captainId: "board-2", name: "Notes", task: "t" });
		await idle(n1.thread.id);
		assert.notEqual(n1.thread.cwd, leftover);
		assert.deepEqual(readdirSync(n1.thread.cwd), [], "scratch dir is new and empty");
	});

	// Finding #4, fixed: the slug fallback tried one alternative only, then git failed.
	it("slug fallback keeps looking until both the directory and the branch are free", async () => {
		const repo = makeRepo(join(home, "proj"));
		git(repo, "branch", "helm/board/fix"); // the plain slug's branch is taken
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });
		mkdirSync(join(home, "worktrees", "board", "fix-1"), { recursive: true }); // and `<slug>-<n>`'s dir
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		await idle(thread.id);
		assert.equal(thread.worktree?.branch, "helm/board/fix-1-2");
		assert.equal(thread.worktree?.path, join(home, "worktrees", "board", "fix-1-2"));
	});

	// Finding #3 (medium), fixed: captain.delete removeWorktrees used --force and destroyed
	// uncommitted and untracked crew work. Now dirty worktrees are kept and reported.
	it("captain.delete removeWorktrees removes clean worktrees and keeps (and reports) dirty ones", async () => {
		const repo = makeRepo(join(home, "proj"));
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });
		const dirty = await h.client.request("thread.start", { captainId: "board", name: "Work", task: "t" });
		const clean = await h.client.request("thread.start", { captainId: "board", name: "Done", task: "t" });
		await idle(dirty.thread.id);
		await idle(clean.thread.id);
		const wt = dirty.thread.worktree?.path ?? "";
		writeFileSync(join(wt, "README.md"), "half-done edit\n");
		writeFileSync(join(wt, "new-module.ts"), "export const x = 1;\n");
		const result = await h.client.request("captain.delete", { captainId: "board", removeWorktrees: true });
		assert.deepEqual(result.keptWorktrees, [wt]);
		assert.ok(existsSync(join(wt, "new-module.ts")), "untracked crew work survives");
		assert.equal(existsSync(clean.thread.worktree?.path ?? ""), false, "clean worktree removed");
		assert.match(git(repo, "branch", "--list", "helm/board/done"), /done/, "branch kept");
	});

	// Finding #7 (low), fixed: a bare repository as projectDir put crew inside the git directory.
	it("rejects a bare repository or a .git directory as projectDir or cwd", async () => {
		const src = makeRepo(join(home, "src"));
		const bare = join(home, "bare.git");
		git(home, "clone", "-q", "--bare", src, bare);
		h = await boot(home);
		for (const projectDir of [bare, join(src, ".git"), join(src, ".git", "refs")]) {
			await assert.rejects(
				h.client.request("captain.create", { name: "Board", purpose: "p", projectDir }),
				(e: HelmError) => e.code === ErrorCode.InvalidParams && /bare git repository/.test(e.message),
				projectDir,
			);
		}
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: src });
		await assert.rejects(
			h.client.request("captain.update", { captainId: "board", patch: { projectDir: bare } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			h.client.request("thread.start", { captainId: "board", name: "X", task: "t", cwd: bare }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		const updated = await h.client.request("captain.update", { captainId: "board", patch: { projectDir: join(src) } });
		assert.equal(updated.captain.projectDir, src);
	});

	// Finding #8 (low), fixed: helmd's git calls inherited GIT_DIR & co., so a helmd started from a
	// git hook (or a shell exporting GIT_DIR) created worktrees in that other repository.
	it("helmd's git calls ignore GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE from its environment", async () => {
		const repo = makeRepo(join(home, "proj"));
		const other = makeRepo(join(home, "other"));
		const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE, index: process.env.GIT_INDEX_FILE };
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });
		try {
			process.env.GIT_DIR = join(other, ".git");
			process.env.GIT_WORK_TREE = other;
			process.env.GIT_INDEX_FILE = join(other, ".git", "index");
			const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Env", task: "t" });
			await idle(thread.id);
			assert.equal(thread.worktree?.repo, repo);
		} finally {
			for (const [name, value] of [
				["GIT_DIR", saved.dir],
				["GIT_WORK_TREE", saved.tree],
				["GIT_INDEX_FILE", saved.index],
			] as const) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
		assert.match(git(repo, "branch", "--list", "helm/board/env"), /env/, "branch made in the project");
		assert.equal(git(other, "branch", "--list", "helm/*"), "", "nothing in the other repository");
		const env = withoutGitRepoEnv({ GIT_DIR: "x", GIT_COMMON_DIR: "y", GIT_AUTHOR_NAME: "keep", PATH: "/bin" });
		assert.deepEqual(env, { GIT_AUTHOR_NAME: "keep", PATH: "/bin" });
	});

	// ------------------------------------------------------------ SOUND

	// SOUND: hostile thread names never escape worktrees/<captain>/ and never make a branch or
	// path git could read as an option.
	it("SOUND: hostile thread names stay inside worktrees/<captain> and under helm/<captain>/", async () => {
		const repo = makeRepo(join(home, "proj"));
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: repo });
		const names = ["../../../etc", "--upload-pack=touch /tmp/pwned", "-b main", "..", "名前", "a/../../b"];
		const base = join(home, "worktrees", "board");
		for (const name of names) {
			const { thread } = await h.client.request("thread.start", { captainId: "board", name, task: "t" });
			assert.ok(thread.worktree, name);
			assert.ok(inside(thread.worktree.path, base) && thread.worktree.path !== base, thread.worktree.path);
			assert.match(thread.worktree.branch, /^helm\/board\/[a-z0-9][a-z0-9-]*$/);
			await idle(thread.id);
		}
		assert.equal(git(repo, "branch", "--show-current"), "main", "user's checkout stays on main");
		assert.equal(git(repo, "status", "--porcelain"), "");
		assert.equal(existsSync("/tmp/pwned"), false);
	});

	// SOUND: projectDir via a symlink and in a subdirectory; detached HEAD; scoping between captains.
	it("SOUND: symlinked subdir projectDir, detached HEAD base, and cross-captain scoping", async () => {
		const repo = makeRepo(join(home, "proj"), { "pkg/app/index.ts": "x\n" });
		const link = join(home, "link");
		symlinkSync(join(repo, "pkg"), link);
		const head = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", "--detach");
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", projectDir: join(link, "app") });
		await h.client.request("captain.create", { name: "Other", purpose: "p", projectDir: repo });
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "X", task: "t" });
		assert.equal(thread.worktree?.baseBranch, head);
		assert.equal(thread.cwd, join(thread.worktree?.path ?? "", "pkg", "app"));
		// Same name, same repo, two captains at once: separate dirs and branches.
		const [p, q] = await Promise.all([
			h.client.request("thread.start", { captainId: "board", name: "Same", task: "t" }),
			h.client.request("thread.start", { captainId: "other", name: "Same", task: "t" }),
		]);
		assert.notEqual(p.thread.worktree?.path, q.thread.worktree?.path);
		assert.notEqual(p.thread.worktree?.branch, q.thread.worktree?.branch);
		for (const t of [thread, p.thread, q.thread]) await idle(t.id);
		// Captain "other" may not archive (and remove the worktree of) board's crew.
		const other = await h.child("captain", "other-captain");
		await assert.rejects(
			other.request("thread.archive", { threadId: p.thread.id, removeWorktree: true }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		assert.ok(existsSync(p.thread.worktree?.path ?? ""));
		// The user's checkout is untouched (still detached at the same commit, clean).
		assert.equal(git(repo, "rev-parse", "HEAD"), head);
		assert.equal(git(repo, "status", "--porcelain"), "");
		assert.equal(readdirSync(join(home, "worktrees")).sort().join(","), "board,other");
	});
});
