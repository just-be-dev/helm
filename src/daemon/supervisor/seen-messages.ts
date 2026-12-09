/**
 * `agent.send` is idempotent on `messageId`, per agent: a retry (Orchestrator reconnected,
 * an escalation routed a message the router already sent) must not reach the agent twice.
 *
 * helmd remembers the outcome of the most recent sends by (agentId, messageId). On start it
 * seeds that memory from the tail of `events.jsonl` (`agent.message` events from the user), so
 * a retry after a helmd restart is recognized too. A request that arrives while the same id is
 * still being delivered waits for that delivery and gets its result.
 *
 * `routing.correct` resends a message to a different agent under the same id; the key is the
 * pair, so that is a new delivery.
 */

import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { AgentSendResult } from "../../protocol/methods.ts";

/** How many message ids are remembered. */
export const SEEN_MESSAGES_MAX = 2000;
/** How many of the newest events are scanned for ids on start. */
const SEED_SCAN_EVENTS = 20_000;

const keyOf = (agentId: string, messageId: string): string => `${agentId}\u0000${messageId}`;

export class SeenMessages {
	private readonly done = new Map<string, AgentSendResult>();
	private readonly running = new Map<string, Promise<AgentSendResult>>();
	private readonly max: number;

	constructor(max = SEEN_MESSAGES_MAX) {
		this.max = max;
	}

	/** Remember the user messages of past `agent.message` events (oldest first). */
	seed(events: Iterable<HelmEvent>): void {
		for (const event of events) {
			if (event.type !== "agent.message" || event.source !== "user" || !event.messageId) continue;
			this.remember({
				agentId: event.agentId,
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

	has(agentId: string, messageId: string): boolean {
		const key = keyOf(agentId, messageId);
		return this.done.has(key) || this.running.has(key);
	}

	/**
	 * Forget an accepted (agent, message id), so the next send delivers it again. For
	 * `routing.correct` moving a message back to an agent that was told to drop it. A delivery
	 * still in progress is not affected.
	 */
	forget(agentId: string, messageId: string): void {
		this.done.delete(keyOf(agentId, messageId));
	}

	remember(result: AgentSendResult): void {
		const key = keyOf(result.agentId, result.messageId);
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
	 * Run `send` unless this (agent, message id) was already accepted or is being delivered;
	 * then return the original result with `duplicate: true`. A send that fails with `PiError`
	 * kept the message for the thread's next run, so it counts as accepted (`waiting`); any other
	 * failure is forgotten, and a retry delivers.
	 */
	async once(
		ids: { agentId: string; threadId: string; messageId: string },
		send: () => Promise<AgentSendResult>,
	): Promise<AgentSendResult> {
		const key = keyOf(ids.agentId, ids.messageId);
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
