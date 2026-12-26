/**
 * helmd's lifecycle hooks: what is busy right now, recycling Pi processes after Helm's extension
 * code changed, and restarting helmd itself (`helm daemon restart`, live reload), optionally at a
 * set time (`--at`).
 *
 * A restart (docs/DESIGN.md "Restart") tells the pausers (the supervisor) to start no new turns
 * (messages wait on disk) and to pause every running thread at its next step boundary: the model
 * step and tool calls in flight finish, the next model call does not start. helmd restarts once no
 * busy check names anything (the supervisor names threads with a run in progress; the Orchestrator
 * host names the hosted Orchestrator while it runs or shows a dialog). Past `PAUSE_TIMEOUT_MS` the
 * pausers stop what still runs (Pi's abort); past `STOP_TIMEOUT_MS` more helmd restarts anyway.
 * The paused threads resume on the next helmd (or right away when the restart is cancelled).
 *
 * A restart can first wait for a quiet moment (`whenQuiet`, live reload): phase `waiting` until no
 * quiet check names anything (no agent turn runs, no thread is inside a tool call), at most
 * `quietWaitMs` (`QUIET_WAIT_MS`); then it pauses as above. Nothing is paused while it waits, so an
 * agent's turn is never held up by a restart it did not ask for unless the wait runs out.
 *
 * What happens when is written in Telos (`src/daemon/restart/restart.telos`); this file is what it
 * works on: the checks, the pausers, the events and the saved schedule.
 */

import { rmSync } from "node:fs";
import type { HelmEvent } from "../protocol/events.ts";
import type { PendingChanges } from "../protocol/config.ts";
import type { PendingRestart } from "../protocol/methods.ts";
import { readJson, writeJsonAtomic } from "../store/fs.ts";
import { MAX_TIMER_MS, PendingRestartRun, type RestartHost } from "./restart/index.ts";

/** Names what is busy (thread ids, "dispatch"); empty when idle. */
export type BusyCheck = () => string[];

export interface LifecycleOptions {
	/** How long a restart waits for running threads to reach their step boundary before stopping them. Default `PAUSE_TIMEOUT_MS`. */
	pauseTimeoutMs?: number;
	/** After stopping them, how long before helmd restarts anyway. Default `STOP_TIMEOUT_MS`. */
	stopTimeoutMs?: number;
	pollMs?: number;
	now?: () => number;
	log: { info(message: string): void; warn(message: string, error?: unknown): void };
	/** Restart helmd now: shut down without the stopped marker, then start the successor. */
	restartNow: (reason: string) => void;
	/** Called when a restart is scheduled, moves on, waits for something else, is cancelled or happens. */
	onRestartEvent?: (event: RestartEventInput) => void;
	/** Where a scheduled restart is kept, so a helmd that crashes still restarts at that time (`restoreSchedule`). */
	schedulePath?: string;
	/** The longest a `whenQuiet` restart waits for a quiet moment before it pauses what runs. Default `QUIET_WAIT_MS`. */
	quietWaitMs?: number;
}

export type RestartEventInput = Omit<Extract<HelmEvent, { type: "daemon.restart" }>, "seq" | "time">;

/**
 * Takes part in restarts (the supervisor). `pause`: start no new turns (messages wait on disk) and
 * pause every running thread at its next step boundary. `stop`: the safety timeout passed; stop
 * what still runs now (Pi's abort), to be resumed all the same. `resume`: the restart was
 * cancelled; resume what the restart paused and start what waited.
 */
export interface Pauser {
	pause(): void;
	stop(): void;
	resume(): void;
	/** Threads resumed after the last restart that have not started again (`status.daemon.resuming`). */
	resuming?(): string[];
}

export interface RestartOptions {
	/** Epoch ms: begin then rather than now. */
	at?: number;
	/**
	 * Wait for a quiet moment first (no agent turn, no tool call running; the quiet checks), at most
	 * `quietWaitMs`, before pausing anything. Live reload's restarts do; `helm daemon restart` does not.
	 */
	whenQuiet?: boolean;
	/** Live reload: the new code the restart loads (replaces what a pending restart had). */
	changes?: PendingChanges;
}

/** How long a `whenQuiet` restart waits for a quiet moment before it pauses what runs anyway. */
export const QUIET_WAIT_MS = 10 * 60 * 1000;

