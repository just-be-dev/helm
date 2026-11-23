/**
 * `captain.send` is idempotent on `messageId`, per captain: a retry (the bridge reconnected,
 * an escalation routed a message the router already sent) must not reach the captain twice.
 *
 * helmd remembers the outcome of the most recent sends by (captainId, messageId). On start it
 * seeds that memory from the tail of `events.jsonl` (`captain.message` events from the user), so
 * a retry after a helmd restart is recognized too. A request that arrives while the same id is
 * still being delivered waits for that delivery and gets its result.
 *
 * `routing.correct` resends a message to a different captain under the same id; the key is the
 * pair, so that is a new delivery.
 */

import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { CaptainSendResult } from "../../protocol/methods.ts";

/** How many message ids are remembered. */
export const SEEN_MESSAGES_MAX = 2000;
/** How many of the newest events are scanned for ids on start. */
const SEED_SCAN_EVENTS = 20_000;

const keyOf = (captainId: string, messageId: string): string => `${captainId}\u0000${messageId}`;

export class SeenMessages {
	private readonly done = new Map<string, CaptainSendResult>();
	private readonly running = new Map<string, Promise<CaptainSendResult>>();
	private readonly max: number;

	constructor(max = SEEN_MESSAGES_MAX) {
		this.max = max;
	}

	/** Remember the user messages of past `captain.message` events (oldest first). */
	seed(events: Iterable<HelmEvent>): void {
		for (const event of events) {
			if (event.type !== "captain.message" || event.source !== "user" || !event.messageId) continue;
			this.remember({
				captainId: event.captainId,
				threadId: event.threadId,
				messageId: event.messageId,
				delivery: event.delivery,
			});
		}
	}

	/** Seed from the newest events of a log. */
	seedFromLog(log: { headSeq: number; readSince(seq: number): HelmEvent[] }): void {
		this.seed(log.readSince(Math.max(0, log.headSeq - SEED_SCAN_EVENTS)));
	}

	has(captainId: string, messageId: string): boolean {
		const key = keyOf(captainId, messageId);
		return this.done.has(key) || this.running.has(key);
	}

	/**
	 * Forget an accepted (captain, message id), so the next send delivers it again. For
	 * `routing.correct` moving a message back to a captain that was told to drop it. A delivery
	 * still in progress is not affected.
	 */
	forget(captainId: string, messageId: string): void {
		this.done.delete(keyOf(captainId, messageId));
	}

	remember(result: CaptainSendResult): void {
		const key = keyOf(result.captainId, result.messageId);
		const { duplicate: _ignored, ...stored } = result;
		this.done.delete(key); // re-insert as newest
		this.done.set(key, stored);
		while (this.done.size > this.max) {
			const oldest = this.done.keys().next().value;
			if (oldest === undefined) break;
			this.done.delete(oldest);
		}
	}

	/**
	 * Run `send` unless this (captain, message id) was already accepted or is being delivered;
	 * then return the original result with `duplicate: true`. A send that fails with `PiError`
	 * kept the message for the thread's next run, so it counts as accepted (`waiting`); any other
	 * failure is forgotten, and a retry delivers.
	 */
	async once(
		ids: { captainId: string; threadId: string; messageId: string },
		send: () => Promise<CaptainSendResult>,
	): Promise<CaptainSendResult> {
		const key = keyOf(ids.captainId, ids.messageId);
		const known = this.done.get(key);
		if (known) return { ...known, duplicate: true };
		const inFlight = this.running.get(key);
		if (inFlight) {
			try {
				return { ...(await inFlight), duplicate: true };
			} catch (error) {
				const kept = this.done.get(key);
				if (kept) return { ...kept, duplicate: true };
				throw error;
			}
		}
		const promise = send();
		this.running.set(key, promise);
		try {
			const result = await promise;
			this.remember(result);
			return result;
		} catch (error) {
			if (error instanceof HelmError && error.code === ErrorCode.PiError)
				this.remember({ ...ids, delivery: "waiting" });
			throw error;
		} finally {
			this.running.delete(key);
		}
	}
}
