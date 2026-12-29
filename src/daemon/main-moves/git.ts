/**
 * The git side of main-move notices (docs/DESIGN.md "Main moved under a thread"): reading refs from
 * the files under `.git` (no process, so every repository can be polled), and what a move means for
 * one branch. Every git call is bounded (`GIT_TIMEOUT_MS`), compares trees or walks a commit range,
 * takes no optional lock, and never fetches (not even missing objects of a partial clone). Only the
 * uncommitted check looks at a worktree, and only at the paths that landed.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { helmGitEnv } from "../../protocol/env.ts";
import { commonDirOf, gitDirOf } from "../live-reload/git.ts";

export const GIT_TIMEOUT_MS = 20_000;
/** Landed paths looked at for uncommitted changes, and how many per `git status`. */
export const DIRTY_PATHS_MAX = 2000;
const DIRTY_BATCH = 500;
/** Overlapping paths the commits of the notice are looked up by. */
const LOG_PATHS_MAX = 100;
/** A branch's own commits, checked for the tips of other threads' branches. */
const OWN_COMMITS_MAX = 1000;
const SHA = /^[0-9a-f]{40,64}$/;

interface GitRun {
	code: number;
	stdout: string;
}

function run(cwd: string, args: string[], signal?: AbortSignal): Promise<GitRun> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			["--literal-pathspecs", ...args],
			{
				cwd,
				timeout: GIT_TIMEOUT_MS,
				maxBuffer: 64 * 1024 * 1024,
				env: { ...helmGitEnv(process.env), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
				...(signal ? { signal } : {}),
			},
			(error, stdout, stderr) => {
				if (!error) resolve({ code: 0, stdout });
				else if (error.code === 1 && !stderr) resolve({ code: 1, stdout });
				else reject(new Error(`git ${args[0]}: ${(stderr || error.message).trim().slice(0, 300)}`));
			},
		);
	});
}

function readTrim(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		return undefined;
	}
}

/** Reads refs from files; a repository's packed-refs (megabytes in a big one) only when it changed. */
export class RefReader {
	private readonly packed = new Map<string, { stamp: string; refs: Map<string, string> }>();

	/** The commit a full ref name points at, or undefined. */
	resolve(commonDir: string, ref: string): string | undefined {
		const loose = readTrim(join(commonDir, ref));
		if (loose && SHA.test(loose)) return loose;
		return this.packedRefs(commonDir).get(ref);
	}

	private packedRefs(commonDir: string): Map<string, string> {
		const path = join(commonDir, "packed-refs");
		let stamp: string;
		try {
			const s = statSync(path);
			stamp = `${s.ino}:${s.size}:${s.mtimeMs}`;
		} catch {
			this.packed.delete(commonDir);
			return new Map();
		}
		const known = this.packed.get(commonDir);
		if (known?.stamp === stamp) return known.refs;
		const refs = new Map<string, string>();
		for (const line of (readTrim(path) ?? "").split("\n")) {
			// Only what is ever asked for: branches, and origin's main.
			const m = /^([0-9a-f]{40,64}) (refs\/(?:heads|remotes\/origin)\/.+)$/.exec(line);
			if (m?.[1] && m[2]) refs.set(m[2], m[1]);
		}
		this.packed.set(commonDir, { stamp, refs });
		return refs;
	}

	/** The commit a branch of the repository at `repo` is on. */
	branch(repo: string, name: string): string | undefined {
		const gitDir = gitDirOf(repo);
		return gitDir && this.resolve(commonDirOf(gitDir), `refs/heads/${name}`);
	}

	/** The commit HEAD of the checkout at `root` is on. */
	head(root: string): string | undefined {
		const gitDir = gitDirOf(root);
		if (!gitDir) return undefined;
		const head = readTrim(join(gitDir, "HEAD"));
		if (!head) return undefined;
		if (SHA.test(head)) return head;
		return head.startsWith("ref: ") ? this.resolve(commonDirOf(gitDir), head.slice(5).trim()) : undefined;
	}
}

