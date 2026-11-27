/**
 * helmd's lifecycle hooks: what is busy right now, recycling Pi processes after Helm's extension
 * code changed, and restarting helmd itself: now, once it is idle (`helm daemon restart
 * --when-idle`), or draining (`--drain`, live reload), optionally at a set time (`--at`).
 *
 * A draining restart (docs/DESIGN.md "Restart") tells the drainers (the supervisor) to start no new
 * turns; messages wait on disk. Running turns get the grace period; past it, the drainers pause
 * what still runs at a tool boundary, and helmd restarts once nothing is busy. The paused threads
 * resume on the next helmd (or right away when the restart is cancelled).
 *
 * "Idle" means no busy check names anything (the supervisor names threads with a run in progress
 * or a turn waiting for a slot; the Dispatch host names the hosted Dispatch while it runs or shows a
 * dialog) for `quietMs` in a row. The quiet period covers the gap between a crew thread's last
 * turn and the captain turn its report wakes.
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
	quietMs: () => number;
	/** Grace period of a draining restart. Default 5 minutes. */
	graceMs?: () => number;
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
 * Takes part in draining restarts (the supervisor). `begin`: start no new turns (keep messages on
 * disk). `pause`: the grace period is over; stop what still runs at a safe point, to be resumed.
 * `end`: the restart was cancelled; start what waited and resume what was paused.
 */
export interface Drainer {
	begin(): void;
	pause(): void;
	end(): void;
}

export interface RestartOptions {
	/** Wait until nothing has run for `quietMs`. */
	whenIdle?: boolean;
	/** Drain (wins over `whenIdle`). */
	drain?: boolean;
	/** Epoch ms: begin then rather than now. Without `drain`/`whenIdle` the restart drains. */
	at?: number;
	/** Grace period of this drain; default `graceMs()`. */
	graceMs?: number;
}

/** After the grace period, how long pausing may take before helmd restarts anyway. */
export const PAUSE_TIMEOUT_MS = 2 * 60 * 1000;
/** The longest `setTimeout` takes; a later `at` is refused. */
export const MAX_SCHEDULE_MS = 2 ** 31 - 1;

type Phase = NonNullable<PendingRestart["phase"]>;

interface PendingEntry {
	reason: string;
	since: string;
	mode: "drain" | "idle";
	phase: Phase;
	at?: number;
	deadline?: number;
	graceMs?: number;
	gate?: WhenIdle;
	timers: NodeJS.Timeout[];
	/** Drainers were told to begin (so they must hear `end` on cancel). */
	drained: boolean;
}

interface SavedSchedule {
	reason: string;
	since: string;
	mode: "drain" | "idle";
	at: string;
	graceMs?: number;
}

/** The hooks plugins register with, and the restart scheduling (`ctx.lifecycle`). */
export class Lifecycle {
	private readonly options: LifecycleOptions;
	private readonly checks = new Map<number, { name: string; check: BusyCheck }>();
	private readonly recyclers = new Map<number, (reason: string) => void>();
	private readonly drainers = new Map<number, Drainer>();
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

	/** Register a drainer (draining restarts); returns its remover. A drain under way is joined at once. */
	addDrainer(drainer: Drainer): () => void {
		const id = this.nextId++;
		this.drainers.set(id, drainer);
		const p = this.pending;
		if (p?.drained) {
			this.call(drainer, "begin");
			if (p.phase === "pausing") this.call(drainer, "pause");
		}
		return () => this.drainers.delete(id);
	}

	private call(drainer: Drainer, what: keyof Drainer): void {
		try {
			drainer[what]();
		} catch (error) {
			this.options.log.warn(`drainer ${what} failed`, error);
		}
	}

	private tellDrainers(what: keyof Drainer): void {
		for (const drainer of this.drainers.values()) this.call(drainer, what);
	}

