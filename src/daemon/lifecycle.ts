/**
 * helmd's lifecycle hooks: what is busy right now, recycling Pi processes after Helm's extension
 * code changed, and restarting helmd itself, now or once it is idle (live reload,
 * `helm daemon restart --when-idle`).
 *
 * "Idle" means no busy check names anything (the supervisor names threads with a run in progress
 * or a turn waiting for a slot; the Dispatch host names the hosted Dispatch while it runs or shows a
 * dialog) for `quietMs` in a row. The quiet period covers the gap between a crew thread's last
 * turn and the captain turn its report wakes.
 */

import type { PendingRestart } from "../protocol/methods.ts";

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
	pollMs?: number;
	now?: () => number;
	log: { info(message: string): void; warn(message: string, error?: unknown): void };
	/** Restart helmd now: shut down without the stopped marker, then start the successor. */
	restartNow: (reason: string) => void;
	onPending?: (pending: PendingRestart) => void;
}

/** The hooks plugins register with, and the restart scheduling (`ctx.lifecycle`). */
export class Lifecycle {
	private readonly options: LifecycleOptions;
	private readonly checks = new Map<number, { name: string; check: BusyCheck }>();
	private readonly recyclers = new Map<number, (reason: string) => void>();
	private nextId = 1;
	private pending: { reason: string; since: string; gate: WhenIdle } | undefined;

	constructor(options: LifecycleOptions) {
		this.options = options;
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

	/** Restart helmd: now, or once idle. A second when-idle request keeps the first one's clock. */
	restart(reason: string, options: { whenIdle?: boolean } = {}): { restarting: boolean; pending?: PendingRestart } {
		if (!options.whenIdle) {
			this.cancelRestart();
			this.options.log.info(`restarting now: ${reason}`);
			this.options.restartNow(reason);
			return { restarting: true };
		}
		if (this.pending) {
			if (!this.pending.reason.includes(reason)) this.pending.reason = `${this.pending.reason}; ${reason}`;
			const pending = this.pendingRestart();
			return pending ? { restarting: false, pending } : { restarting: true };
		}
		const since = new Date(this.options.now?.() ?? Date.now()).toISOString();
		const entry = {
			reason,
			since,
			gate: new WhenIdle({
				busy: () => this.busy(),
				quietMs: this.options.quietMs,
				...(this.options.pollMs !== undefined ? { pollMs: this.options.pollMs } : {}),
				...(this.options.now ? { now: this.options.now } : {}),
				onWaiting: (waitingFor) => {
					if (this.pending !== entry) return;
					if (waitingFor.length > 0) this.options.log.info(`restart waits for: ${waitingFor.join(", ")}`);
					this.options.onPending?.({ reason: entry.reason, since, waitingFor });
				},
				action: () => {
					if (this.pending !== entry) return;
					this.pending = undefined;
					this.options.log.info(`idle; restarting: ${entry.reason}`);
					this.options.restartNow(entry.reason);
				},
			}),
		};
		this.pending = entry;
		this.options.log.info(`restart when idle: ${reason}`);
		entry.gate.start();
		return { restarting: false, pending: { reason, since, waitingFor: this.busy() } };
	}

	pendingRestart(): PendingRestart | undefined {
		const p = this.pending;
		if (!p) return undefined;
		// Looked up now rather than at the gate's last poll, so status is never a second behind.
		return { reason: p.reason, since: p.since, waitingFor: this.busy() };
	}

	cancelRestart(): boolean {
		const p = this.pending;
		if (!p) return false;
		this.pending = undefined;
		p.gate.cancel();
		return true;
	}

	dispose(): void {
		this.cancelRestart();
	}
}
