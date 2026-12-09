/**
 * Orchestrator while the network is down (docs/DESIGN.md "Offline").
 *
 * When a run of the Orchestrator model ends on a network error (`isNetworkError`; Pi's own
 * auto-retry has given up by then), Orchestrator goes offline: it tells helmd (`network.report`,
 * which checks the network and keeps checking with backoff), shows one footer line instead of an
 * error per attempt, and holds every message the user sends to the Orchestrator model meanwhile: it
 * goes into the session as a visible `helm-held` message without starting a turn. Messages routed
 * to agents still go to helmd, which holds their runs until the network is back.
 *
 * When the network is back (`network.changed` from helmd, or helmd found it online when told),
 * Orchestrator starts one turn with a hidden note that asks the model to answer the failed message
 * and the held ones. Attempts that fail while helmd says it is online back off
 * (2 s, 10 s, 30 s, 60 s) and stop after `MAX_ONLINE_RETRIES`, so a provider that is down while
 * the network is up does not spin: its error then surfaces as usual.
 */

import type { ImageContent } from "@earendil-works/pi-ai";
import { DISPATCH_HELD_TYPE } from "../../protocol/dispatch.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import { isNetworkError, type NetworkStatus, networkErrorLine, OFFLINE_TEXT } from "../../protocol/network.ts";

/** Custom message type of the hidden note that resumes the failed turn. */
export const NETWORK_RETRY_TYPE = "helm-network-retry";
/** Custom message type of a user message held while offline (shown as the user's). */
export const HELD_MESSAGE_TYPE = DISPATCH_HELD_TYPE;

export const NETWORK_RETRY_NOTE =
	"[helm] The network is back. Your last reply failed on a network error before the user saw it: answer the user's messages since your last reply now.";

/** Retries while helmd says it is online, before the error is left to the user. */
export const MAX_ONLINE_RETRIES = 4;
const ONLINE_RETRY_DELAYS_MS = [2000, 10_000, 30_000, 60_000];

export interface HeldMessage {
	text: string;
	images?: ImageContent[];
}

export interface OfflineHooks {
	/** Ask helmd to check the network (`network.report`); undefined when helmd is not reachable. */
	report(error: string): Promise<NetworkStatus | undefined>;
	/** Start the turn that answers the failed and held messages (a hidden note with `triggerTurn`). */
	resume(): void;
	/** Put a held message into the session without starting a turn. */
	store(message: HeldMessage): void;
	/** Show or clear the footer line. */
	status(text: string | undefined): void;
	/** Whether the Orchestrator model is idle (a resume waits for the current run). */
	idle(): boolean;
	now?: () => number;
}

interface FailedRun {
	role?: unknown;
	stopReason?: unknown;
	errorMessage?: unknown;
}

/** The error of a run's last assistant message, when that run failed on the network. */
export function networkFailure(messages: readonly unknown[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as FailedRun | undefined;
		if (m?.role !== "assistant") continue;
		if (m.stopReason !== "error") return undefined;
		const error = typeof m.errorMessage === "string" ? m.errorMessage : "";
		return isNetworkError(error) ? error : undefined;
	}
	return undefined;
}

export class DispatchOffline {
	private readonly hooks: OfflineHooks;
	private since: number | undefined;
	private error: string | undefined;
	/** Messages held since the last failure (for the status line). */
	private held = 0;
	/** Failures in a row while helmd said the network was up. */
	private onlineFailures = 0;
	private timer: NodeJS.Timeout | undefined;
	private resuming = false;
	private stopped = false;
	/** A resume came due while the model was running: it goes at `agent_settled`. */
	private dueWhileBusy = false;

	constructor(hooks: OfflineHooks) {
		this.hooks = hooks;
	}

	/** Orchestrator is waiting for the network. */
	get offline(): boolean {
		return this.since !== undefined;
	}

	get heldCount(): number {
		return this.held;
	}

