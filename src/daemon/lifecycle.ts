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
 */

import { rmSync } from "node:fs";
import type { HelmEvent } from "../protocol/events.ts";
import type { PendingRestart } from "../protocol/methods.ts";
import { readJson, writeJsonAtomic } from "../store/fs.ts";

/** Names what is busy (thread ids, "dispatch"); empty when idle. */
export type BusyCheck = () => string[];

export interface WhenIdleOptions {
	busy: () => string[];
	/** How long nothing may run before `action` fires. */
	quietMs: () => number;
	/** How often to look. Default 1 s. */
	pollMs?: number;
	now?: () => number;
	/** Called when the list of busy things changes (for logs and events). */
	onWaiting?: (waitingFor: string[]) => void;
	action: () => void;
}

/**
 * Fires `action` once, after `busy()` has been empty for `quietMs()` without a break. Polls; a
 * busy look restarts the quiet period.
 */
export class WhenIdle {
	private readonly options: WhenIdleOptions;
	private timer: NodeJS.Timeout | undefined;
	private quietSince: number | undefined;
	private last: string[] = [];
	private done = false;

	constructor(options: WhenIdleOptions) {
		this.options = options;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** Take the first look on the next tick (so a caller can answer before `action` runs). */
	start(): this {
		this.timer = setTimeout(() => this.check(), 0);
		this.timer.unref();
		return this;
	}

	/** What runs right now, as of the last look. */
	waitingFor(): string[] {
		return [...this.last];
	}

	get finished(): boolean {
		return this.done;
	}

	cancel(): void {
		this.done = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	/** Look now (also called by the poll timer). Exposed for tests. */
	check(): void {
		if (this.done) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		let busy: string[];
		try {
			busy = this.options.busy();
		} catch {
			busy = ["(busy check failed)"];
		}
		if (busy.join("\n") !== this.last.join("\n")) {
			this.last = busy;
			this.options.onWaiting?.(busy);
		}
		const now = this.now();
		if (busy.length > 0) this.quietSince = undefined;
		else {
			this.quietSince ??= now;
			if (now - this.quietSince >= this.options.quietMs()) {
				this.done = true;
				this.options.action();
				return;
			}
		}
		this.timer = setTimeout(() => this.check(), this.options.pollMs ?? 1000);
		this.timer.unref();
	}
}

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
	/** Called when the list of things a pending restart waits for changes. */
	onPending?: (pending: PendingRestart) => void;
	/** Called when a restart is scheduled, moves on, waits for something else, is cancelled or happens. */
	onRestartEvent?: (event: RestartEventInput) => void;
	/** Where a scheduled restart is kept, so a helmd that crashes still restarts at that time (`restoreSchedule`). */
	schedulePath?: string;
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
}

/** How long a restart waits for running threads to reach a step boundary before it stops them. */
export const PAUSE_TIMEOUT_MS = 90 * 1000;
/** After stopping what still ran, how long before helmd restarts anyway. */
export const STOP_TIMEOUT_MS = 30 * 1000;
/** The longest `setTimeout` takes; a later `at` is refused. */
export const MAX_SCHEDULE_MS = 2 ** 31 - 1;

interface PendingEntry {
	reason: string;
	since: string;
	phase: "scheduled" | "pausing";
	at?: number;
	/** Phase `pausing`: when what still runs is stopped. */
	deadline?: number;
	gate?: WhenIdle;
	timers: NodeJS.Timeout[];
	/** Pausers were told to pause (so they must hear `resume` on cancel). */
	paused: boolean;
}

interface SavedSchedule {
	reason: string;
	since: string;
	at: string;
}

/** The hooks plugins register with, and the restart scheduling (`ctx.lifecycle`). */
export class Lifecycle {
	private readonly options: LifecycleOptions;
	private readonly checks = new Map<number, { name: string; check: BusyCheck }>();
	private readonly recyclers = new Map<number, (reason: string) => void>();
	private readonly pausers = new Map<number, Pauser>();
	private nextId = 1;
	private pending: PendingEntry | undefined;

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

