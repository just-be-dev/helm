/**
 * Git worktrees for threads: branch `helm/<agent>/<thread-slug>` from the base branch, in
 * `~/.helm/worktrees/<agent>/<thread-slug>`. Worktrees are kept when a thread is archived
 * unless removal is asked for, and removal never deletes the branch (the work stays reachable).
 */

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { helmGitEnv } from "../../protocol/env.ts";
import { RunError, runGroup } from "./run-group.ts";
import { errorMessage } from "./util.ts";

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
				env: helmGitEnv(process.env),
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

/** An executable named `name` on PATH, or undefined. */
export function findOnPath(name: string, path = process.env.PATH ?? ""): string | undefined {
	for (const dir of path.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// not here
		}
	}
	return undefined;
}

/** A checkout of a large repository takes a minute or more; the timeout only catches a hang. */
const WORKTREE_ADD_TIMEOUT_MS = 600_000;

async function run(cmd: string, cwd: string, args: string[], signal: AbortSignal | undefined): Promise<void> {
	try {
		await runGroup(cmd, args, { cwd, timeoutMs: WORKTREE_ADD_TIMEOUT_MS, env: helmGitEnv(process.env), signal });
	} catch (error) {
		throw new GitError(
			`${cmd} ${args.join(" ")}: ${errorMessage(error)}`,
			error instanceof RunError ? error.stderr : "",
		);
	}
}

/**
 * `git worktree add -b <branch> -- <path> <base>`. With `twig` (a `git-twig` executable, the
 * repository's opt-in in `.helm/worktree.json`), `git-twig new` instead, which clones unchanged
 * tracked files from the checkout copy-on-write and verifies them; when it fails before creating
 * anything, stock git runs as usual. Twig gets no `--` (it hands any such call to stock git): the
 * path is absolute and the base was checked not to start with "-".
 */