export interface MainRefs {
	/** Main's branch name. */
	name: string;
	/** Where it is, locally and as last fetched from origin: ref name to commit. */
	refs: Record<string, string>;
}

/**
 * The main branch of the repository at `repo`, read from files: what origin/HEAD names, else `main`
 * or `master`, else the branch the checkout is on (unless it is a thread's). Undefined when there is
 * none, or the refs are not files (reftable).
 */
export function readMain(reader: RefReader, repo: string): MainRefs | undefined {
	const gitDir = gitDirOf(repo);
	if (!gitDir) return undefined;
	const commonDir = commonDirOf(gitDir);
	if (existsSync(join(commonDir, "reftable"))) return undefined;
	const at = (name: string): Record<string, string> => {
		const refs: Record<string, string> = {};
		for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
			const commit = reader.resolve(commonDir, ref);
			if (commit) refs[ref] = commit;
		}
		return refs;
	};
	const originHead = readTrim(join(commonDir, "refs/remotes/origin/HEAD"));
	const current = readTrim(join(gitDir, "HEAD"))?.match(/^ref: refs\/heads\/(.+)$/)?.[1];
	const names = [originHead?.match(/^ref: refs\/remotes\/origin\/(.+)$/)?.[1], "main", "master"];
	if (current && !current.startsWith("helm/")) names.push(current);
	for (const name of names) {
		if (!name) continue;
		const refs = at(name);
		if (Object.keys(refs).length > 0) return { name, refs };
	}
	return undefined;
}

