/**
 * The git side of "Merge on pick" (docs/DESIGN.md): merge one exact commit into a local branch with
 * a merge commit, and push it.
 *
 * The merge commit is built off to the side (`git merge-tree`, `git commit-tree`): no ref, index or
 * file changes until it exists. It is pushed before the local branch moves, so a rejected push needs
 * no undo. The local branch then only ever fast-forwards to it. Nothing here forces, stashes,
 * resets or discards. `MergeStopped` means nothing moved, unless its text says otherwise.
 */

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { helmGitEnv } from "../../protocol/env.ts";

const GIT_TIMEOUT_MS = 60_000;
/** Fetch and push: the network, and the repository's own pre-push hook. */
const NETWORK_TIMEOUT_MS = 5 * 60_000;
const FILES_SHOWN = 5;
/** Hooks `git merge` runs before it commits; a merge built here would skip them. */
const MERGE_HOOKS = ["pre-merge-commit", "prepare-commit-msg", "commit-msg"];

export interface MergeSpec {
	/** Top of a checkout of the repository. */
	project: string;
	branch: string;
	commit: string;
	into: string;
	push: boolean;
	message: string;
}

/** The merge did not happen; `message` says why, for people. */
export class MergeStopped extends Error {}

/** The branch is on another commit than the one the user picked. */
export class BranchMoved extends Error {
	readonly head: string;
	constructor(head: string) {
		super("the branch moved");
		this.head = head;
	}
}

/** What is known of a merge under way, enough to go on after a crash. */
export interface Built {
	/** The commit it was built on. */
	base: string;
	/** The merge commit. */
	mergeCommit: string;
}

export interface Landed {
	mergeCommit: string;
	/** Set when origin has the merge but the local branch could not follow: why. */
	localBehind?: string;
}

interface Run {
	code: number;
	stdout: string;
	stderr: string;
}

interface RunOptions {
	signal?: AbortSignal | undefined;
	timeoutMs?: number;
	input?: string;
}

/** Exit codes are returned; a git that could not run, was killed or timed out rejects. */
function run(cwd: string, args: string[], options: RunOptions = {}): Promise<Run> {
	return new Promise((done, reject) => {
		const child = execFile(
			"git",
			args,
			{
				cwd,
				timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
				maxBuffer: 64 * 1024 * 1024,
				env: { ...helmGitEnv(process.env), LC_ALL: "C" },
				...(options.signal ? { signal: options.signal } : {}),
			},
			(error, stdout, stderr) => {
				if (!error) done({ code: 0, stdout, stderr });
				else if (typeof error.code === "number") done({ code: error.code, stdout, stderr });
				else if (options.signal?.aborted) reject(error);
				else reject(new MergeStopped(`git ${args[0]} did not finish: ${error.killed ? "timed out" : error.message}`));
			},
		);
		// git may exit before it reads its input.
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(options.input ?? "");
	});
}

/** The last lines of what git said, on one line. */
function said(r: Run): string {
	const lines = (r.stderr.trim() || r.stdout.trim()).split("\n").map((l) => l.trim());
	const useful = lines.filter((l) => l && !l.startsWith("hint:"));
	return useful.slice(-4).join(" ").slice(0, 400) || `exit ${r.code}`;
}

async function out(cwd: string, args: string[], options: RunOptions = {}): Promise<string> {
	const r = await run(cwd, args, options);
	if (r.code !== 0) throw new MergeStopped(`git ${args[0]} failed: ${said(r)}`);
	return r.stdout.trim();
}

const short = (commit: string): string => commit.slice(0, 7);

