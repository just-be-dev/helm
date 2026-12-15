/**
 * helmd plugin: auto-update of a Helm that runs from a git checkout (docs/DESIGN.md "Auto-update").
 *
 * Shortly after helmd starts (`startDelayMs`), then every `autoUpdate.intervalMinutes`, it fetches
 * `origin`'s `dev.branch` and fast-forwards the checkout, but only when all of these hold:
 * HEAD is on `dev.branch`; no merge, rebase, cherry-pick or revert is in progress; the work tree
 * and index are clean (untracked files are fine); and the branch is strictly behind origin's.
 * Ahead or diverged (this Mac's main is often ahead of GitHub) is skipped quietly. It never
 * resets, rebases or stashes.
 *
 * Everything after the pull is live reload's (`src/daemon/live-reload/`): it sees the new commit
 * on `dev.branch` and installs dependencies, restarts helmd (threads pause and resume), and
 * rebuilds the app. This plugin adds no restart logic.
 *
 * What the user sees: one `dev.update { phase: "updated" }` after a pull ("Helm updated to abc1234
 * (3 commits)"); a `failed` one at most once a day per distinct error; nothing otherwise.
 * `update.status`/`update.run`/`update.set` serve `helm update` and the app's Settings.
 *
 * Off (status only) when helmd does not run from a checkout (a release build: phase 2), and for a
 * linked worktree (only the main checkout follows origin).
 */

import { execFile } from "node:child_process";
import { join } from "node:path";
import type { HelmConfig } from "../../protocol/config.ts";
import { withoutGitRepoEnv } from "../../protocol/env.ts";
import { invalidParams } from "../../protocol/errors.ts";
import type { UpdateOutcome, UpdateStatus } from "../../protocol/update.ts";
import { loadConfig } from "../../store/config.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import { type ClockTimer, clearTimer } from "../clock.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { commonDirOf, gitDirOf, readCheckoutState } from "../live-reload/git.ts";
import { defaultCheckoutRoot } from "../live-reload/index.ts";

export const RELEASE_MODE_TEXT = "auto-update: release mode not built yet";
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_START_DELAY_MS = 60_000;
// Under the client's 30 s request timeout, so `helm update` gets an answer rather than a timeout.
const FETCH_TIMEOUT_MS = 25_000;
const GIT_TIMEOUT_MS = 20_000;

export interface GitResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

/** Runs `git <args>` in `cwd`. */
export type GitRunner = (args: string[], options: { cwd: string; timeoutMs: number }) => Promise<GitResult>;

/** git with helmd's environment minus git's repository variables, never prompting for credentials. */
export const execGit: GitRunner = (args, { cwd, timeoutMs }) =>
	new Promise((done) => {
		const env: NodeJS.ProcessEnv = { ...withoutGitRepoEnv(process.env), GIT_TERMINAL_PROMPT: "0" };
		env.GIT_SSH_COMMAND ??= "ssh -o BatchMode=yes";
		execFile("git", args, { cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			const killed = error && (error as { killed?: boolean }).killed;
			done({
				ok: !error,
				stdout: String(stdout),
				stderr: killed
					? `git ${args[0]} timed out after ${Math.round(timeoutMs / 1000)} s`
					: String(stderr || error?.message || ""),
			});
		});
	});

export interface AutoUpdateOptions {
	/** The checkout to keep current. Default: the one helmd runs from; null: release mode (tests). */
	root?: string | null;
	git?: GitRunner;
	/** The first check after helmd starts. Default 60 s. */
	startDelayMs?: number;
	/** The config to use at each check. Default: config.json read again. */
	config?: () => HelmConfig;
	/** Where the last status and the error notices are kept. Default `<HELM_HOME>/run/auto-update.json`. */
	statePath?: string;
}

interface SavedState {
	status?: UpdateStatus;
	/** Error text → when the user was last told about it (ISO 8601). */
	notices?: Record<string, string>;
}