/** Whether a thread's `baseBranch` is main (local or origin's). */
export function isMain(baseBranch: string, main: string): boolean {
	const name = baseBranch.replace(/^refs\/(heads|remotes)\//, "");
	return name === main || name === `origin/${main}`;
}

/** Whether `a` is `b` or an ancestor of it; false too when git cannot tell (a missing commit). */
export async function contains(repo: string, b: string, a: string, signal?: AbortSignal): Promise<boolean> {
	if (a === b) return true;
	const result = await run(repo, ["merge-base", "--is-ancestor", a, b], signal).catch(() => undefined);
	return result?.code === 0;
}

export interface Landed {
	/** The newest commits on main that changed the files (short hash, subject), at most two. */
	commits: { hash: string; subject: string }[];
	/** How many more there are. */
	more: number;
	files: string[];
}

export interface OverlapQuery {
	repo: string;
	/** Main's tips now (local and origin's, when they differ). */
	tips: string[];
	/** Main's tips the thread knows about. */
	since: string[];
	/** The thread's current commit. */
	head: string;
	/** Its worktree, when it is there (for uncommitted changes). */
	worktree?: string;
	/** Tips of other threads' branches: one among this branch's own commits means it is stacked on it. */
	otherTips: string[];
	signal?: AbortSignal;
}

/** Runs `git diff --name-only` once per pair of trees, for one pass over a repository's threads. */
export class TreeDiffs {
	private readonly cache = new Map<string, Promise<Set<string>>>();

	files(repo: string, from: string, to: string, signal?: AbortSignal): Promise<Set<string>> {
		const key = `${repo}\0${from}\0${to}`;
		let found = this.cache.get(key);
		if (!found) {
			// --no-renames: trees only, no blobs; a moved file counts as both paths.
			found = run(repo, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", from, to, "--"], signal).then(
				(r) => new Set(r.stdout.split("\0").filter(Boolean)),
			);
			this.cache.set(key, found);
		}
		return found;
	}
}

/** The files among `paths` with uncommitted changes in a worktree (untracked ones included). */
async function dirtyFiles(worktree: string, paths: string[], signal?: AbortSignal): Promise<Set<string>> {
	const out = new Set<string>();
	for (let i = 0; i < Math.min(paths.length, DIRTY_PATHS_MAX); i += DIRTY_BATCH) {
		const batch = paths.slice(i, Math.min(i + DIRTY_BATCH, DIRTY_PATHS_MAX));
		const args = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules", "--"];
		const { stdout } = await run(worktree, [...args, ...batch], signal);
		for (const entry of stdout.split("\0")) if (entry.length > 3) out.add(entry.slice(3));
	}
	return out;
}

/**
 * What landed on main since `since` that touches files the thread's branch changed too, or undefined
 * when nothing does: no common file, the branch has those commits, main has the branch's version of
 * the files (merged, also by squash), or the branch is stacked on another thread's.
 */
export async function overlap(q: OverlapQuery, diffs: TreeDiffs): Promise<Landed | undefined> {
	const { repo, head, signal } = q;
	const files = new Set<string>();
	const tips: string[] = [];
	for (const tip of q.tips) {
		if (await contains(repo, head, tip, signal)) continue;
		const base = (await run(repo, ["merge-base", tip, head], signal)).stdout.trim();
		if (!base) continue; // unrelated histories
		// New since what the thread knows: from each of those tips main grew out of (two, when local
		// and origin's main had diverged: a file must differ from both); a rewritten main from the fork.
		const from: string[] = [];
		for (const s of q.since) if (await contains(repo, tip, s, signal)) from.push(s);
		if (from.includes(tip)) continue;
		const last = q.since.at(-1);
		if (from.length === 0 && last) {
			const fork = (await run(repo, ["merge-base", tip, last], signal)).stdout.trim();
			if (fork && fork !== tip) from.push(fork);
		}
		if (from.length === 0) continue;
		const changes = [...from, base].map((commit) => diffs.files(repo, commit, tip, signal));
		const [first, ...rest] = await Promise.all(changes);
		const landed = [...(first ?? [])].filter((f) => rest.every((set) => set.has(f)));
		if (landed.length === 0) continue;
		const own = await diffs.files(repo, base, head, signal);
		const dirty = q.worktree ? await dirtyFiles(q.worktree, landed, signal) : new Set<string>();
		const both = landed.filter((f) => own.has(f) || dirty.has(f));
		if (both.length === 0) continue;
		const differs = await diffs.files(repo, head, tip, signal);
		const left = both.filter((f) => differs.has(f));
		if (left.length === 0) continue;
		if (q.otherTips.length > 0) {
			const range = ["rev-list", `--max-count=${OWN_COMMITS_MAX}`, head, "--not", tip];
			const commits = new Set((await run(repo, range, signal)).stdout.split("\n"));
			if (q.otherTips.some((other) => commits.has(other))) return undefined;
		}
		for (const f of left) files.add(f);
		tips.push(tip);
	}
	if (files.size === 0) return undefined;
	const list = [...files].sort();
	const commits = await landedCommits(q, tips, list);
	return { commits: commits.slice(0, 2), more: Math.max(0, commits.length - 2), files: list };
}

/** Main's own commits (merges as one) that brought the changes to `files`, newest first. */
async function landedCommits(q: OverlapQuery, tips: string[], files: string[]): Promise<Landed["commits"]> {
	const parse = (r: GitRun) =>
		r.stdout.split("\n").flatMap((line) => {
			const [hash, subject] = line.split("\0");
			return hash && subject !== undefined ? [{ hash, subject }] : [];
		});
	const format = "--format=%h%x00%s";
	const range = [...tips, "--not", ...q.since, q.head];
	const paths = files.slice(0, LOG_PATHS_MAX);
	const found = await run(q.repo, ["log", "--first-parent", format, ...range, "--", ...paths], q.signal).catch(
		() => undefined,
	);
	const commits = found ? parse(found) : [];
	if (commits.length > 0) return commits;
	return parse(await run(q.repo, ["log", "-1", format, ...tips.slice(0, 1), "--"], q.signal));
}
