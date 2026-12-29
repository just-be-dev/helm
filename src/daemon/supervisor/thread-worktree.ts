/**
 * Making a new thread's worktree, after `thread.start` answered (docs/DESIGN.md "Starting a
 * thread"): `git worktree add` and seeding take 85 to 95 s in a large repository. The supervisor
 * runs it (`Supervisor.startWorktree`); `Thread.worktreePending` marks a worktree that is not
 * complete, so whatever is on disk under its name is a leftover to throw away.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { WorktreeInfo } from "../../protocol/model.ts";
import type { Logger } from "../log.ts";
import { describeSeed, seedWorktree, twigFor } from "./worktree-seed.ts";
import { branchExists, createWorktree, deleteBranch, git, isAncestor } from "./worktrees.ts";

export interface MakeWorktreeOptions {
	worktree: WorktreeInfo;
	signal: AbortSignal;
	log: Logger;
}

/** Make a thread's worktree and seed it. Leftovers of an earlier try go first. */
export async function makeThreadWorktree({ worktree, signal, log }: MakeWorktreeOptions): Promise<void> {
	const { repo, path, branch, baseBranch: base } = worktree;
	if (existsSync(path) || (await branchExists(repo, branch))) await discardLeftovers(worktree);
	const made = await createWorktree({ repo, path, branch, base, twig: twigFor(repo), signal });
	if (made.twigError) log.warn(`worktree ${path}: git-twig failed, used git: ${made.twigError}`);
	// Dependencies and build output as copy-on-write clones of the checkout's; never fails.
	const seeded = await seedWorktree({ source: repo, dest: path, signal });
	if (seeded.length > 0) log.info(`worktree ${path}: ${describeSeed(seeded)}`);
}

/**
 * Throw away a worktree that was never completed: its directory, git's record of it, and its
 * branch. No thread ran in it. A branch with commits that are not in the base is not Helm's
 * leftover: it is kept, and making the worktree fails on it.
 */
export async function discardWorktree(worktree: WorktreeInfo): Promise<void> {
	const { repo, path, branch, baseBranch } = worktree;
	await rm(path, { recursive: true, force: true, maxRetries: 3 });
	// Twice --force: an interrupted `git worktree add` leaves its record locked ("initializing").
	await git(repo, ["worktree", "remove", "--force", "--force", "--", path]).catch(() => undefined);
	if ((await branchExists(repo, branch)) && (await isAncestor(repo, `refs/heads/${branch}`, baseBranch)))
		await deleteBranch(repo, branch);
}

/** `discardWorktree` for what another helmd left: one that was killed leaves its git running. */
export async function discardLeftovers(worktree: WorktreeInfo): Promise<void> {
	await killLeftBehind(worktree.path);
	await discardWorktree(worktree);
}

/** Kill the process groups of an earlier helmd that still make the worktree at `path`. */
async function killLeftBehind(path: string): Promise<void> {
	const list = await new Promise<string>((resolve) => {
		execFile(
			"ps",
			["-A", "-ww", "-o", "pid=,pgid=,args="],
			{ timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
			(_error, stdout) => resolve(String(stdout)),
		);
	});
	const groups = leftBehind(list, path);
	for (const pgid of groups) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			// gone
		}
	}
	if (groups.length > 0) await new Promise((resolve) => setTimeout(resolve, 200));
}

/**
 * The group leaders in `ps -o pid=,pgid=,args=` output that make the worktree at `path`: `git
 * worktree add`, `git-twig new`, or a seeding clone, each started by `runGroup`.
 */
export function leftBehind(ps: string, path: string): number[] {
	const out: number[] = [];
	for (const line of ps.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!m || m[1] !== m[2]) continue;
		const args = m[3] ?? "";
		const adds = / (worktree add|new) -b /.test(args) && args.includes(` ${path} `);
		const seeds = args.includes(`${path}/`) && args.includes(".helm-seed-");
		if (adds || seeds) out.push(Number(m[1]));
	}
	return out;
}