/** The first non-empty line of git's output, trimmed for a notice. */
function firstLine(text: string): string {
	const line =
		text
			.split("\n")
			.map((l) => l.trim())
			.find(Boolean) ?? "unknown error";
	return line.replace(/^(fatal|error):\s*/i, "").slice(0, 300);
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The auto-update runtime (exported for tests; the plugin wraps it). */
export class AutoUpdater {
	readonly root: string | undefined;
	private readonly ctx: DaemonContext;
	private readonly options: AutoUpdateOptions;
	private readonly statePath: string;
	private current: UpdateStatus;
	private notices: Record<string, string>;
	private running: Promise<unknown> | undefined;
	private timer: ClockTimer | undefined;
	private stopped = false;

	constructor(ctx: DaemonContext, root: string | undefined, options: AutoUpdateOptions = {}) {
		this.ctx = ctx;
		this.root = root;
		this.options = options;
		this.statePath = options.statePath ?? join(ctx.paths.runDir, "auto-update.json");
		const saved = readJson<SavedState>(this.statePath) ?? {};
		this.notices = saved.notices && typeof saved.notices === "object" ? saved.notices : {};
		const config = this.config().autoUpdate;
		this.current = {
			...(root && saved.status?.mode === "checkout"
				? saved.status
				: { text: root ? "Not checked yet" : RELEASE_MODE_TEXT }),
			mode: root ? "checkout" : "release",
			enabled: config.enabled,
			intervalMinutes: config.intervalMinutes,
			running: false,
			...(root ? { checkout: root, branch: this.config().dev.branch } : {}),
		};
	}

	private config(): HelmConfig {
		if (this.options.config) return this.options.config();
		return loadConfig(this.ctx.paths.config).config;
	}

	private git(args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<GitResult> {
		// biome-ignore lint/style/noNonNullAssertion: only called in checkout mode
		return (this.options.git ?? execGit)(args, { cwd: this.root!, timeoutMs });
	}

	status(): UpdateStatus {
		const config = this.config();
		return {
			...this.current,
			enabled: config.autoUpdate.enabled,
			intervalMinutes: config.autoUpdate.intervalMinutes,
			running: this.running !== undefined,
		};
	}

	/** Start the timer: the first check after `startDelayMs`, then every interval. */
	start(): void {
		if (!this.root) {
			this.ctx.log.info(RELEASE_MODE_TEXT);
			return;
		}
		this.schedule(this.options.startDelayMs ?? DEFAULT_START_DELAY_MS);
	}

	stop(): void {
		this.stopped = true;
		clearTimer(this.timer);
		this.timer = undefined;
	}

	/** Arm the next timed check `ms` from now (replacing an armed one). */
	schedule(ms?: number): void {
		if (this.stopped || !this.root) return;
		clearTimer(this.timer);
		const delay = ms ?? this.config().autoUpdate.intervalMinutes * 60_000;
		this.timer = this.ctx.clock.setTimeout(() => {
			this.timer = undefined;
			void this.tick();
		}, delay);
	}

	/** A timed check: runs when enabled (config read again), then arms the next one. */
	async tick(): Promise<void> {
		try {
			if (this.config().autoUpdate.enabled) await this.run({ pull: true });
		} catch (error) {
			this.ctx.log.error("auto-update: the check failed", error);
		}
		this.schedule();
	}

	/** Check now: fetch, then fast-forward when allowed and `pull`. One check at a time. */
	async run(options: { pull?: boolean } = {}): Promise<UpdateStatus> {
		const pull = options.pull ?? true;
		while (this.running) await this.running.catch(() => undefined);
		if (!this.root) return this.status();
		const check = this.check(pull);
		this.running = check;
		try {
			const result = await check;
			this.current = { ...this.current, ...result, checkedAt: new Date(this.ctx.clock.now()).toISOString() };
			for (const key of ["ahead", "behind", "error", "head"] as const) if (!(key in result)) delete this.current[key];
			this.save();
			return this.status();
		} finally {
			this.running = undefined;
		}
	}

	private save(): void {
		try {
			writeJsonAtomic(this.statePath, { status: this.current, notices: this.notices } satisfies SavedState);
		} catch (error) {
			this.ctx.log.warn(`auto-update: cannot save ${this.statePath}: ${String(error)}`);
		}
	}

	private async check(pull: boolean): Promise<Partial<UpdateStatus> & { outcome: UpdateOutcome; text: string }> {
		// biome-ignore lint/style/noNonNullAssertion: run() returns early in release mode
		const root = this.root!;
		const branch = this.config().dev.branch;
		this.current.branch = branch;
		const gitDir = gitDirOf(root);
		if (gitDir && commonDirOf(gitDir) !== gitDir) {
			return { outcome: "skipped", text: "Skipped: a linked worktree; only the main checkout follows origin" };
		}
		const remoteRef = `refs/remotes/origin/${branch}`;
		const fetched = await this.git(
			["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:${remoteRef}`],
			FETCH_TIMEOUT_MS,
		);
		if (!fetched.ok) return this.failed(`Fetch failed: ${firstLine(fetched.stderr)}`, fetched.stderr);

		const counts = await this.git(["rev-list", "--left-right", "--count", `refs/heads/${branch}...${remoteRef}`]);
		const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
		if (!counts.ok || ahead === undefined || behind === undefined || Number.isNaN(ahead) || Number.isNaN(behind)) {
			return this.failed(`Cannot compare ${branch} with origin: ${firstLine(counts.stderr)}`, counts.stderr);
		}
		const state = readCheckoutState(root);
		const base = { ahead, behind, ...(state.commit ? { head: state.commit } : {}) };
		if (behind === 0) {
			return ahead === 0
				? { ...base, outcome: "up_to_date", text: "Up to date" }
				: { ...base, outcome: "skipped", text: `Skipped: local ${branch} is ${ahead} ahead of origin` };
		}
		if (ahead > 0) {
			return {
				...base,
				outcome: "skipped",
				text: `Skipped: local ${branch} and origin have diverged (${ahead} ahead, ${behind} behind)`,
			};
		}
		if (state.error) return this.failed(`Cannot read the checkout: ${state.error}`, state.error);
		if (state.branch !== branch) {
			const where = state.branch ? `on ${state.branch}` : "detached";
			return {
				...base,
				outcome: "skipped",
				text: `Skipped: the checkout is ${where}, not ${branch} (${behind} behind)`,
			};
		}
		if (state.operation) {
			return { ...base, outcome: "skipped", text: `Skipped: a ${state.operation} is in progress (${behind} behind)` };
		}
		const dirty = await this.git(["status", "--porcelain", "--untracked-files=no"]);
		if (!dirty.ok) return this.failed(`git status failed: ${firstLine(dirty.stderr)}`, dirty.stderr);
		if (dirty.stdout.trim()) {
			return { ...base, outcome: "skipped", text: `Skipped: uncommitted changes in the checkout (${behind} behind)` };
		}
		if (!pull) return { ...base, outcome: "behind", text: `${plural(behind, "commit")} behind origin` };

		const from = state.commit;
		const merged = await this.git(["merge", "--ff-only", "--quiet", remoteRef]);
		if (!merged.ok) return this.failed(`Fast-forward failed: ${firstLine(merged.stderr)}`, merged.stderr, base);
		const head = await this.git(["rev-parse", "HEAD"]);
		const to = head.stdout.trim() || readCheckoutState(root).commit || "";
		const text = `Helm updated to ${to.slice(0, 7)} (${plural(behind, "commit")})`;
		this.ctx.log.info(`auto-update: ${text}; live reload applies it`);
		this.ctx.publish({
			type: "dev.update",
			phase: "updated",
			text,
			...(from ? { from } : {}),
			to,
			commits: behind,
		});
		return { ahead: 0, behind: 0, head: to, outcome: "updated", text };
	}

	/** An error: logged every time, shown to the user once a day per distinct text. */
	private failed(
		text: string,
		detail: string,
		base: Partial<UpdateStatus> = {},
	): Partial<UpdateStatus> & { outcome: UpdateOutcome; text: string } {
		this.ctx.log.warn(`auto-update: ${text}`);
		const now = this.ctx.clock.now();
		for (const [key, at] of Object.entries(this.notices)) if (now - Date.parse(at) >= DAY_MS) delete this.notices[key];
		if (!this.notices[text]) {
			this.notices[text] = new Date(now).toISOString();
			this.ctx.publish({
				type: "dev.update",
				phase: "failed",
				text: `Auto-update: ${text}`,
				error: detail.trim().slice(-1500),
			});
		}
		return { ...base, outcome: "error", text, error: detail.trim().slice(-1500) };
	}
}

export function autoUpdatePlugin(options: AutoUpdateOptions = {}): DaemonPlugin {
	return (ctx) => {
		const root = options.root === undefined ? defaultCheckoutRoot() : (options.root ?? undefined);
		const updater = new AutoUpdater(ctx, root, options);
		ctx.handlers.register("update.status", () => updater.status());
		ctx.handlers.register("update.run", (params) => updater.run({ pull: params.pull !== false }));
		ctx.handlers.register("update.set", (params) => {
			const { enabled, intervalMinutes } = params;
			if (enabled !== undefined && typeof enabled !== "boolean") throw invalidParams("enabled must be a boolean");
			if (intervalMinutes !== undefined && !(typeof intervalMinutes === "number" && intervalMinutes >= 1))
				throw invalidParams("intervalMinutes must be a number of at least 1");
			// Only `autoUpdate` changes; the rest of the user's config.json stays as written.
			const file = readJson<Record<string, unknown>>(ctx.paths.config) ?? {};
			const prev = file.autoUpdate && typeof file.autoUpdate === "object" ? (file.autoUpdate as object) : {};
			const next: Record<string, unknown> = { ...prev };
			if (enabled !== undefined) next.enabled = enabled;
			if (intervalMinutes !== undefined) next.intervalMinutes = intervalMinutes;
			writeJsonAtomic(ctx.paths.config, { ...file, autoUpdate: next });
			ctx.reloadConfig();
			ctx.log.info(`auto-update: set to ${JSON.stringify(next)}`);
			if (intervalMinutes !== undefined) updater.schedule();
			ctx.publish({ type: "settings.changed", fields: [] });
			return updater.status();
		});
		// Start once helmd is up (plugins run before it listens).
		const off = ctx.onEvent((event) => {
			if (event.type !== "daemon.started") return;
			off();
			updater.start();
		});
		return () => {
			off();
			updater.stop();
		};
	};
}

export const defaultAutoUpdatePlugin: DaemonPlugin = autoUpdatePlugin();
