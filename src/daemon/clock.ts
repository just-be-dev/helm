/**
 * The time source of helmd's timers: the supervisor, the scheduler and the network monitor read
 * the time and arm their timers through a `Clock` (`ctx.clock`). Production uses
 * `systemClock`; tests pass a `ManualClock` and move time on themselves, so a timeout fires when
 * the test says so and never because the machine was busy.
 */

/** A timer armed on a clock. Timers never keep Node alive (they are `unref`'d). */
export interface ClockTimer {
	/** Disarm it (no effect once it fired). */
	clear(): void;
}

export interface Clock {
	/** Milliseconds since the epoch, like `Date.now()`. */
	now(): number;
	/** Run `fn` once after `ms`. */
	setTimeout(fn: () => void, ms: number): ClockTimer;
	/** Run `fn` every `ms`. */
	setInterval(fn: () => void, ms: number): ClockTimer;
}

/** The longest delay Node's `setTimeout` takes; a longer one is clamped to 1 ms (TimeoutOverflowWarning). */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The real clock: `Date.now` and Node's timers, unref'd. A timeout longer than `MAX_TIMER_MS`
 * (about 24.8 days, e.g. an elicitation that expires next year) is armed in steps, so it fires
 * late rather than at once.
 */
export const systemClock: Clock = {
	now: () => Date.now(),
	setTimeout(fn, ms) {
		const at = Date.now() + ms;
		let timer: ReturnType<typeof setTimeout>;
		const arm = (delay: number) => {
			timer = setTimeout(() => {
				const left = at - Date.now();
				if (left > 0 && delay === MAX_TIMER_MS) arm(Math.min(left, MAX_TIMER_MS));
				else fn();
			}, delay);
			timer.unref();
		};
		arm(ms > MAX_TIMER_MS ? MAX_TIMER_MS : ms);
		return { clear: () => clearTimeout(timer) };
	},
	setInterval(fn, ms) {
		const timer = setInterval(fn, ms);
		timer.unref();
		return { clear: () => clearInterval(timer) };
	},
};

/** Clear a timer that may not be armed. */
export function clearTimer(timer: ClockTimer | undefined): void {
	timer?.clear();
}

interface ManualTimer {
	id: number;
	at: number;
	fn: () => void;
	every?: number;
}

/**
 * A clock for tests: time stands still until `advance()` moves it, which runs the timers that fall
 * due in order of their time (letting promises settle after each). A timer of 0 ms or less runs
 * on the next turn of the event loop without waiting for `advance()`: it means "soon", not "later".
 */
export class ManualClock implements Clock {
	private time: number;
	private nextId = 1;
	private readonly timers = new Map<number, ManualTimer>();

	constructor(start: number | Date = Date.parse("2030-01-01T09:00:00Z")) {
		this.time = typeof start === "number" ? start : start.getTime();
	}

	now(): number {
		return this.time;
	}

	setTimeout(fn: () => void, ms: number): ClockTimer {
		if (!(ms > 0)) {
			let cleared = false;
			setImmediate(() => {
				if (!cleared) fn();
			});
			return {
				clear: () => {
					cleared = true;
				},
			};
		}
		return this.add({ at: this.time + ms, fn });
	}

	setInterval(fn: () => void, ms: number): ClockTimer {
		const every = Math.max(1, ms);
		return this.add({ at: this.time + every, fn, every });
	}

	/** How many timers are armed (0 ms timers not counted). */
	get pending(): number {
		return this.timers.size;
	}

	/** Milliseconds until the next armed timer, or undefined when none is. */
	nextIn(): number | undefined {
		let next: number | undefined;
		for (const t of this.timers.values()) if (next === undefined || t.at < next) next = t.at;
		return next === undefined ? undefined : next - this.time;
	}

	/** Set the time without running timers (a wall-clock jump, e.g. for schedule tests). */
	set(time: number | Date): void {
		this.time = typeof time === "number" ? time : time.getTime();
	}

	/**
	 * Move time on by `ms`, running every timer that falls due on the way (also ones those timers
	 * arm), and let promises and I/O callbacks settle after each.
	 */
	async advance(ms: number): Promise<void> {
		const end = this.time + ms;
		for (;;) {
			let due: ManualTimer | undefined;
			for (const t of this.timers.values()) if (t.at <= end && (!due || t.at < due.at)) due = t;
			if (!due) break;
			this.time = Math.max(this.time, due.at);
			if (due.every) due.at += due.every;
			else this.timers.delete(due.id);
			due.fn();
			await settle();
		}
		this.time = end;
		await settle();
	}

	private add(timer: Omit<ManualTimer, "id">): ClockTimer {
		const id = this.nextId++;
		this.timers.set(id, { id, ...timer });
		return { clear: () => this.timers.delete(id) };
	}
}

/** Let pending promise reactions and immediates run. */
function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}
