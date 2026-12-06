/** Small helpers shared by the supervisor modules. */

import { type Clock, type ClockTimer, systemClock } from "../clock.ts";

export class TimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TimeoutError";
	}
}

/** Reject with TimeoutError when `promise` does not settle within `ms` on `clock`. The timer never keeps Node alive. */
export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	message: string,
	clock: Clock = systemClock,
): Promise<T> {
	let timer: ClockTimer | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = clock.setTimeout(() => reject(new TimeoutError(message)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => timer?.clear());
}

/**
 * Like `withTimeout`, but the clock is paused while `paused()` is true: a prompt that Pi's child is
 * holding back during a compaction is bounded by the child's own wait limit, not by `ms`.
 */
export function withTimeoutUnlessPaused<T>(
	promise: Promise<T>,
	ms: number,
	message: string,
	paused: () => boolean,
	clock: Clock = systemClock,
): Promise<T> {
	let timer: ClockTimer | undefined;
	let waited = 0;
	const step = Math.max(1, Math.min(ms, 100));
	const timeout = new Promise<never>((_, reject) => {
		timer = clock.setInterval(() => {
			if (paused()) {
				waited = 0;
				return;
			}
			waited += step;
			if (waited >= ms) reject(new TimeoutError(message));
		}, step);
	});
	return Promise.race([promise, timeout]).finally(() => timer?.clear());
}

/** Resolve after `ms` or when `promise` settles, whichever is first; never rejects. */
export async function settleWithin(
	promise: Promise<unknown>,
	ms: number,
	clock: Clock = systemClock,
): Promise<boolean> {
	try {
		await withTimeout(promise, ms, "timeout", clock);
		return true;
	} catch {
		return false;
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function nowIso(): string {
	return new Date().toISOString();
}