	get lastError(): string | undefined {
		return this.error;
	}

	/**
	 * `agent_end` of the Orchestrator model. A run that failed on the network makes Orchestrator wait; any
	 * other ending (an answer, or a real error) ends the wait.
	 */
	onRunEnd(messages: readonly unknown[]): void {
		if (this.stopped) return;
		const error = networkFailure(messages);
		if (error === undefined) {
			if (this.offline || this.resuming) this.clear();
			return;
		}
		this.resuming = false;
		this.error = networkErrorLine(error);
		if (this.since === undefined) this.since = this.now();
		this.render();
		void this.hooks.report(error).then(
			(status) => this.afterReport(status),
			() => this.afterReport(undefined),
		);
	}

	/**
	 * A message the router would hand to the Orchestrator model. While offline it is held (returns
	 * true) and goes out when the network is back.
	 */
	hold(message: HeldMessage): boolean {
		if (!this.offline || this.stopped || this.resuming) return false;
		try {
			this.hooks.store(message);
		} catch {
			return false; // a stale session: let Pi have it
		}
		this.held++;
		this.render();
		return true;
	}

	/** helmd's events: `network.changed` online resumes. */
	onEvent(event: HelmEvent): void {
		if (event.type !== "network.changed" || !this.offline) return;
		if (event.network.state === "online") {
			this.onlineFailures = 0;
			this.schedule(0);
		}
	}

	/** The run Orchestrator was waiting for is over (`agent_settled`): a due resume may go now. */
	onSettled(): void {
		if (this.offline && !this.resuming && this.timer === undefined && this.dueWhileBusy) {
			this.dueWhileBusy = false;
			this.schedule(0);
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	private afterReport(status: NetworkStatus | undefined): void {
		if (this.stopped || !this.offline) return;
		if (status?.state === "offline") {
			// helmd watches the network and says when it is back (onEvent). No retries meanwhile.
			this.render();
			return;
		}
		// helmd reached the network (a blip), or helmd is not answering: retry with backoff, a few times.
		this.onlineFailures++;
		if (this.onlineFailures > MAX_ONLINE_RETRIES) {
			this.giveUp();
			return;
		}
		const delay =
			ONLINE_RETRY_DELAYS_MS[Math.min(this.onlineFailures - 1, ONLINE_RETRY_DELAYS_MS.length - 1)] ?? 60_000;
		this.schedule(delay);
	}

	private schedule(delayMs: number): void {
		if (this.stopped) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.retry();
		}, delayMs);
		this.timer.unref?.();
	}

	/** Answer the failed turn, then send what was held (Pi queues them behind it). */
	private retry(): void {
		if (this.stopped || !this.offline) return;
		if (!this.hooks.idle()) {
			this.dueWhileBusy = true;
			return;
		}
		this.resuming = true;
		this.hooks.status("Network is back: answering…");
		try {
			this.hooks.resume();
			this.held = 0;
		} catch {
			// a stale session: try again shortly
			this.resuming = false;
			this.schedule(ONLINE_RETRY_DELAYS_MS[0] ?? 2000);
		}
	}

	/** Retries keep failing while the network is up: stop waiting; the error shows as usual. */
	private giveUp(): void {
		this.clear();
		this.hooks.status(`The Orchestrator model is not reachable: ${this.error ?? "network error"}`);
	}

	private clear(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const wasOffline = this.offline;
		this.since = undefined;
		this.held = 0;
		this.resuming = false;
		this.onlineFailures = 0;
		this.dueWhileBusy = false;
		if (wasOffline) this.hooks.status(undefined);
	}

	private render(): void {
		const n = this.held;
		const held = n > 0 ? ` (${n} message${n === 1 ? "" : "s"} held)` : "";
		this.hooks.status(`${OFFLINE_TEXT}${held}`);
	}

	private now(): number {
		return this.hooks.now?.() ?? Date.now();
	}
}
