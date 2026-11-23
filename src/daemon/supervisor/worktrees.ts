/**
 * Git worktrees for crew threads: branch `helm/<captain>/<thread-slug>` from the base branch, in
 * `~/.helm/worktrees/<captain>/<thread-slug>`. Worktrees are kept when a thread is archived
 * unless removal is asked for, and removal never deletes the branch (the work stays reachable).
 */

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { relative } from "node:path";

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
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
	const real = (p: string): string => {
		try {
			return realpathSync(p);
		} catch {
			return p;
		}
	};
	return { root: real(root), head, subdir: relative(real(root), real(dir)) };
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
	await git(options.repo, ["worktree", "add", "-b", options.branch, options.path, options.base]);
}

/** Remove a worktree. Without `force`, git refuses when it has uncommitted changes. */
export async function removeWorktree(repo: string, path: string, force = false): Promise<void> {
	const args = ["worktree", "remove"];
	if (force) args.push("--force");
	args.push(path);
	await git(repo, args);
}
