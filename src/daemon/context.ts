/**
 * What helmd gives method handlers and plugins. WP2's supervisor is a DaemonPlugin: it receives
 * a DaemonContext, registers handlers on `ctx.handlers`, and returns a disposer that stops its
 * children on shutdown.
 */

import type { PiChildFactory } from "../pi-child/types.ts";
import type { HelmConfig } from "../protocol/config.ts";
import type { HelmEvent, HelmEventInput } from "../protocol/events.ts";
import type { DaemonInfo } from "../protocol/methods.ts";
import type { Agent, HelmRole, Thread } from "../protocol/model.ts";
import type { EventLog } from "../store/event-log.ts";
import type { HelmPaths } from "../store/paths.ts";
import type { RoutingLog } from "../store/routing-log.ts";
import type { HelmStore } from "../store/store.ts";
import type { Clock } from "./clock.ts";
import type { Lifecycle } from "./lifecycle.ts";
import type { Logger } from "./log.ts";
import type { NetworkMonitor } from "./network.ts";
import type { HandlerRegistry } from "./registry.ts";

/** The identified peer of one socket connection. */
export interface ConnectionInfo {
	id: string;
	role: HelmRole;
	/** For agent and thread connections. */
	threadId?: string;
	agentId?: string;
	/** Process id the client gave in `hello` (`client.pid`), if any. */
	pid?: number;
	/** Client name the client gave in `hello` (`client.name`), if any. */
	clientName?: string;
}

/** Child tokens: helmd issues one per thread and checks it in `hello`. */
export interface TokenRegistry {
	/** Issue (or return the existing) token for a thread. Put it in the child's `HELM_TOKEN`. */
	issue(threadId: string): string;
	/** Thread id the token belongs to, if any. */
	verify(threadId: string, token: string): boolean;
	revoke(threadId: string): void;
}

export interface DaemonContext {
	readonly info: DaemonInfo;
	readonly paths: HelmPaths;
	readonly store: HelmStore;
	readonly events: EventLog;
	readonly routing: RoutingLog;
	readonly handlers: HandlerRegistry;
	readonly tokens: TokenRegistry;
	readonly log: Logger;
	/** Creates Pi children. Real by default; tests pass the fake. */
	readonly piChildFactory: PiChildFactory;
	/** Current config (re-read by `reloadConfig`). */
	config(): HelmConfig;
	configWarnings(): string[];
	reloadConfig(): HelmConfig;
	/** Append an event to the log and push it to subscribers. Returns the stored event. */
	publish(event: HelmEventInput): HelmEvent;
	/** Listen to every published event in-process (e.g. to rewrite the global digest). */
	onEvent(listener: (event: HelmEvent) => void): () => void;
	/**
	 * Live counters the supervisor owns; `status` reports them. The skeleton returns zeros until
	 * a plugin calls `setRuntimeStats`.
	 */
	runtimeStats(): RuntimeStats;
	setRuntimeStats(provider: () => RuntimeStats): void;
	/** The identified socket connections right now (WP10: the Orchestrator host checks for a terminal Orchestrator). */
	connections(): ConnectionInfo[];
	/** Begin a clean shutdown (same as the `shutdown` method). */
	shutdown(reason: string, options?: ShutdownOptions): Promise<void>;
	/**
	 * Busy checks, Pi-process recycling, and helmd restarts (now or when idle). The supervisor and
	 * the Orchestrator host register what they run; live reload and `daemon.restart` use it.
	 */
	readonly lifecycle: Lifecycle;
	/**
	 * The connectivity monitor (docs/DESIGN.md "Offline"): whether helmd can reach the provider,
	 * checked when a call fails on a network error and with backoff while offline.
	 */
	readonly network: NetworkMonitor;
	/** The time source of helmd's timers (`clock.ts`): the system clock, or a test's manual clock. */
	readonly clock: Clock;
}

export interface RuntimeStats {
	/** Turns waiting for a slot under limits.maxRunningThreads. */
	waiting: number;
	/** Live Pi child processes. */
	processes: number;
}

/** How helmd shuts down. */
export interface ShutdownOptions {
	/** Do not wait for orderly child stops beyond a short deadline (`shutdown { force: true }`). */
	force?: boolean;
	/**
	 * A restart: no stopped marker (clients wait for the successor instead of staying away), and
	 * `RunningDaemon.restartRequested` tells the entry point to start the successor.
	 */
	restart?: boolean;
}

/** A unit of helmd functionality. Returns an optional disposer run on shutdown (in reverse order). */
export type DaemonPlugin = (ctx: DaemonContext) => Disposer | undefined | Promise<Disposer | undefined>;
export type Disposer = (options: ShutdownOptions) => void | Promise<void>;

/** Scoping helpers shared by handlers. */
export interface Scoped {
	agent: Agent;
	thread?: Thread;
}