export async function createWorktree(options: {
	repo: string;
	path: string;
	branch: string;
	base: string;
	twig?: string | undefined;
	/** Ends it: git is killed with its children, and what it made so far stays (`discardWorktree`). */
	signal?: AbortSignal | undefined;
}): Promise<{ via: "git" | "git-twig"; twigError?: string }> {
	let twigError: string | undefined;
	if (options.twig && isAbsolute(options.path) && !options.base.startsWith("-")) {
		try {
			await run(options.twig, options.repo, ["new", "-b", options.branch, options.path, options.base], options.signal);
			return { via: "git-twig" };
		} catch (error) {
			if (options.signal?.aborted) throw error;
			// Something was made (a registered worktree, a branch): leave it to the caller, as twig does.
			if (existsSync(options.path) || (await branchExists(options.repo, options.branch))) throw error;
			twigError = error instanceof Error ? error.message : String(error);
		}
	}
	// `--`: the path and the base are never read as options.
	await run(
		"git",
		options.repo,
		["worktree", "add", "-b", options.branch, "--", options.path, options.base],
		options.signal,
	);
	return twigError === undefined ? { via: "git" } : { via: "git", twigError };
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

/**
 * Commit everything uncommitted in a worktree (`git add -A`, no hooks, never signed; an identity
 * when git has none). Returns the new commit, or undefined when the worktree was clean.
 */
export async function wipCommit(path: string, message: string): Promise<string | undefined> {
	const changes = await worktreeChanges(path);
	if (!changes || changes.length === 0) return undefined;
	await git(path, ["add", "-A"]);
	const identity: string[] = [];
	for (const [key, fallback] of [
		["user.name", "Helm"],
		["user.email", "helm@localhost"],
	] as const) {
		const set = await git(path, ["config", "--get", key]).catch(() => "");
		if (!set) identity.push("-c", `${key}=${fallback}`);
	}
	await git(path, [...identity, "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", message]);
	return git(path, ["rev-parse", "HEAD"]);
}

/** The remote a repository pushes to: `origin`, else its first remote; undefined when it has none. */
export async function pushRemoteName(repo: string): Promise<string | undefined> {
	const names = (await git(repo, ["remote"]).catch(() => "")).split("\n").filter(Boolean);
	return names.includes("origin") ? "origin" : names[0];
}

/** Push `branch` to the same name on `remote` (a fast-forward; a diverged remote branch is refused). Returns its tip. */
export async function pushBranch(repo: string, remote: string, branch: string): Promise<string> {
	await git(repo, ["push", "--quiet", "--no-verify", remote, `refs/heads/${branch}:refs/heads/${branch}`]);
	return git(repo, ["rev-parse", `refs/heads/${branch}`]);
}

/** Delete a branch the caller has checked is merged (`git branch -D`; -d compares with HEAD only). */
export async function deleteBranch(repo: string, branch: string): Promise<void> {
	await git(repo, ["branch", "-D", branch]);
}

/** Whether commit `a` is an ancestor of (or the same as) `b`. */
export async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
	try {
		await git(repo, ["merge-base", "--is-ancestor", a, b]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Recreate a thread's worktree on this machine from its branch (handover acquire, portable agents
 * §2): fetch `branch` from the repository's push remote, point the local branch at the fetched tip
 * when that only moves it forward (a local branch ahead of it is kept; diverged ones are refused),
 * and add the worktree at `path`. An existing worktree at `path` (the agent comes back to a machine
 * it ran on before) is fast-forwarded to the fetched tip when it is clean and on `branch`, so the
 * thread does not continue on the code it had before it left; one with changes that are not on the
 * remote is refused. Throws an Error with a message for the user when the branch cannot be found
 * or the worktree cannot be made or brought up to date.
 */
/** {@link recreateWorktree} for a worktree that is still here: fast-forward it to the pushed branch. */
async function updateExistingWorktree(
	repo: string,
	path: string,
	branch: string,
): Promise<{ created: boolean; commit: string; warning?: string }> {
	const head = async () => git(path, ["rev-parse", "HEAD"]);
	const current = await git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
	if (current !== branch) {
		return { created: false, commit: await head(), warning: `${path} is not on ${branch}; kept it as it is` };
	}
	const remote = await pushRemoteName(repo);
	if (!remote) return { created: false, commit: await head() };
	const tracking = `refs/remotes/${remote}/${branch}`;
	try {
		await git(repo, ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${branch}:${tracking}`]);
	} catch {
		return {
			created: false,
			commit: await head(),
			warning: `could not fetch ${branch} from ${remote}; the worktree ${path} stays as it was here`,
		};
	}
	if (await isAncestor(path, tracking, "HEAD")) {
		const ahead = (await head()) !== (await git(path, ["rev-parse", tracking]));
		return ahead
			? { created: false, commit: await head(), warning: `the worktree's ${branch} is ahead of ${remote}; kept it` }
			: { created: false, commit: await head() };
	}
	if (!(await isAncestor(path, "HEAD", tracking))) {
		throw new Error(
			`the worktree ${path} (${branch}) and ${remote} have diverged; reconcile them (merge or reset) and acquire again`,
		);
	}
	if ((await git(path, ["status", "--porcelain"])) !== "") {
		throw new Error(
			`the worktree ${path} has changes made after the agent left this machine; commit or discard them and acquire again`,
		);
	}
	await git(path, ["merge", "--ff-only", "--quiet", tracking]);
	return { created: false, commit: await head() };
}

export async function recreateWorktree(options: {
	repo: string;
	path: string;
	branch: string;
}): Promise<{ created: boolean; commit: string; warning?: string }> {
	const { repo, path, branch } = options;
	if (existsSync(path)) {
		let top = "";
		try {
			top = await git(path, ["rev-parse", "--show-toplevel"]);
		} catch {
			throw new Error(`${path} exists and is not a git worktree; move it away to recreate the thread's worktree`);
		}
		return updateExistingWorktree(repo, top, branch);
	}
	// A worktree of this branch registered here before (its directory is gone) holds the branch.
	await git(repo, ["worktree", "prune"]).catch(() => "");
	const remote = await pushRemoteName(repo);
	const local = await branchExists(repo, branch);
	let warning: string | undefined;
	if (remote) {
		const tracking = `refs/remotes/${remote}/${branch}`;
		let fetched = false;
		try {
			await git(repo, ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${branch}:${tracking}`]);
			fetched = true;
		} catch (error) {
			if (!local) {
				throw new Error(
					`branch ${branch} is not on ${remote} of ${repo} (${error instanceof Error ? error.message : String(error)}); push it from the machine that had it`,
				);
			}
			warning = `could not fetch ${branch} from ${remote}; using the local branch`;
		}
		if (fetched) {
			if (!local) await git(repo, ["branch", "--no-track", branch, tracking]);
			else if (await isAncestor(repo, `refs/heads/${branch}`, tracking)) {
				await git(repo, ["branch", "-f", branch, tracking]);
			} else if (!(await isAncestor(repo, tracking, `refs/heads/${branch}`))) {
				throw new Error(
					`branch ${branch} in ${repo} and on ${remote} have diverged; reconcile them (merge or reset) and acquire again`,
				);
			} else warning = `the local branch ${branch} is ahead of ${remote}; kept it`;
		}
	} else if (!local) {
		throw new Error(`branch ${branch} is not in ${repo}, which has no remote to fetch it from`);
	}
	mkdirSync(dirname(path), { recursive: true });
	await git(repo, ["worktree", "add", "--", path, branch]);
	const commit = await git(path, ["rev-parse", "HEAD"]);
	return warning === undefined ? { created: true, commit } : { created: true, commit, warning };
}
