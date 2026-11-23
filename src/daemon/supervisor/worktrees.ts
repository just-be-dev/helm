/**
 * Git worktrees for crew threads: branch `helm/<captain>/<thread-slug>` from the base branch, in
 * `~/.helm/worktrees/<captain>/<thread-slug>`. Worktrees are kept when a thread is archived
 * unless removal is asked for, and removal never deletes the branch (the work stays reachable).
 */

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { withoutGitRepoEnv } from "../../protocol/env.ts";

const GIT_TIMEOUT_MS = 60_000;

export class GitError extends Error {
	readonly stderr: string;
	constructor(message: string, stderr: string) {
		super(message);
		this.name = "GitError";
		this.stderr = stderr;
	}
}

export function git(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			args,
			{
				cwd,
				timeout: GIT_TIMEOUT_MS,
				env: { ...withoutGitRepoEnv(process.env), GIT_TERMINAL_PROMPT: "0" },
				maxBuffer: 4 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error) {
					const detail = String(stderr || error.message).trim();
					reject(new GitError(`git ${args.join(" ")}: ${detail}`, String(stderr)));
				} else resolve(String(stdout).trim());
			},
		);
	});
}

export interface RepoInfo {
	/** Top level of the working tree. */
	root: string;
	/** Current branch, or the commit when HEAD is detached. */
	head: string;
	/** `dir` relative to `root` ("" at the top). */
	subdir: string;
}

/** Repository info for a directory, or undefined when it is not inside a git work tree. */
export async function repoInfo(dir: string): Promise<RepoInfo | undefined> {
	if (!existsSync(dir)) return undefined;
	let root: string;
	try {
		root = await git(dir, ["rev-parse", "--show-toplevel"]);
	} catch {
		return undefined; // not a repo, or git missing
	}
	let head: string;
	try {
		head = await git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
	} catch {
		head = "";
	}
	if (!head) {
		try {
			head = await git(dir, ["rev-parse", "HEAD"]);
		} catch {
			head = "";
		}
	}
	return { root: real(root), head, subdir: relative(real(root), real(dir)) };
}

function real(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** True when `dir` is a bare repository or lies inside a `.git` directory. */
export async function insideGitDir(dir: string): Promise<boolean> {
	try {
		return (await git(dir, ["rev-parse", "--is-inside-git-dir"])) === "true";
	} catch {
		return false; // not a repository, or git missing
	}
}

/**
 * Check that `base` names a commit. A name starting with "-" is refused outright: it would read
 * as an option to git.
 */
export async function isCommit(repo: string, base: string): Promise<boolean> {
	if (base.length === 0 || base.startsWith("-")) return false;
	try {
		await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
	try {
		await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
		return true;
	} catch {
		return false;
	}
}

export async function createWorktree(options: {
	repo: string;
	path: string;
	branch: string;
	base: string;
}): Promise<void> {
	// `--`: the path and the base are never read as options.
	await git(options.repo, ["worktree", "add", "-b", options.branch, "--", options.path, options.base]);
}

/** Remove a worktree. Without `force`, git refuses when it has uncommitted changes. */
export async function removeWorktree(repo: string, path: string, force = false): Promise<void> {
	const args = ["worktree", "remove"];
	if (force) args.push("--force");
	args.push("--", path);
	await git(repo, args);
}

/**
 * Modified, staged or untracked paths in a worktree, as `git status --porcelain` lines ("?? x/",
 * " M y"); ignored files do not count. Empty when clean, undefined when unknown.
 */
export async function worktreeChanges(path: string): Promise<string[] | undefined> {
	if (!existsSync(path)) return undefined;
	try {
		const out = await git(path, ["status", "--porcelain", "--untracked-files=normal"]);
		return out ? out.split("\n") : [];
	} catch {
		return undefined;
	}
}

/**
 * Whether every commit of `branch` is in `base` (a branch name, or a commit when the thread
 * started from a detached HEAD: then the repository's current HEAD is the reference).
 */
export async function branchMerged(repo: string, branch: string, base: string): Promise<boolean | undefined> {
	const target = (await branchExists(repo, base)) ? `refs/heads/${base}` : "HEAD";
	try {
		await git(repo, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, target]);
		return true;
	} catch (error) {
		// Exit 1 means "not an ancestor"; anything else (a missing ref) is unknown.
		return error instanceof GitError && error.stderr.trim() === "" ? false : undefined;
	}
}

/** Delete a branch the caller has checked is merged (`git branch -D`; -d compares with HEAD only). */
export async function deleteBranch(repo: string, branch: string): Promise<void> {
	await git(repo, ["branch", "-D", branch]);
}
