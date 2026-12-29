/**
 * helmd plugin: live reload of a Helm that runs from a git checkout (docs/guide.md "Live reload").
 *
 * helmd polls the checkout it runs from (`.git/HEAD` and the branch's ref, every `pollMs`). When
 * a new commit on `dev.branch` has settled (`ChangeDetector`), it applies it, one change at a
 * time:
 *
 * 1. dependencies: `dev.installCommand` when package.json or package-lock.json changed (a failure
 *    stops here: nothing else loads code that may need the missing packages);
 * 2. `dev.reload { phase: "ready" }`: the terminal Orchestrator `/reload`s itself when idle; if only the
 *    extension changed, helmd's Pi children and the hosted Orchestrator stop as soon as they are idle
 *    and start on the new code with their next message (`ctx.lifecycle.recycle`);
 * 3. the app: `dev.appInstallCommand` when what it is built from changed (`isAppFile`: blood/, the
 *    protocol) and it is installed. A failed build or a missing Blood toolchain leaves the installed
 *    app alone, and so does live reload after `mise run app:install-rust` (`rustAppKept`);
 * 4. helmd: when its own code changed, a restart once nothing runs (`ctx.lifecycle.restart`),
 *    deferred to a quiet moment (no agent turn, no tool call running; at most `QUIET_WAIT_MS`).
 *
 * Besides, the seed: new thread worktrees get a copy-on-write clone of this checkout's Cargo
 * target (`worktree-seed.ts`), which only the release app is built into here. At start and after
 * each change to app/, helmd runs `seedCommand` (`mise run app:seed`) in the background: a no-op
 * unless app/Cargo.lock or the toolchain changed since its last run, when it builds the debug and
 * clippy dependencies new worktrees need and prunes stale units. Only the helmd Helm.app connects
 * to does it, on macOS, one run at a time.
 *
 * Off when `dev.liveReload` is false (read again at every change, no restart needed) or when
 * helmd does not run from a git checkout (an npm install).
 */

import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type HelmConfig, MAX_PENDING_COMMITS, MAX_PENDING_FILES, type PendingChanges } from "../../protocol/config.ts";
import { withoutGitRepoEnv } from "../../protocol/env.ts";
import type { DevReloadEvent, ReloadParts } from "../../protocol/events.ts";
import { loadConfig } from "../../store/config.ts";
import { socketPath } from "../../store/paths.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import {
	changedFiles,
	checkoutClosures,
	classifyChanges,
	commitLog,
	daemonFiles,
	isRustFile,
	runtimeDepsDiffer,
} from "./classify.ts";
import { type Change, ChangeDetector } from "./detector.ts";
import { gitDirOf, readCheckoutState } from "./git.ts";

export {
	ALL_PARTS,
	changedFiles,
	checkoutClosures,
	classifyChanges,
	importClosure,
	relativeImports,
	runtimeDepsDiffer,
	runtimeImports,
	runtimePackages,
} from "./classify.ts";
export { type Change, ChangeDetector } from "./detector.ts";
export { type CheckoutState, readCheckoutState } from "./git.ts";

export interface CommandResult {
	ok: boolean;
	/** The last part of the output, for the error message. */
	tail: string;
}

/** Runs a shell command in the checkout, appending its output to `logPath`. */
export type CommandRunner = (command: string, options: { cwd: string; logPath: string }) => Promise<CommandResult>;

export interface LiveReloadOptions {
	/** The checkout to follow. Default: the one this file is in; null turns live reload off (tests). */
	root?: string | null;
	/** How often to read the checkout. Default 2 s. */
	pollMs?: number;
	run?: CommandRunner;
	/** Whether the Helm app is installed (only then is it rebuilt). Default: ~/Applications/Helm.app on macOS. */
	appInstalled?: () => boolean;
	/** Whether the user went back to the Rust app, which live reload then leaves alone. Default: `rustAppKept`. */
	rustAppKept?: () => boolean;
	/**
	 * The HELM_HOME the installed app uses when opened from the Dock or Finder (no HELM_HOME in its
	 * environment). Only the helmd on that home and its default socket rebuilds the app. Default: ~/.helm.
	 */
	appHome?: string;
	/**
	 * The command that keeps the checkout's Cargo target a warm seed for new worktrees (`mise run
	 * app:seed`; see the module doc). Default: none (`defaultLiveReloadPlugin` sets it).
	 */
	seedCommand?: string;
	/** Whether worktrees are seeded from this checkout's target here. Default: on macOS. */
	seedSupported?: () => boolean;
	/** The config to use at each change. Default: config.json read again. */
	config?: () => HelmConfig;
	now?: () => number;
}