	/**
	 * Restart helmd: now, once idle, or draining; at `at` when given. A second request joins a
	 * pending one: reasons add up, a drain wins over idle, the earlier time wins, and the first
	 * request's clock (deadline) is kept.
	 */
	restart(reason: string, options: RestartOptions = {}): { restarting: boolean; pending?: PendingRestart } {
		const later = options.at !== undefined && options.at > this.now();
		if (!options.whenIdle && !options.drain && options.at === undefined) {
			// A pending one is superseded (drainers are not told to end: the shutdown stops their work,
			// and threads a drain paused resume on the next start).
			const p = this.pending;
			if (p) {
				this.pending = undefined;
				this.clear(p);
				this.unsave();
			}
			this.options.log.info(`restarting now: ${reason}`);
			this.emit("restarting", reason);
			this.options.restartNow(reason);
			return { restarting: true };
		}
		const mode = options.drain || !options.whenIdle ? "drain" : "idle";
		const p = this.pending;
		if (p) {
			if (!p.reason.includes(reason)) p.reason = `${p.reason}; ${reason}`;
			if (options.graceMs !== undefined && p.deadline === undefined) p.graceMs = options.graceMs;
			if (mode === "drain" && p.mode === "idle") {
				p.mode = "drain";
				if (p.phase === "waiting") {
					p.gate?.cancel();
					p.gate = undefined;
					this.begin(p);
				}
			}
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
			mode,
			phase: "waiting",
			timers: [],
			drained: false,
		};
		if (options.graceMs !== undefined) entry.graceMs = options.graceMs;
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
		this.options.log.info(`restart (${entry.mode}) scheduled for ${new Date(at).toISOString()}: ${entry.reason}`);
		this.emit("scheduled", entry.reason);
	}

	/** Start waiting (idle) or draining. */
	private begin(entry: PendingEntry): void {
		for (const timer of entry.timers) clearTimeout(timer);
		entry.timers = [];
		this.unsave();
		const gateOptions = {
			busy: () => this.busy(),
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
				if (this.pending !== entry) return;
				this.fire(entry, entry.mode === "idle" ? "idle" : "drained");
			},
		};
		if (entry.mode === "idle") {
			entry.phase = "waiting";
			this.options.log.info(`restart when idle: ${entry.reason}`);
			entry.gate = new WhenIdle({ ...gateOptions, quietMs: this.options.quietMs });
		} else {
			entry.phase = "draining";
			const graceMs = entry.graceMs ?? this.options.graceMs?.() ?? 5 * 60 * 1000;
			entry.deadline = this.now() + graceMs;
			entry.drained = true;
			this.options.log.info(`restart draining (grace ${Math.round(graceMs / 1000)}s): ${entry.reason}`);
			this.tellDrainers("begin");
			// No quiet period: nothing new starts while draining, so idle now means idle.
			entry.gate = new WhenIdle({ ...gateOptions, quietMs: () => 0 });
			const pauseTimer = setTimeout(() => this.pause(entry), graceMs);
			pauseTimer.unref();
			entry.timers.push(pauseTimer);
		}
		// The gate's first look announces the phase (onWaiting runs on its first look only when
		// something is busy), so announce it here too.
		this.emit(entry.phase, entry.reason);
		entry.gate.start();
	}

	/** The grace period is over: pause what still runs; restart regardless after PAUSE_TIMEOUT_MS. */
	private pause(entry: PendingEntry): void {
		if (this.pending !== entry || entry.phase !== "draining") return;
		entry.phase = "pausing";
		const busy = this.busy();
		this.options.log.info(`restart grace period over; pausing ${busy.length > 0 ? busy.join(", ") : "nothing"}`);
		this.emit("pausing", entry.reason);
		this.tellDrainers("pause");
		const hard = setTimeout(() => {
			if (this.pending !== entry) return;
			this.options.log.warn(
				`still busy ${PAUSE_TIMEOUT_MS / 1000}s after pausing (${this.busy().join(", ")}); restarting anyway`,
			);
			this.fire(entry, "pause timeout");
		}, PAUSE_TIMEOUT_MS);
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
			mode: p.mode,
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
		if (p.drained) this.tellDrainers("end");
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
		this.restart(saved.reason, {
			...(saved.mode === "idle" ? { whenIdle: true } : { drain: true }),
			at,
			...(typeof saved.graceMs === "number" ? { graceMs: saved.graceMs } : {}),
		});
	}

	private save(entry: PendingEntry): void {
		const path = this.options.schedulePath;
		if (!path || entry.at === undefined) return;
		const saved: SavedSchedule = {
			reason: entry.reason,
			since: entry.since,
			mode: entry.mode,
			at: new Date(entry.at).toISOString(),
		};
		if (entry.graceMs !== undefined) saved.graceMs = entry.graceMs;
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
	 * helmd shuts down: stop the timers. Drainers are not told to end (shutdown stops their work
	 * anyway; paused threads resume on the next start), and a saved schedule stays for the next start.
	 */
	dispose(): void {
		const p = this.pending;
		if (!p) return;
		this.pending = undefined;
		this.clear(p);
	}
}
