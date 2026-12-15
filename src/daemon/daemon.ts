/**
 * startDaemon(): assemble helmd. Takes the pid lock, opens the store and logs, registers core
 * handlers, runs plugins (WP2's supervisor), stubs the remaining methods, marks interrupted
 * threads, listens on the socket, and shuts down cleanly on a signal or `shutdown`.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createPiChild } from "../pi-child/rpc-child.ts";
import type { PiChildFactory } from "../pi-child/types.ts";
import type { HelmEvent, HelmEventInput } from "../protocol/events.ts";
import type { DaemonInfo } from "../protocol/methods.ts";
import { helmVersion } from "../protocol/version.ts";
import { type LoadedConfig, loadConfig } from "../store/config.ts";
import { EventLog } from "../store/event-log.ts";
import { ensureDir, writeFileAtomic } from "../store/fs.ts";
import { migrateAgents } from "../store/migrate-agents.ts";
import { type HelmPaths, helmPaths, MAX_SOCKET_PATH_BYTES, resolveHelmHome } from "../store/paths.ts";
import { migrateLegacyProfiles, migrateProfilesSplit } from "../store/profiles.ts";
import { RoutingLog } from "../store/routing-log.ts";
import { HelmStore } from "../store/store.ts";
import { type Clock, systemClock } from "./clock.ts";
import type { DaemonContext, DaemonPlugin, Disposer, RuntimeStats, ShutdownOptions, TokenRegistry } from "./context.ts";
import { registerCoreHandlers } from "./core-handlers.ts";
import { Lifecycle } from "./lifecycle.ts";
import { acquirePidLock, DaemonAlreadyRunningError, probeSocket } from "./lock.ts";
import { createFileLogger, type Logger } from "./log.ts";
import { NetworkMonitor, type NetworkMonitorOptions } from "./network.ts";
import { type ListPiModels, ProviderMapper } from "./provider-map.ts";
import { HandlerRegistry } from "./registry.ts";
import { redactDeep } from "./secrets/redact.ts";
import { HelmServer } from "./server.ts";

export interface StartDaemonOptions {
	/** HELM_HOME; default from the environment. */
	home?: string;
	/** Environment used for HELM_SOCKET and defaults. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	plugins?: DaemonPlugin[];
	piChildFactory?: PiChildFactory;
	/** Runs `pi --list-models` for the provider map's id fallback (`provider-map.ts`); tests inject it. */
	listPiModels?: ListPiModels;
	/**
	 * A restart's timeouts (tests): waiting for a quiet moment, pausing, then stopping. Default
	 * `QUIET_WAIT_MS`, `PAUSE_TIMEOUT_MS`, `STOP_TIMEOUT_MS`.
	 */
	restartTimeouts?: { quietMs?: number; pauseMs?: number; stopMs?: number };
	logger?: Logger;
	/** Echo the log to stderr. */
	foreground?: boolean;
	/** Install SIGTERM/SIGINT/SIGHUP handlers. Default false (main.ts sets it). */
	handleSignals?: boolean;
	/** Time each plugin disposer gets on shutdown. Default 15 s (with `force`, at most 5 s). */
	disposeTimeoutMs?: number;
	/** The connectivity monitor's probe and backoff (tests inject a fake probe). */
	network?: Pick<NetworkMonitorOptions, "probe" | "backoffMs">;
	/** The time source of helmd's timers (`ctx.clock`). Default the system clock; tests pass a `ManualClock`. */
	clock?: Clock;
}

export interface RunningDaemon {
	readonly ctx: DaemonContext;
	readonly paths: HelmPaths;
	/** Resolves when the daemon has shut down. */
	readonly closed: Promise<void>;
	/**
	 * Set when helmd shut down to restart (`daemon.restart`, live reload): the entry point starts
	 * the successor once the socket and the pid lock are free.
	 */
	readonly restartRequested: boolean;
	shutdown(reason?: string, options?: ShutdownOptions): Promise<void>;
}

class Tokens implements TokenRegistry {
	private readonly tokens = new Map<string, string>();
	private readonly onRevoke: (threadId: string) => void;
	constructor(onRevoke: (threadId: string) => void) {
		this.onRevoke = onRevoke;
	}
	issue(threadId: string): string {
		let token = this.tokens.get(threadId);
		if (!token) {
			token = randomBytes(24).toString("base64url");
			this.tokens.set(threadId, token);
		}
		return token;
	}
	verify(threadId: string, token: string): boolean {
		const expected = this.tokens.get(threadId);
		if (!expected || typeof token !== "string") return false;
		const a = Buffer.from(expected);
		const b = Buffer.from(token);
		// timingSafeEqual throws on buffers of different byte lengths (e.g. a non-ASCII token).
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}
	/** Forget the thread's token and close the connections it authenticated. */
	revoke(threadId: string): void {
		this.tokens.delete(threadId);
		this.onRevoke(threadId);
	}
}

export { DaemonAlreadyRunningError };