/** The checkout this module is part of (two levels above src/daemon/), when it is one. */
export function defaultCheckoutRoot(): string | undefined {
	const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
	// An npm install has dist/, no src/, and no .git: live reload is for checkouts only.
	if (!existsSync(join(root, "src/daemon/main.ts"))) return undefined;
	return gitDirOf(root) ? root : undefined;
}

/** Only macOS has an installed `Helm.app` to rebuild; elsewhere live reload skips the app. */
export function defaultAppInstalled(platform: NodeJS.Platform = process.platform, home = homedir()): boolean {
	return platform === "darwin" && existsSync(join(home, "Applications", "Helm.app"));
}

/** Whether `mise run app:install-rust` put the installed app there; `mise run app:install` ends that. */
export function rustAppKept(home = homedir()): boolean {
	return existsSync(join(home, "Applications", ".Helm.app.rust"));
}

/** The production seed command: scripts/app-seed.sh through mise. */
export const SEED_COMMAND = "mise run app:seed";

const TAIL_BYTES = 1500;

/** `/bin/sh -c command` with helmd's environment (minus git's repository variables). */
export const shellRunner: CommandRunner = (command, { cwd, logPath }) =>
	new Promise((done) => {
		const log = createWriteStream(logPath, { flags: "a" });
		log.write(`\n[${new Date().toISOString()}] $ ${command}\n`);
		let tail = "";
		const keep = (chunk: Buffer): void => {
			log.write(chunk);
			tail = (tail + chunk.toString("utf8")).slice(-TAIL_BYTES);
		};
		const child = spawn("/bin/sh", ["-c", command], {
			cwd,
			env: withoutGitRepoEnv(process.env),
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		const finish = (ok: boolean, note?: string): void => {
			if (note) tail = `${tail}\n${note}`.slice(-TAIL_BYTES);
			log.end(`[${new Date().toISOString()}] ${ok ? "ok" : "failed"}${note ? `: ${note}` : ""}\n`);
			done({ ok, tail: tail.trim() });
		};
		child.once("error", (error) => finish(false, error.message));
		child.once("close", (code, signal) => finish(code === 0, code === 0 ? undefined : `exit ${code ?? signal}`));
	});

const short = (commit: string): string => commit.slice(0, 8);

function describe(parts: ReloadParts): string {
	const names = [
		parts.daemon && "helmd",
		parts.extension && "the Pi extension",
		parts.app && "the app",
		parts.deps && "dependencies",
	].filter(Boolean);
	return names.length > 0 ? names.join(", ") : "nothing Helm runs";
}

/** The live-reload runtime (exported for tests; the plugin wraps it). */
export class LiveReload {
	readonly root: string;
	readonly detector: ChangeDetector;
	private readonly ctx: DaemonContext;
	private readonly options: LiveReloadOptions;
	private timer: NodeJS.Timeout | undefined;
	private queue: Change | undefined;
	private applying: Promise<void> | undefined;
	private stopped = false;
	private lastHolding: string | undefined;
	private seeding: Promise<void> | undefined;
	private seedAgain = false;

	constructor(ctx: DaemonContext, root: string, options: LiveReloadOptions = {}) {
		this.ctx = ctx;
		this.root = root;
		this.options = options;
		this.detector = new ChangeDetector({
			branch: () => this.config().dev.branch,
			settleMs: () => this.config().dev.settleSeconds * 1000,
		});
		const initial = readCheckoutState(root);
		this.detector.observe(initial, this.now());
		ctx.info.liveReload = {
			checkout: root,
			branch: this.config().dev.branch,
			...(this.detector.base ? { commit: this.detector.base } : {}),
		};
		if (initial.error) ctx.log.warn(`live reload: ${initial.error}`);
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private config(): HelmConfig {
		return this.options.config?.() ?? this.ctx.config();
	}

	/**
	 * The config as it is on disk now, so `dev.liveReload: false` applies without a restart. When
	 * on, helmd takes the whole file again (`reloadConfig`): `dev.installCommand` for the reload,
	 * and anything else that changed along with the code.
	 */
	private freshConfig(): HelmConfig {
		if (this.options.config) return this.options.config();
		const config = loadConfig(this.ctx.paths.config).config;
		return config.dev.liveReload ? this.ctx.reloadConfig() : config;
	}

	start(): void {
		const tick = (): void => {
			if (this.stopped) return;
			this.poll();
			this.timer = setTimeout(tick, this.options.pollMs ?? 2000);
			this.timer.unref();
		};
		tick();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	/** Read the checkout once (the timer calls it; tests call it directly). */
	poll(): void {
		const change = this.detector.observe(readCheckoutState(this.root), this.now());
		const holding = this.detector.holding;
		if (holding !== this.lastHolding) {
			this.lastHolding = holding;
			if (holding === "operation") this.ctx.log.info("live reload: a git operation is in progress; waiting");
			if (holding === "other-branch")
				this.ctx.log.info(`live reload: the checkout is not on ${this.config().dev.branch}; not following it`);
		}
		if (!change) return;
		if (this.queue) this.queue = { from: this.queue.from, to: change.to };
		else this.queue = change;
		this.drain();
	}

	/** Resolves when every queued change is applied (tests). */
	idle(): Promise<void> {
		return this.applying ?? Promise.resolve();
	}

	/** Resolves when no seed run is going (tests). */
	seedIdle(): Promise<void> {
		return this.seeding ?? Promise.resolve();
	}

	/**
	 * Run `seedCommand` in the background (see the module doc); a request while one runs queues one
	 * more run after it. Never throws; a failure is logged and retried at the next trigger.
	 */
	warmSeed(why: string): void {
		const command = this.options.seedCommand;
		if (!command || this.stopped) return;
		if (!(this.options.seedSupported ?? (() => process.platform === "darwin"))()) return;
		if (!this.config().dev.liveReload || !this.isAppsHelmd()) return;
		if (this.seeding) {
			this.seedAgain = true;
			return;
		}
		const run = this.options.run ?? shellRunner;
		const logPath = join(dirname(this.ctx.paths.log), "live-reload.log");
		this.seeding = (async () => {
			do {
				this.seedAgain = false;
				this.ctx.log.info(`live reload: warming the worktree seed (${why}): ${command}`);
				const result = await run(command, { cwd: this.root, logPath }).catch(
					(error: unknown): CommandResult => ({ ok: false, tail: String(error) }),
				);
				const last = result.tail.split("\n").pop() ?? "";
				if (result.ok) this.ctx.log.info(`live reload: worktree seed: ${last}`);
				else this.ctx.log.warn(`live reload: warming the worktree seed failed (${logPath}): ${last}`);
			} while (this.seedAgain && !this.stopped);
		})().finally(() => {
			this.seeding = undefined;
		});
	}

	private drain(): void {
		if (this.applying) return;
		this.applying = (async () => {
			while (this.queue && !this.stopped) {
				const change = this.queue;
				this.queue = undefined;
				try {
					await this.apply(change);
				} catch (error) {
					this.ctx.log.error("live reload: applying a change failed", error);
				}
			}
		})().finally(() => {
			this.applying = undefined;
		});
	}

	private publish(
		change: Change,
		parts: ReloadParts,
		fields: Omit<DevReloadEvent, "type" | "from" | "to" | "parts" | "seq" | "time">,
	): void {
		this.ctx.publish({ type: "dev.reload", from: change.from, to: change.to, parts, ...fields });
	}

	private async apply(change: Change): Promise<void> {
		const config = this.freshConfig();
		const range = `${short(change.from)}..${short(change.to)}`;
		if (this.ctx.info.liveReload) this.ctx.info.liveReload.commit = change.to;
		if (!config.dev.liveReload) {
			this.ctx.log.info(`live reload: ${range} on ${config.dev.branch}; dev.liveReload is off, ignoring`);
			return;
		}
		const files = await changedFiles(this.root, change.from, change.to);
		const touchesDeps = files === undefined || files.some((f) => f === "package.json" || f === "package-lock.json");
		const runtimeDepsChanged = touchesDeps ? await runtimeDepsDiffer(this.root, change.from, change.to) : false;
		const closures = checkoutClosures(this.root);
		const parts = classifyChanges(files, this.root, closures, { runtimeDepsChanged });
		this.ctx.log.info(
			`live reload: ${range} on ${config.dev.branch} (${files ? `${files.length} files` : "diff unavailable"}) touches ${describe(parts)}`,
		);
		const logPath = join(dirname(this.ctx.paths.log), "live-reload.log");
		const run = this.options.run ?? shellRunner;

		if (parts.deps) {
			this.ctx.log.info(`live reload: installing dependencies: ${config.dev.installCommand}`);
			const result = await run(config.dev.installCommand, { cwd: this.root, logPath });
			if (!result.ok) {
				this.ctx.log.error(`live reload: installing dependencies failed; nothing else applied (${logPath})`);
				this.publish(change, parts, {
					phase: "deps_failed",
					text: `Helm's new code (${range}) needs dependencies that did not install, so it is not loaded. Run \`npm install\` in ${this.root}, then \`helm daemon restart\`.`,
					error: result.tail,
				});
				return;
			}
		}

		if (parts.daemon || parts.extension || parts.deps) {
			this.publish(change, parts, {
				phase: "ready",
				text: `Helm's new code (${range}) is on disk: ${describe(parts)}.`,
			});
		}
		// A helmd restart below stops every child anyway.
		if (parts.extension && !parts.daemon) this.ctx.lifecycle.recycle(range);

		if (parts.app) await this.installApp(change, parts, config, run, logPath, range);
		if (files === undefined || files.some(isRustFile)) this.warmSeed(`app/ changed in ${range}`);

		if (parts.daemon) {
			// First a quiet moment (no agent turn, no tool call running; at most 10 minutes), then running
			// threads pause at their next step boundary; helmd restarts once all have, and resumes them.
			const changes = await this.pendingChanges(change, closures, runtimeDepsChanged);
			const result = this.ctx.lifecycle.restart(`new code ${range}`, { whenQuiet: true, changes });
			const waitingFor = result.pending?.waitingFor ?? [];
			this.publish(change, parts, {
				phase: "restart_pending",
				text:
					waitingFor.length === 0
						? `helmd restarts on the new code (${range}) in a moment.`
						: result.pending?.phase === "waiting"
							? `helmd restarts on the new code (${range}) once no agent turn or tool call runs (now: ${waitingFor.length}); running threads then pause at their next step and resume after it.`
							: `helmd restarts on the new code (${range}) once ${waitingFor.length} running thing(s) pause at their next step; they resume after it.`,
				waitingFor,
			});
		}
	}

	/**
	 * What the pending restart loads: from the code helmd runs (the `from` of a restart already
	 * pending, else this change's) to the new HEAD, the commits and the files that need helmd.
	 */
	private async pendingChanges(
		change: Change,
		closures: ReturnType<typeof checkoutClosures>,
		runtimeDepsChanged: boolean,
	): Promise<PendingChanges> {
		const from = this.ctx.lifecycle.pendingRestart()?.changes?.from ?? change.from;
		const [log, files] = await Promise.all([
			commitLog(this.root, from, change.to),
			changedFiles(this.root, from, change.to),
		]);
		const commits = log ?? [];
		const daemon = files ? daemonFiles(files, this.root, closures, { runtimeDepsChanged }) : [];
		const out: PendingChanges = {
			from,
			to: change.to,
			commits: commits.slice(0, MAX_PENDING_COMMITS),
			files: daemon.slice(0, MAX_PENDING_FILES),
		};
		if (commits.length > MAX_PENDING_COMMITS) out.moreCommits = commits.length - MAX_PENDING_COMMITS;
		if (daemon.length > MAX_PENDING_FILES) out.moreFiles = daemon.length - MAX_PENDING_FILES;
		return out;
	}

	/** Whether this helmd is the one the installed app finds: its default home and socket. */
	private isAppsHelmd(): boolean {
		const appHome = resolve(this.options.appHome ?? join(homedir(), ".helm"));
		const { home, socket } = this.ctx.paths;
		return resolve(home) === appHome && resolve(socket) === socketPath(join(appHome, "run"), "helm.sock");
	}

	private async installApp(
		change: Change,
		parts: ReloadParts,
		config: HelmConfig,
		run: CommandRunner,
		logPath: string,
		range: string,
	): Promise<void> {
		const installed = (this.options.appInstalled ?? (() => defaultAppInstalled()))();
		// The installer quits the running app and relaunches it with this helmd's environment, so
		// the new app connects to this helmd. Another helmd (a test's, or one on a second HELM_HOME)
		// would take the user's app over: Agents 0 and a Orchestrator that cannot start.
		const appsHelmd = this.isAppsHelmd();
		const rust = (this.options.rustAppKept ?? (() => rustAppKept()))();
		if (!config.dev.appInstall || !installed || !appsHelmd || rust) {
			const why = !config.dev.appInstall
				? "dev.appInstall is off"
				: !installed
					? "Helm.app is not installed"
					: !appsHelmd
						? `this helmd (${this.ctx.paths.socket}) is not the one Helm.app connects to`
						: "the Rust app was installed with app:install-rust; mise run app:install ends that";
			this.ctx.log.info(`live reload: the app changed; not rebuilding the app (${why})`);
			return;
		}
		this.ctx.log.info(`live reload: rebuilding the app: ${config.dev.appInstallCommand}`);
		this.publish(change, parts, { phase: "app_building", text: `Rebuilding the Helm app (${range})…` });
		const result = await run(config.dev.appInstallCommand, { cwd: this.root, logPath });
		if (result.ok) {
			this.ctx.log.info("live reload: the app is installed; it relaunches itself when idle");
			this.publish(change, parts, {
				phase: "app_installed",
				text: `The Helm app is rebuilt (${range}); it relaunches itself once its composer is idle.`,
			});
		} else {
			this.ctx.log.error(`live reload: the app build failed; the installed app is unchanged (${logPath})`);
			this.publish(change, parts, {
				phase: "app_failed",
				text: `The Helm app did not build (${range}); the installed app is unchanged. Details: ${logPath}`,
				error: result.tail,
			});
		}
	}
}

export function liveReloadPlugin(options: LiveReloadOptions = {}): DaemonPlugin {
	return (ctx) => {
		const root = options.root === undefined ? defaultCheckoutRoot() : (options.root ?? undefined);
		if (!root) {
			ctx.log.info("live reload: off (helmd does not run from a git checkout)");
			return undefined;
		}
		const live = new LiveReload(ctx, root, options);
		// Start once helmd is up (plugins run before it listens).
		const off = ctx.onEvent((event) => {
			if (event.type !== "daemon.started") return;
			off();
			const dev = ctx.config().dev;
			ctx.log.info(
				`live reload: following ${dev.branch} in ${root}${dev.liveReload ? "" : " (dev.liveReload is off: changes are ignored)"}`,
			);
			live.start();
			live.warmSeed("helmd started");
		});
		return () => {
			off();
			live.stop();
		};
	};
}

export const defaultLiveReloadPlugin: DaemonPlugin = liveReloadPlugin({ seedCommand: SEED_COMMAND });