	/** Everything busy right now, over all checks. */
	busy(): string[] {
		const out: string[] = [];
		for (const { name, check } of this.checks.values()) {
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
		if (this.pending?.paused) this.call(pauser, "pause");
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
		const later = options.at !== undefined && options.at > this.now();
		const p = this.pending;
		if (p) {
			if (!p.reason.includes(reason)) p.reason = `${p.reason}; ${reason}`;
			if (p.phase === "scheduled") {
				if (!later) this.begin(p);
				else if (options.at !== undefined && p.at !== undefined && options.at < p.at) this.schedule(p, options.at);
				else this.save(p);
			}
			const pending = this.pendingRestart();
			return pending ? { restarting: false, pending } : { restarting: true };
		}
		const entry: PendingEntry = {
			reason,
			since: new Date(this.now()).toISOString(),
			phase: "pausing",
			timers: [],
			paused: false,
		};
		this.pending = entry;
		if (later && options.at !== undefined) this.schedule(entry, options.at);
		else this.begin(entry);
		const pending = this.pendingRestart();
		return pending ? { restarting: false, pending } : { restarting: true };
	}

	private schedule(entry: PendingEntry, at: number): void {
		for (const timer of entry.timers) clearTimeout(timer);
		entry.timers = [];
		entry.phase = "scheduled";
		entry.at = at;
		const timer = setTimeout(
			() => {
				if (this.pending === entry && entry.phase === "scheduled") this.begin(entry);
			},
			Math.min(MAX_SCHEDULE_MS, Math.max(0, at - this.now())),
		);
		timer.unref();
		entry.timers.push(timer);
		this.save(entry);
		this.options.log.info(`restart scheduled for ${new Date(at).toISOString()}: ${entry.reason}`);
		this.emit("scheduled", entry.reason);
	}

	/** Pause every running thread; restart once nothing is busy (or after the safety timeouts). */
	private begin(entry: PendingEntry): void {
		for (const timer of entry.timers) clearTimeout(timer);
		entry.timers = [];
		this.unsave();
		entry.phase = "pausing";
		const pauseMs = this.options.pauseTimeoutMs ?? PAUSE_TIMEOUT_MS;
		entry.deadline = this.now() + pauseMs;
		entry.paused = true;
		this.tellPausers("pause");
		const busy = this.busy();
		if (busy.length === 0) {
			this.fire(entry, "nothing runs");
			return;
		}
		this.options.log.info(`restart pausing ${busy.join(", ")}: ${entry.reason}`);
		// No quiet period: nothing new starts while pausing, so idle now means idle.
		entry.gate = new WhenIdle({
			busy: () => this.busy(),
			quietMs: () => 0,
			...(this.options.pollMs !== undefined ? { pollMs: this.options.pollMs } : {}),
			...(this.options.now ? { now: this.options.now } : {}),
			onWaiting: (waitingFor: string[]) => {
				if (this.pending !== entry) return;
				if (waitingFor.length > 0) this.options.log.info(`restart waits for: ${waitingFor.join(", ")}`);
				const pending = this.pendingRestart();
				if (pending) this.options.onPending?.({ ...pending, waitingFor });
				this.emit(entry.phase, entry.reason);
			},
			action: () => {
				if (this.pending === entry) this.fire(entry, "all paused");
			},
		});
		const stopTimer = setTimeout(() => this.stop(entry), pauseMs);
		stopTimer.unref();
		entry.timers.push(stopTimer);
		// The gate's first look announces the phase only when what runs changed; announce it here.
		this.emit(entry.phase, entry.reason);
		entry.gate.start();
	}

	/** The safety timeout passed: stop what still runs; restart regardless after the stop timeout. */
	private stop(entry: PendingEntry): void {
		if (this.pending !== entry || entry.phase !== "pausing") return;
		this.options.log.warn(
			`restart: still busy ${Math.round((this.options.pauseTimeoutMs ?? PAUSE_TIMEOUT_MS) / 1000)}s after pausing (${this.busy().join(", ")}); stopping it`,
		);
		this.tellPausers("stop");
		const stopMs = this.options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
		const hard = setTimeout(() => {
			if (this.pending !== entry) return;
			this.options.log.warn(
				`still busy ${stopMs / 1000}s after stopping (${this.busy().join(", ")}); restarting anyway`,
			);
			this.fire(entry, "stop timeout");
		}, stopMs);
		hard.unref();
		entry.timers.push(hard);
		entry.gate?.check();
	}

	private fire(entry: PendingEntry, why: string): void {
		this.clear(entry);
		this.pending = undefined;
		this.unsave();
		this.options.log.info(`${why}; restarting: ${entry.reason}`);
		this.emit("restarting", entry.reason);
		this.options.restartNow(entry.reason);
	}

	private clear(entry: PendingEntry): void {
		for (const timer of entry.timers) clearTimeout(timer);
		entry.timers = [];
		entry.gate?.cancel();
	}

	pendingRestart(): PendingRestart | undefined {
		const p = this.pending;
		if (!p) return undefined;
		// Looked up now rather than at the gate's last poll, so status is never a second behind.
		const out: PendingRestart = {
			reason: p.reason,
			since: p.since,
			waitingFor: p.phase === "scheduled" ? [] : this.busy(),
			phase: p.phase,
		};
		if (p.at !== undefined) out.at = new Date(p.at).toISOString();
		if (p.deadline !== undefined) out.deadline = new Date(p.deadline).toISOString();
		return out;
	}

	cancelRestart(): boolean {
		const p = this.pending;
		if (!p) return false;
		this.pending = undefined;
		this.clear(p);
		this.unsave();
		if (p.paused) this.tellPausers("resume");
		this.options.log.info(`restart cancelled: ${p.reason}`);
		this.emit("cancelled", p.reason);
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

	private save(entry: PendingEntry): void {
		const path = this.options.schedulePath;
		if (!path || entry.at === undefined) return;
		const saved: SavedSchedule = {
			reason: entry.reason,
			since: entry.since,
			at: new Date(entry.at).toISOString(),
		};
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

	private emit(phase: RestartEventInput["phase"], reason: string): void {
		const event: RestartEventInput = { type: "daemon.restart", phase, reason };
		const pending = phase === "cancelled" || phase === "restarting" ? undefined : this.pendingRestart();
		if (pending) event.pending = pending;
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
		const p = this.pending;
		if (!p) return;
		this.pending = undefined;
		this.clear(p);
	}
}
