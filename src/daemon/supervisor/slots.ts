/**
 * Running slots under `limits.maxRunningThreads`. A thread holds a slot from the moment helmd
 * decides to start a run (including starting the Pi process) until that run settles or the
 * process dies. Messages queued into a run that is already going need no slot.
 *
 * Fairness when slots free up: captain threads first (they answer the user and read reports),
 * then the waiter whose captain has the fewest slots in use, then the one waiting longest.
 * Acquisition is synchronous, so two requests racing for the last slot cannot both win.
 */

export interface SlotWaiter {
	threadId: string;
	captainId: string;
	role: "captain" | "crew";
	/** ms since epoch when it started waiting. */
	since: number;
	/** Called once when the slot is granted; the waiter then owns it. */
	grant: () => void;
}

export class SlotPool {
	private readonly holders = new Map<string, string>(); // threadId → captainId
	private waiters: SlotWaiter[] = [];
	private readonly limit: () => number;

	constructor(limit: () => number) {
		this.limit = limit;
	}

	get inUse(): number {
		return this.holders.size;
	}

	get waiting(): number {
		return this.waiters.length;
	}

	holds(threadId: string): boolean {
		return this.holders.has(threadId);
	}

	isWaiting(threadId: string): boolean {
		return this.waiters.some((w) => w.threadId === threadId);
	}

	private capacity(): number {
		const limit = this.limit();
		return Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
	}

	/** Take a slot now if one is free and nobody is waiting for it. Idempotent for a holder. */
	tryAcquire(threadId: string, captainId: string): boolean {
		if (this.holders.has(threadId)) return true;
		if (this.waiters.length > 0 || this.holders.size >= this.capacity()) return false;
		this.holders.set(threadId, captainId);
		return true;
	}

	/**
	 * Hold a slot even when the pool is full: for a run Pi started on its own (it cannot be
	 * refused) and for an interrupt that keeps its thread's slot. The pool is over its limit until
	 * the run ends; nobody else is granted a slot meanwhile.
	 */
	forceHold(threadId: string, captainId: string): void {
		this.waiters = this.waiters.filter((w) => w.threadId !== threadId);
		this.holders.set(threadId, captainId);
	}

	/** Wait for a slot. A thread waits at most once; a second call is ignored. */
	enqueue(waiter: SlotWaiter): void {
		if (this.holders.has(waiter.threadId) || this.isWaiting(waiter.threadId)) return;
		this.waiters.push(waiter);
		this.pump();
	}

	/** Stop waiting (thread stopped, archived, released). */
	cancel(threadId: string): boolean {
		const before = this.waiters.length;
		this.waiters = this.waiters.filter((w) => w.threadId !== threadId);
		return this.waiters.length !== before;
	}

	release(threadId: string): void {
		if (!this.holders.delete(threadId)) return;
		this.pump();
	}

	/** Grant free slots to waiters (also after the limit was raised). */
	pump(): void {
		while (this.waiters.length > 0 && this.holders.size < this.capacity()) {
			const next = this.pickNext();
			this.waiters = this.waiters.filter((w) => w !== next);
			this.holders.set(next.threadId, next.captainId);
			try {
				next.grant();
			} catch {
				this.holders.delete(next.threadId);
			}
		}
	}

	private pickNext(): SlotWaiter {
		const usedBy = new Map<string, number>();
		for (const captainId of this.holders.values()) usedBy.set(captainId, (usedBy.get(captainId) ?? 0) + 1);
		const sorted = [...this.waiters].sort((a, b) => {
			const role = Number(b.role === "captain") - Number(a.role === "captain");
			if (role !== 0) return role;
			const used = (usedBy.get(a.captainId) ?? 0) - (usedBy.get(b.captainId) ?? 0);
			if (used !== 0) return used;
			return a.since - b.since;
		});
		// SAFETY of the non-null assertion: pump() only calls pickNext with waiters present.
		return sorted[0] as SlotWaiter;
	}
}
