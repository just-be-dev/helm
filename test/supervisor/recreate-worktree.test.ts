/**
 * `recreateWorktree` (handover acquire): a worktree made from the pushed branch, and one still on
 * this machine from before the agent left, brought up to the pushed tip or refused.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { recreateWorktree } from "../../src/daemon/supervisor/worktrees.ts";
import { tempHome } from "../helpers.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
}

describe("recreateWorktree", () => {
	const dirs = tempHome("helm-recreate-wt-");
	after(() => dirs.cleanup());
	let n = 0;

	/** A remote with branch `helm/a/t`, a checkout `here` of it, and a second checkout `there` that pushes to it. */
	function setup(): { here: string; there: string; path: string } {
		const root = join(dirs.home, `case-${++n}`);
		const bare = join(root, "remote.git");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
		const there = join(root, "there");
		execFileSync("git", ["clone", "--quiet", bare, there]);
		writeFileSync(join(there, "f.txt"), "v1\n");
		git(there, "add", ".");
		git(there, "commit", "-q", "-m", "v1");
		git(there, "push", "-q", "origin", "HEAD:refs/heads/main");
		git(there, "push", "-q", "origin", "HEAD:refs/heads/helm/a/t");
		const here = join(root, "here");
		execFileSync("git", ["clone", "--quiet", bare, here]);
		return { here, there, path: join(root, "wt") };
	}

	function pushV2(there: string): void {
		writeFileSync(join(there, "f.txt"), "v2\n");
		git(there, "commit", "-q", "-am", "v2");
		git(there, "push", "-q", "origin", "HEAD:refs/heads/helm/a/t");
	}

	it("makes the worktree from the pushed branch, and fast-forwards one still here", async () => {
		const { here, there, path } = setup();
		const made = await recreateWorktree({ repo: here, path, branch: "helm/a/t" });
		assert.equal(made.created, true);
		assert.equal(readFileSync(join(path, "f.txt"), "utf8"), "v1\n");
		pushV2(there); // the agent ran elsewhere and came back
		const again = await recreateWorktree({ repo: here, path, branch: "helm/a/t" });
		assert.equal(again.created, false);
		assert.equal(again.warning, undefined);
		assert.equal(readFileSync(join(path, "f.txt"), "utf8"), "v2\n");
		assert.equal(again.commit, git(there, "rev-parse", "HEAD"));
	});

	it("refuses a worktree with changes made after the agent left, and keeps one that is ahead", async () => {
		const { here, there, path } = setup();
		await recreateWorktree({ repo: here, path, branch: "helm/a/t" });
		pushV2(there);
		writeFileSync(join(path, "f.txt"), "edited here\n");
		await assert.rejects(recreateWorktree({ repo: here, path, branch: "helm/a/t" }), /has changes made after/);
		git(path, "checkout", "-q", "--", "f.txt");
		await recreateWorktree({ repo: here, path, branch: "helm/a/t" });
		writeFileSync(join(path, "g.txt"), "local\n");
		git(path, "add", ".");
		git(path, "commit", "-q", "-m", "local");
		const ahead = await recreateWorktree({ repo: here, path, branch: "helm/a/t" });
		assert.match(ahead.warning ?? "", /ahead of origin; kept it/);
		git(there, "commit", "-q", "--allow-empty", "-m", "v3");
		git(there, "push", "-q", "origin", "HEAD:refs/heads/helm/a/t");
		await assert.rejects(recreateWorktree({ repo: here, path, branch: "helm/a/t" }), /have diverged/);
	});
});