/** How long a restart waits for running threads to reach a step boundary before it stops them. */
export const PAUSE_TIMEOUT_MS = 90 * 1000;
/** After stopping what still ran, how long before helmd restarts anyway. */
export const STOP_TIMEOUT_MS = 30 * 1000;
/** How often a pending restart looks at what runs. */
const POLL_MS = 1000;
/** A later `at` is refused: the longest that one `setTimeout` takes. */
export const MAX_SCHEDULE_MS = MAX_TIMER_MS;

interface SavedSchedule {
	reason: string;
	at: string;
}

/** The hooks plugins register with, and the restart scheduling (`ctx.lifecycle`). */
export class Lifecycle {
	private readonly options: LifecycleOptions;
	private readonly checks = new Map<number, { name: string; check: BusyCheck }>();
	private readonly quietChecks = new Map<number, { name: string; check: BusyCheck }>();
	private readonly recyclers = new Map<number, (reason: string) => void>();
	private readonly pausers = new Map<number, Pauser>();
	private nextId = 1;
	private pending: PendingRestartRun | undefined;
	/** Live reload: the new code that the pending restart loads. */
	private changes: PendingChanges | undefined;

	constructor(options: LifecycleOptions) {
		this.options = options;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** Register a busy check; returns its remover. */
	addBusyCheck(name: string, check: BusyCheck): () => void {
		const id = this.nextId++;
		this.checks.set(id, { name, check });
		return () => this.checks.delete(id);
	}

	/**
	 * Register a quiet check: names what a `whenQuiet` restart should not interrupt right now (agent
	 * turns, tool calls in flight). Returns its remover.
	 */
	addQuietCheck(name: string, check: BusyCheck): () => void {
		const id = this.nextId++;
		this.quietChecks.set(id, { name, check });
		return () => this.quietChecks.delete(id);
	}

	/** What keeps it from being quiet right now, over all quiet checks; empty when quiet. */
	unquiet(): string[] {
		return this.collect(this.quietChecks);
	}

	/**
	 * Something a quiet check looks at may have changed (a tool call or a turn ended): a restart
	 * waiting for a quiet moment looks again on the next tick rather than at its next poll.
	 */
	quietMayHaveChanged(): void {
		if (this.pending?.shown?.phase === "waiting") this.pending.lookSoon();
	}

	/** Everything busy right now, over all checks. */
	busy(): string[] {
		return this.collect(this.checks);
	}

	private collect(checks: Map<number, { name: string; check: BusyCheck }>): string[] {
		const out: string[] = [];
		for (const { name, check } of checks.values()) {
			try {
				out.push(...check());
			} catch (error) {
				this.options.log.warn(`busy check ${name} failed`, error);
				out.push(`${name} (check failed)`);
			}
		}
		return out;
	}

	/**
	 * Register a recycler: called when Helm's extension code changed, it stops the Pi processes
	 * it owns that are idle (they start again on the new code with the next message) and marks the
	 * busy ones to stop when they next go idle.
	 */
	addRecycler(recycle: (reason: string) => void): () => void {
		const id = this.nextId++;
		this.recyclers.set(id, recycle);
		return () => this.recyclers.delete(id);
	}

	recycle(reason: string): void {
		for (const recycle of this.recyclers.values()) {
			try {
				recycle(reason);
			} catch (error) {
				this.options.log.warn("recycling Pi processes failed", error);
			}
		}
	}

	/** Register a pauser (restarts); returns its remover. A restart under way is joined at once. */
	addPauser(pauser: Pauser): () => void {
		const id = this.nextId++;
		this.pausers.set(id, pauser);
		if (this.pending?.shown?.phase === "pausing") this.call(pauser, "pause");
		return () => this.pausers.delete(id);
	}

	/** Threads the pausers resume after the restart that paused them, until each has started again. */
	resuming(): string[] {
		return [...this.pausers.values()].flatMap((p) => p.resuming?.() ?? []);
	}

	private call(pauser: Pauser, what: "pause" | "stop" | "resume"): void {
		try {
			pauser[what]();
		} catch (error) {
			this.options.log.warn(`pauser ${what} failed`, error);
		}
	}

	private tellPausers(what: "pause" | "stop" | "resume"): void {
		for (const pauser of this.pausers.values()) this.call(pauser, what);
	}

	/**
	 * Restart helmd (docs/DESIGN.md "Restart"): pause every running thread at its next step
	 * boundary, then restart once nothing is busy; at `at` when given. Returns `restarting` when
	 * nothing ran (helmd restarts right away). A second request joins a pending one: reasons add up
	 * and the earlier time wins.
	 */
	restart(reason: string, options: RestartOptions = {}): { restarting: boolean; pending?: PendingRestart } {
		const at = options.at !== undefined && options.at > this.now() ? options.at : undefined;
		const asked = { reason, at, whenQuiet: options.whenQuiet };
		if (options.changes || !this.pending) this.changes = options.changes;
		if (this.pending) this.pending.ask(asked);
		else {
			const limits = {
				quiet: this.options.quietWaitMs ?? QUIET_WAIT_MS,
				pause: this.options.pauseTimeoutMs ?? PAUSE_TIMEOUT_MS,
				stop: this.options.stopTimeoutMs ?? STOP_TIMEOUT_MS,
				poll: this.options.pollMs ?? POLL_MS,
			};
			this.pending = new PendingRestartRun(asked, limits, this.restartHost(), this.options.now);
			this.pending.run();
		}
		const pending = this.pendingRestart();
		return pending ? { restarting: false, pending } : { restarting: true };
	}

	/** What a pending restart asks for (`src/daemon/restart`, where the rules are). */
	private restartHost(): RestartHost {
		return {
			turns: () => this.unquiet(),
			busy: () => this.busy(),
			tellPausers: (what) => this.tellPausers(what),
			announce: () => {
				const shown = this.pending?.shown;
				if (!shown) return;
				const { phase, reason } = shown;
				this.emit({ type: "daemon.restart", phase, reason, pending: this.pendingRestart() });
			},
			cancelled: (reason) => {
				this.pending = undefined;
				this.emit({ type: "daemon.restart", phase: "cancelled", reason });
			},
			restart: (reason) => {
				this.pending = undefined;
				this.emit({ type: "daemon.restart", phase: "restarting", reason });
				this.options.restartNow(reason);
			},
			failed: (error) => {
				this.pending = undefined;
				this.options.log.warn("the restart is off, because its rules failed", error);
				this.tellPausers("resume");
			},
			saveSchedule: (reason, at) => this.save(reason, at),
			clearSchedule: () => this.unsave(),
			log: this.options.log,
		};
	}

	pendingRestart(): PendingRestart | undefined {
		const shown = this.pending?.shown;
		if (!shown) return undefined;
		const { phase, reason, asked, at, deadline } = shown;
		// Looked up now rather than at the last poll, so status is never a second behind.
		const waitingFor = phase === "scheduled" ? [] : phase === "waiting" ? this.unquiet() : this.busy();
		return {
			reason,
			since: new Date(asked).toISOString(),
			waitingFor,
			phase,
			...(at !== undefined ? { at: new Date(at).toISOString() } : {}),
			...(deadline !== undefined ? { deadline: new Date(deadline).toISOString() } : {}),
			...(this.changes ? { changes: this.changes } : {}),
		};
	}

	cancelRestart(): boolean {
		if (!this.pending) return false;
		this.pending.cancel();
		return true;
	}

	/**
	 * On start: a restart scheduled for later by a helmd that stopped (or crashed) before it is
	 * scheduled again; one whose time has passed is dropped (this start did it).
	 */
	restoreSchedule(): void {
		const path = this.options.schedulePath;
		if (!path) return;
		const saved = readJson<SavedSchedule>(path);
		const at = saved ? Date.parse(saved.at) : Number.NaN;
		if (!saved || !Number.isFinite(at) || at <= this.now() || typeof saved.reason !== "string") {
			this.unsave();
			return;
		}
		this.restart(saved.reason, { at });
	}

	private save(reason: string, at: number): void {
		const path = this.options.schedulePath;
		if (!path) return;
		const saved: SavedSchedule = { reason, at: new Date(at).toISOString() };
		try {
			writeJsonAtomic(path, saved);
		} catch (error) {
			this.options.log.warn("could not save the restart schedule", error);
		}
	}

	private unsave(): void {
		const path = this.options.schedulePath;
		if (path) rmSync(path, { force: true });
	}

	private emit(event: RestartEventInput): void {
		try {
			this.options.onRestartEvent?.(event);
		} catch (error) {
			this.options.log.warn("could not publish the restart event", error);
		}
	}

	/**
	 * helmd shuts down: stop the timers. Pausers are not told to resume (shutdown stops their work
	 * anyway; paused threads resume on the next start), and a saved schedule stays for the next start.
	 */
	dispose(): void {
		this.pending?.dispose();
		this.pending = undefined;
	}
}