export async function startDaemon(options: StartDaemonOptions = {}): Promise<RunningDaemon> {
	const env = options.env ?? process.env;
	const home = options.home ?? resolveHelmHome(env);
	const paths = helmPaths(home, env);
	if (Buffer.byteLength(paths.socket) > MAX_SOCKET_PATH_BYTES) {
		throw new Error(
			`socket path is ${Buffer.byteLength(paths.socket)} bytes, over the ${MAX_SOCKET_PATH_BYTES}-byte limit: ${paths.socket}. Set HELM_SOCKET to a shorter path.`,
		);
	}
	ensureDir(paths.home, 0o700);
	// mkdir's mode does not apply to an existing directory (e.g. one `helm` created with the umask).
	try {
		chmodSync(paths.home, 0o700);
	} catch {
		// not ours to change (e.g. owned by another user); the run dir below is still private
	}
	ensureDir(paths.runDir, 0o700);

	const releaseLock = acquirePidLock(paths.pid);
	try {
		// A probe that times out is a listener too slow to answer, not a stale file: never take its socket.
		const probe = await probeSocket(paths.socket);
		if (probe !== "dead") {
			throw new DaemonAlreadyRunningError(
				undefined,
				`socket ${paths.socket} is ${probe === "alive" ? "answering" : "held by a process that does not answer in time"}`,
			);
		}
		rmSync(paths.socket, { force: true });
	} catch (error) {
		releaseLock();
		throw error;
	}

	const log = options.logger ?? createFileLogger({ path: paths.log, echo: options.foreground === true });
	let server: HelmServer | undefined;
	try {
		let loaded: LoadedConfig = loadConfig(paths.config);
		for (const warning of loaded.warnings) log.warn(warning);
		try {
			const moved = migrateLegacyProfiles(paths);
			if (moved) log.info(`profiles: ${moved}`);
		} catch (error) {
			log.warn(`profiles: moving the old charters directory failed: ${(error as Error).message}`);
		}
		try {
			const split = migrateProfilesSplit(paths);
			if (split) log.info(`profiles: ${split}`);
		} catch (error) {
			log.warn(`profiles: splitting profiles.json failed: ${(error as Error).message}`);
		}
		// agents/ → agents/ (docs/design/agents-rename.md, section 4). A failure stops the start:
		// the marker lets the next start resume, and guessing on a half-moved home could lose state.
		const migrated = migrateAgents(paths.home, { log: (line) => log.info(line) });
		if (migrated.ran.length > 0) log.info(`agents rename: done (${migrated.ran.join(", ")})`);
		const store = new HelmStore(paths);
		for (const issue of store.loadIssues) log.warn(`could not read ${issue.path}: ${issue.error}`);
		const events = new EventLog(paths.events);
		const routing = new RoutingLog(paths.routing);
		const handlers = new HandlerRegistry();
		const tokens = new Tokens((threadId) => server?.dropThread(threadId));
		const listeners = new Set<(event: HelmEvent) => void>();
		let statsProvider: () => RuntimeStats = () => ({ waiting: 0, processes: 0 });
		const info: DaemonInfo = {
			pid: process.pid,
			version: helmVersion(),
			startedAt: new Date().toISOString(),
			home: paths.home,
			socket: paths.socket,
		};

		let shutdownPromise: Promise<void> | undefined;
		let resolveClosed!: () => void;
		const closed = new Promise<void>((resolve) => {
			resolveClosed = resolve;
		});
		const disposers: Disposer[] = [];
		let restartRequested = false;
		const lifecycle = new Lifecycle({
			log,
			...(options.restartTimeouts?.pauseMs !== undefined ? { pauseTimeoutMs: options.restartTimeouts.pauseMs } : {}),
			...(options.restartTimeouts?.stopMs !== undefined ? { stopTimeoutMs: options.restartTimeouts.stopMs } : {}),
			...(options.restartTimeouts?.quietMs !== undefined ? { quietWaitMs: options.restartTimeouts.quietMs } : {}),
			restartNow: (reason) => {
				void ctx.shutdown(`restart: ${reason}`, { restart: true });
			},
			onRestartEvent: (event) => {
				ctx.publish(event);
			},
			schedulePath: paths.restartSchedule,
		});

		const clock = options.clock ?? systemClock;
		const network = new NetworkMonitor({
			...options.network,
			clock,
			log,
			onChange: (status, offlineSince) => {
				try {
					ctx.publish({ type: "network.changed", network: status, ...(offlineSince ? { offlineSince } : {}) });
				} catch (error) {
					log.error("could not publish network.changed", error);
				}
			},
		});

		const providerMapper = new ProviderMapper({
			paths,
			configLocal: paths.configLocal,
			cachePath: paths.piModelsCache,
			runDir: paths.runDir,
			log,
			env,
			...(options.listPiModels ? { listModels: options.listPiModels } : {}),
		});
		void providerMapper.refresh();
		const ctx: DaemonContext = {
			info,
			paths,
			store,
			events,
			routing,
			handlers,
			tokens,
			log,
			piChildFactory: providerMapper.wrap(options.piChildFactory ?? createPiChild),
			config: () => loaded.config,
			configWarnings: () => loaded.warnings,
			reloadConfig: () => {
				loaded = loadConfig(paths.config);
				for (const warning of loaded.warnings) log.warn(warning);
				return loaded.config;
			},
			publish: (input: HelmEventInput) => {
				// Resolved secret values never reach events.jsonl or subscribers.
				const event = events.append(redactDeep(input));
				for (const listener of [...listeners]) {
					try {
						listener(event);
					} catch (error) {
						log.error(`event listener failed on ${event.type}`, error);
					}
				}
				return event;
			},
			onEvent: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			runtimeStats: () => statsProvider(),
			connections: () => server?.connectionInfos() ?? [],
			setRuntimeStats: (provider) => {
				statsProvider = provider;
			},
			lifecycle,
			network,
			clock,
			shutdown: (reason, shutdownOptions = {}) => {
				shutdownPromise ??= (async () => {
					log.info(`shutting down${shutdownOptions.force ? " (forced)" : ""}: ${reason}`);
					lifecycle.dispose();
					network.dispose();
					if (shutdownOptions.restart) restartRequested = true;
					// Stopped on purpose: connected Orchestrator instances must not start helmd again on their own (that
					// would wake every interrupted agent right after `helm daemon stop`). A crash leaves
					// no marker, so clients still bring helmd back after one. A restart leaves none
					// either: the successor starts at once, and should it fail, clients start helmd.
					if (!shutdownOptions.restart) {
						try {
							writeFileAtomic(paths.stopped, `${JSON.stringify({ reason, time: new Date().toISOString() })}\n`);
						} catch (error) {
							log.error("could not write the stopped marker", error);
						}
					}
					try {
						ctx.publish({ type: "daemon.stopping", reason });
					} catch (error) {
						log.error("could not publish daemon.stopping", error);
					}
					const configured = options.disposeTimeoutMs ?? 15_000;
					const timeoutMs = shutdownOptions.force ? Math.min(configured, 5000) : configured;
					for (const dispose of disposers.reverse()) {
						try {
							await Promise.race([
								Promise.resolve(dispose(shutdownOptions)),
								new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
							]);
						} catch (error) {
							log.error("plugin dispose failed", error);
						}
					}
					await server?.close(paths.socket);
					releaseLock();
					log.info("stopped");
					resolveClosed();
				})();
				return shutdownPromise;
			},
		};

		registerCoreHandlers(handlers, ctx);
		for (const plugin of options.plugins ?? []) {
			const dispose = await plugin(ctx);
			if (dispose) disposers.push(dispose);
		}
		handlers.stubRemaining();

		// A thread helmd stopped while it was pausing (a crash, or the restart's hard timeout) is paused
		// rather than interrupted: its pause stands, and the resume continues the run.
		for (const thread of store.listThreads()) {
			if (thread.state !== "running" || !thread.pause) continue;
			store.updateThread(thread.id, { state: "paused", pause: { ...thread.pause, midRun: true } });
			ctx.publish({
				type: "thread.state",
				agentId: thread.agentId,
				threadId: thread.id,
				state: "paused",
				prev: "running",
				pause: { ...thread.pause, midRun: true },
				...(thread.pause.reason === "restart" ? { restart: "paused" as const } : {}),
			});
		}
		// Threads the restart paused (and, from a helmd before first-class pauses, a draining restart):
		// the supervisor resumes them on `daemon.started`. A user's pause stays.
		const resumed = store
			.listThreads()
			.filter(
				(t) =>
					t.state !== "archived" &&
					((t.state === "paused" && t.pause?.reason === "restart") || t.pausedForRestart !== undefined),
			)
			.map((t) => t.id);
		const interrupted = store.markInterrupted();
		for (const thread of interrupted) {
			ctx.publish({
				type: "thread.state",
				agentId: thread.agentId,
				threadId: thread.id,
				state: "interrupted",
				prev: "running",
			});
		}

		server = new HelmServer(ctx);
		await server.listen(paths.socket);
		rmSync(paths.stopped, { force: true });
		ctx.publish({
			type: "daemon.started",
			pid: process.pid,
			version: info.version,
			interrupted: interrupted.map((t) => t.id),
			...(resumed.length > 0 ? { resumed } : {}),
		});
		log.info(
			`helmd ${info.version} listening on ${paths.socket} (pid ${process.pid}, ${store.listAgents().length} agents, ${interrupted.length} interrupted${resumed.length > 0 ? `, ${resumed.length} resumed after the restart` : ""})`,
		);
		lifecycle.restoreSchedule();

		if (options.handleSignals) {
			const onSignal = (signal: string): void => {
				void ctx.shutdown(`signal ${signal}`);
			};
			for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, onSignal);
			void closed.then(() => {
				for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.off(signal, onSignal);
			});
		}

		return {
			ctx,
			paths,
			closed,
			get restartRequested() {
				return restartRequested;
			},
			shutdown: (reason = "requested", shutdownOptions) => ctx.shutdown(reason, shutdownOptions),
		};
	} catch (error) {
		await server?.close(paths.socket).catch(() => undefined);
		releaseLock();
		throw error;
	}
}