function some(files: string[]): string {
	const rest = files.length - FILES_SHOWN;
	return `${files.slice(0, FILES_SHOWN).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

async function commitOf(cwd: string, ref: string, signal?: AbortSignal): Promise<string | undefined> {
	const r = await run(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { signal });
	return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Whether `ancestor` is in `commit`'s history. A commit this repository lacks is not. */
async function contains(cwd: string, commit: string, ancestor: string, signal?: AbortSignal): Promise<boolean> {
	const r = await run(cwd, ["merge-base", "--is-ancestor", ancestor, commit], { signal });
	if (r.code > 1) throw new MergeStopped(`git merge-base failed: ${said(r)}`);
	return r.code === 0;
}

/** The repository's shared `.git`, real path: one lock per repository, whatever checkout is named. */
export async function commonDir(project: string): Promise<string> {
	const dir = await out(project, ["rev-parse", "--git-common-dir"]);
	return realpathSync(isAbsolute(dir) ? dir : resolve(project, dir));
}

/** The checkout that has `branch` checked out, if one has. */
async function checkoutOf(project: string, branch: string, signal?: AbortSignal): Promise<string | undefined> {
	const list = await out(project, ["worktree", "list", "--porcelain", "-z"], { signal });
	for (const entry of list.split("\0\0")) {
		const fields = entry.split("\0");
		if (!fields.includes(`branch refs/heads/${branch}`)) continue;
		return fields.find((f) => f.startsWith("worktree "))?.slice("worktree ".length);
	}
	return undefined;
}

/** A rebase or bisect that left `branch` for the moment and comes back to it. */
function busyWith(common: string, branch: string): boolean {
	const dirs = [common];
	try {
		for (const name of readdirSync(join(common, "worktrees"))) dirs.push(join(common, "worktrees", name));
	} catch {
		// no linked worktrees
	}
	return dirs.some((dir) =>
		["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"].some((file) => {
			try {
				return (
					readFileSync(join(dir, file), "utf8")
						.trim()
						.replace(/^refs\/heads\//, "") === branch
				);
			} catch {
				return false;
			}
		}),
	);
}

/** Throw when the checkout of `into` holds work or is in the middle of something. */
async function checkCheckout(checkout: string, into: string, signal?: AbortSignal): Promise<void> {
	const gitDir = await out(checkout, ["rev-parse", "--absolute-git-dir"], { signal });
	for (const [file, what] of [
		["MERGE_HEAD", "a merge"],
		["CHERRY_PICK_HEAD", "a cherry-pick"],
		["REVERT_HEAD", "a revert"],
		["index.lock", "another git command"],
	] as const) {
		if (existsSync(join(gitDir, file)))
			throw new MergeStopped(`${what} is in progress in the checkout of ${into} (${checkout})`);
	}
	const status = await out(checkout, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no"], {
		signal,
	});
	const dirty = status.split("\0").filter(Boolean);
	if (dirty.length > 0)
		throw new MergeStopped(
			`the checkout of ${into} (${checkout}) has uncommitted changes: ${some(dirty.map((l) => l.replace(/^..?\s/, "")))}`,
		);
}

/** Throw when files the merge adds are already there, untracked: git would not overwrite them. */
async function checkUntracked(checkout: string, from: string, to: string, signal?: AbortSignal): Promise<void> {
	const added = await out(checkout, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", from, to], {
		signal,
	});
	const there = added.split("\0").filter((path) => {
		if (!path) return false;
		try {
			lstatSync(join(checkout, path));
			return true;
		} catch {
			return false;
		}
	});
	if (there.length > 0)
		throw new MergeStopped(`untracked files in ${checkout} are in the way of files the branch adds: ${some(there)}`);
}

async function checkHooks(project: string, signal?: AbortSignal): Promise<void> {
	const dir = resolve(project, await out(project, ["rev-parse", "--git-path", "hooks"], { signal }));
	for (const hook of MERGE_HOOKS) {
		try {
			accessSync(join(dir, hook), constants.X_OK);
		} catch {
			continue;
		}
		throw new MergeStopped(`the repository has a ${hook} hook, which only git merge runs`);
	}
}

/**
 * Check an offer when the agent makes it, and complete it: top of the checkout, full commit id.
 * Throws `MergeStopped` with what is wrong. What can change until the pick is checked again then.
 */
export async function checkOffer(spec: MergeSpec): Promise<MergeSpec> {
	if (!existsSync(spec.project)) throw new MergeStopped(`there is no ${spec.project}`);
	const project = await out(spec.project, ["rev-parse", "--show-toplevel"]);
	for (const name of [spec.branch, spec.into]) {
		if ((await run(project, ["check-ref-format", "--branch", name])).code !== 0 || name.startsWith("refs/"))
			throw new MergeStopped(`"${name}" is not a branch name`);
	}
	if (spec.branch === spec.into) throw new MergeStopped("branch and into are the same branch");
	const commit = await commitOf(project, spec.commit);
	if (!commit) throw new MergeStopped(`there is no commit ${spec.commit} in ${project}`);
	const head = await commitOf(project, `refs/heads/${spec.branch}`);
	if (!head) throw new MergeStopped(`there is no local branch ${spec.branch}`);
	if (head !== commit) throw new MergeStopped(`${spec.branch} is at ${short(head)}, not at ${short(commit)}`);
	const main = await commitOf(project, `refs/heads/${spec.into}`);
	if (!main) throw new MergeStopped(`there is no local branch ${spec.into}`);
	if (await contains(project, main, commit)) throw new MergeStopped(`${spec.into} already has ${short(commit)}`);
	if (spec.push && (await run(project, ["remote", "get-url", "origin"])).code !== 0)
		throw new MergeStopped("the repository has no remote named origin; pass push: false to merge locally");
	await checkHooks(project);
	return { ...spec, project, commit };
}

async function fetchInto(spec: MergeSpec, signal?: AbortSignal): Promise<string> {
	const ref = `refs/remotes/origin/${spec.into}`;
	const args = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "origin"];
	const r = await run(spec.project, [...args, `+refs/heads/${spec.into}:${ref}`], {
		signal,
		timeoutMs: NETWORK_TIMEOUT_MS,
	});
	if (r.code !== 0) throw new MergeStopped(`could not fetch ${spec.into} from origin: ${said(r)}`);
	const tip = await commitOf(spec.project, ref, signal);
	if (!tip) throw new MergeStopped(`origin has no ${spec.into}`);
	return tip;
}

async function localTip(spec: MergeSpec, signal?: AbortSignal): Promise<string> {
	const tip = await commitOf(spec.project, `refs/heads/${spec.into}`, signal);
	if (!tip) throw new MergeStopped(`there is no local branch ${spec.into}`);
	return tip;
}

/** What must hold right before anything moves. Returns the local branch's commit. */
async function checkReady(spec: MergeSpec, base: string, signal?: AbortSignal): Promise<string> {
	const local = await localTip(spec, signal);
	if (busyWith(await commonDir(spec.project), spec.into))
		throw new MergeStopped(`a rebase or bisect of ${spec.into} is in progress`);
	const checkout = await checkoutOf(spec.project, spec.into, signal);
	if (checkout) await checkCheckout(checkout, spec.into, signal);
	if (!(await contains(spec.project, base, local, signal)))
		throw new MergeStopped(
			spec.push
				? `local ${spec.into} has commits that origin/${spec.into} does not have`
				: `${spec.into} moved meanwhile`,
		);
	return local;
}

/** Check everything and build the merge commit. Moves nothing. */
export async function build(spec: MergeSpec, signal?: AbortSignal): Promise<Built> {
	const { project, commit, into } = spec;
	const base = spec.push ? await fetchInto(spec, signal) : await localTip(spec, signal);
	const head = await commitOf(project, `refs/heads/${spec.branch}`, signal);
	if (!head) throw new MergeStopped(`there is no local branch ${spec.branch} any more`);
	if (head !== commit) throw new BranchMoved(head);
	const local = await checkReady(spec, base, signal);
	await checkHooks(project, signal);
	if (await contains(project, base, commit, signal))
		throw new MergeStopped(`${into} already has ${short(commit)}; there is nothing to merge`);

	const args = ["merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", base, commit];
	const merged = await run(project, args, { signal });
	const [tree = "", ...files] = merged.stdout.split("\0");
	if (merged.code === 1) throw new MergeStopped(`it conflicts with ${into} in ${some(files.filter(Boolean))}`);
	if (merged.code !== 0) throw new MergeStopped(`git merge-tree failed: ${said(merged)}`);
	const checkout = await checkoutOf(project, into, signal);
	if (checkout) await checkUntracked(checkout, local, tree.trim(), signal);

	const sign = await run(project, ["config", "--type=bool", "--get", "commit.gpgsign"], { signal });
	const commitArgs = ["commit-tree", tree.trim(), "-p", base, "-p", commit, "-F", "-"];
	if (sign.stdout.trim() === "true") commitArgs.push("-S");
	const mergeCommit = await out(project, commitArgs, { signal, input: `${spec.message.trim()}\n` });
	return { base, mergeCommit };
}

/**
 * Bring the merge commit to origin (with `push`) and to the local branch. `resumed`: an earlier
 * helmd may have got part of the way, so it first looks where the commit is; the same commit is
 * pushed again, never a new one, so it cannot land twice.
 */
export async function land(spec: MergeSpec, built: Built, resumed: boolean, signal?: AbortSignal): Promise<Landed> {
	const { project, into } = spec;
	const { base, mergeCommit } = built;
	if (!spec.push) {
		const local = await localTip(spec, signal);
		if (resumed && (await contains(project, local, mergeCommit, signal))) return { mergeCommit };
		if (local !== base) throw new MergeStopped(`${into} moved meanwhile`);
		await checkReady(spec, base, signal);
		const behind = await follow(spec, mergeCommit);
		if (behind) throw new MergeStopped(behind);
		return { mergeCommit };
	}

	if (!resumed || !(await onOrigin(spec, mergeCommit, resumed, signal))) {
		await checkReady(spec, base, signal);
		const args = ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "origin"];
		let failure: string | undefined;
		try {
			const r = await run(project, [...args, `${mergeCommit}:refs/heads/${into}`], {
				signal,
				timeoutMs: NETWORK_TIMEOUT_MS,
			});
			if (r.code !== 0) failure = said(r);
		} catch (error) {
			if (signal?.aborted || !(error instanceof MergeStopped)) throw error;
			failure = error.message;
		}
		// A push can fail after origin took it (a cut connection): origin decides, not the exit code.
		if (failure !== undefined && !(await onOrigin(spec, mergeCommit, true, signal, failure)))
			throw new MergeStopped(`the push to origin/${into} was refused: ${failure}`);
	}
	const localBehind = await follow(spec, mergeCommit);
	return localBehind ? { mergeCommit, localBehind } : { mergeCommit };
}

/** Whether origin's branch has the merge commit. When origin can't be asked and it may have it, say so. */
async function onOrigin(
	spec: MergeSpec,
	mergeCommit: string,
	mayHave: boolean,
	signal?: AbortSignal,
	failure?: string,
): Promise<boolean> {
	let tip: string;
	try {
		tip = await fetchInto(spec, signal);
	} catch (error) {
		if (!(error instanceof MergeStopped) || !mayHave) throw error;
		throw new MergeStopped(
			`it is not known whether the push of ${short(mergeCommit)} reached origin/${spec.into}: ${failure ? `${failure}; ` : ""}${error.message}. Before merging again, fetch and look for ${mergeCommit} in origin/${spec.into}`,
		);
	}
	return contains(spec.project, tip, mergeCommit, signal);
}

/**
 * Fast-forward the local branch to the merge commit; returns why it could not. Never aborted: a
 * git killed while it writes the user's files would leave them half updated.
 */
async function follow(spec: MergeSpec, mergeCommit: string): Promise<string | undefined> {
	const { project, into } = spec;
	try {
		const local = await localTip(spec);
		if (await contains(project, local, mergeCommit)) return undefined;
		if (busyWith(await commonDir(project), into)) return `a rebase or bisect of ${into} is in progress`;
		const checkout = await checkoutOf(project, into);
		if (!checkout) {
			if (!(await contains(project, mergeCommit, local))) return `local ${into} moved meanwhile`;
			// Only if it is still where it was looked at.
			await out(project, ["update-ref", "-m", `merge ${spec.branch}`, `refs/heads/${into}`, mergeCommit, local]);
			return undefined;
		}
		await checkCheckout(checkout, into);
		await checkUntracked(checkout, local, mergeCommit);
		const args = ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--quiet", mergeCommit];
		const r = await run(checkout, args, { timeoutMs: NETWORK_TIMEOUT_MS });
		// Whatever a post-merge hook says, the branch is what counts.
		if (await contains(project, await localTip(spec), mergeCommit)) return undefined;
		return `git merge --ff-only failed: ${said(r)}`;
	} catch (error) {
		return (error as Error).message;
	}
}
