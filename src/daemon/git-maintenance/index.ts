/**
 * Git maintenance, once a day per repository, one at a time, while helmd is idle.
 *
 * Every git helmd spawns carries `gc.auto=0` and `maintenance.auto=false` (`helmGitEnv`), so the
 * commits, fetches and merges in dozens of thread worktrees (which share the main repository's
 * object store) never each start a detached `git maintenance run --auto`. This plugin runs that
 * maintenance in their place: once a day per repository that has thread worktrees, only when no
 * thread is busy, never two at once, under git's own maintenance and gc locks, at low CPU priority,
 * and never killed half-way (a killed repack leaves its `tmp_pack_*` files behind).
 */

import { spawn } from "node:child_process";
import { setPriority } from "node:os";
import { join } from "node:path";
import { helmGitEnv } from "../../protocol/env.ts";
import { isStateRepo } from "../../state/git.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import { clearTimer, type ClockTimer } from "../clock.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";

const HOUR = 60 * 60 * 1000;
/** How often a repository is maintained. */
export const MAINTENANCE_INTERVAL_MS = 24 * HOUR;
/** How often helmd looks for a repository that is due. */
export const MAINTENANCE_TICK_MS = HOUR;
/** The first look after helmd starts (not at once: a restart is a busy moment). */
const FIRST_TICK_MS = 15 * 60 * 1000;

/** The maintenance command: a full `git gc` (repack, prune of old unreachable objects, commit-graph). */
export const MAINTENANCE_ARGS = ["maintenance", "run", "--task=gc", "--quiet"];

/** When each repository was last maintained (attempted), epoch ms by repository root. */
export type LastRuns = Record<string, number>;

/**
 * The repositories to maintain: the state repo (Helm's home, when it is a git checkout) and the
 * repository of every thread worktree helmd knows, deduplicated.
 */
export function maintainedRepos(ctx: DaemonContext): string[] {
	const repos = new Set<string>();
	if (isStateRepo(ctx.paths.home)) repos.add(ctx.paths.home);
	for (const thread of ctx.store.listThreads()) if (thread.worktree?.repo) repos.add(thread.worktree.repo);
	return [...repos].sort();
}

/** The repository to maintain next: the one waiting longest past the interval, or undefined. */
export function nextDue(repos: string[], last: LastRuns, now: number): string | undefined {
	let pick: string | undefined;
	for (const repo of repos) {
		const at = last[repo] ?? 0;
		if (now - at < MAINTENANCE_INTERVAL_MS) continue;
		if (pick === undefined || at < (last[pick] ?? 0)) pick = repo;
	}
	return pick;
}

export type MaintenanceRunner = (repo: string) => Promise<{ ok: boolean; detail: string }>;

/** Run `git maintenance run --task=gc` in `repo` at low priority, without a timeout. */
export const runMaintenance: MaintenanceRunner = (repo) =>
	new Promise((resolve) => {
		const child = spawn("git", MAINTENANCE_ARGS, {
			cwd: repo,
			env: helmGitEnv(process.env),
			stdio: ["ignore", "ignore", "pipe"],
		});
		if (child.pid !== undefined) {
			try {
				setPriority(child.pid, 19);
			} catch {
				// Not allowed or already gone: run at normal priority.
			}
		}
		let err = "";
		child.stderr.on("data", (chunk: Buffer) => {
			err = (err + chunk.toString("utf8")).slice(-2000);
		});
		child.on("error", (error) => resolve({ ok: false, detail: error.message }));
		child.on("close", (code) => resolve({ ok: code === 0, detail: err.trim() }));
	});

export interface GitMaintenanceOptions {
	runner?: MaintenanceRunner;
	statePath?: string;
}

export class GitMaintenance {
	private readonly ctx: DaemonContext;
	private readonly runner: MaintenanceRunner;
	private readonly statePath: string;
	private running: Promise<void> | undefined;
	private timer: ClockTimer | undefined;

	constructor(ctx: DaemonContext, options: GitMaintenanceOptions = {}) {
		this.ctx = ctx;
		this.runner = options.runner ?? runMaintenance;
		this.statePath = options.statePath ?? join(ctx.paths.runDir, "git-maintenance.json");
	}

	start(): void {
		this.timer = this.ctx.clock.setTimeout(() => {
			void this.tick();
			this.timer = this.ctx.clock.setInterval(() => void this.tick(), MAINTENANCE_TICK_MS);
		}, FIRST_TICK_MS);
	}

	stop(): void {
		clearTimer(this.timer);
		this.timer = undefined;
	}

	/** One look: maintain the most overdue repository when helmd is idle and nothing runs. Exported for tests. */
	tick(): Promise<void> {
		if (this.running) return this.running;
		if (this.ctx.lifecycle.busy().length > 0) return Promise.resolve();
		const last = readJson<LastRuns>(this.statePath) ?? {};
		const repo = nextDue(maintainedRepos(this.ctx), last, this.ctx.clock.now());
		if (!repo) return Promise.resolve();
		this.running = this.maintain(repo, last).finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	private async maintain(repo: string, last: LastRuns): Promise<void> {
		const log = this.ctx.log.child("git-maintenance");
		// Recorded before the run, so a failing or interrupted one waits a day too.
		writeJsonAtomic(this.statePath, { ...last, [repo]: this.ctx.clock.now() });
		log.info(`maintaining ${repo}`);
		const started = this.ctx.clock.now();
		const result = await this.runner(repo);
		const seconds = Math.round((this.ctx.clock.now() - started) / 1000);
		if (result.ok) log.info(`maintained ${repo} in ${seconds}s`);
		else log.warn(`maintenance of ${repo} failed after ${seconds}s: ${result.detail}`);
	}
}

export function gitMaintenancePlugin(options: GitMaintenanceOptions = {}): DaemonPlugin {
	return (ctx) => {
		const maintenance = new GitMaintenance(ctx, options);
		const off = ctx.onEvent((event) => {
			if (event.type !== "daemon.started") return;
			off();
			maintenance.start();
		});
		return () => {
			off();
			maintenance.stop();
		};
	};
}

export const defaultGitMaintenancePlugin: DaemonPlugin = gitMaintenancePlugin();
