/**
 * Live activity: what each running thread is doing right now (`activity.*`).
 *
 * helmd watches every Pi child's event stream (tool calls, streaming, retries, compaction) and
 * keeps, per thread, a plain-language "doing now" line, the run's elapsed time and cost so far,
 * and its last few steps. Nothing of it is written to `events.jsonl`: it is ephemeral, lost on a
 * restart, and pushed only to connections that subscribe (`activity.subscribe`), at most once per
 * `ACTIVITY_THROTTLE_MS`. The bridge draws it in its activity widget and `/activity`; the Helm app
 * in its activity strip.
 */

import type { ThreadState } from "./model.ts";

/** helmd pushes at most one `activity` notification per this many milliseconds per subscriber. */
export const ACTIVITY_THROTTLE_MS = 1000;
/** Steps each thread's activity carries in `activity.subscribe` results and notifications. */
export const ACTIVITY_RECENT_STEPS = 5;
/** Steps helmd keeps per thread (what `activity.get` with a `threadId` returns). */
export const ACTIVITY_MAX_STEPS = 40;

/**
 * `ctx.ui.setStatus` key the Helm extension sets while it writes a background compaction summary
 * (text: `ACTIVITY_SUMMARISING`), cleared when the summary is done. helmd shows it as a step.
 */
export const COMPACTION_STATUS_KEY = "helm-compaction";
export const ACTIVITY_SUMMARISING = "summarising context in the background";
export const ACTIVITY_COMPACTING = "compacting its context";

/** One thing a thread did: a tool call, or a phase like "compacting its context". */
export interface ActivityStep {
	/** ISO time it started. */
	at: string;
	/** Plain words, e.g. "running mise run check", "editing src/x.ts". */
	text: string;
	/** The Pi tool name, for tool calls. */
	tool?: string;
	/** Set when it finished. */
	durationMs?: number;
	/** The tool call failed. */
	error?: boolean;
}

/** What one thread is doing. Present while it runs; `activity.get` with a `threadId` also returns the last run. */
export interface ThreadActivity {
	threadId: string;
	captainId: string;
	role: "captain" | "crew";
	/** The thread's name (for a captain's own thread, the captain's name). */
	name: string;
	state: ThreadState;
	/** ISO time the current (or last) run started. Absent while it waits for a slot. */
	runStartedAt?: string;
	/** ISO time the last run ended; absent while it runs. */
	runEndedAt?: string;
	/** Plain words for what it is doing now, e.g. "running mise run check", "thinking", "waiting for a free slot". */
	doing: string;
	/** ISO time `doing` started. */
	doingSince: string;
	/** Tool calls in this run so far. */
	toolCalls: number;
	/** Cost of this run so far (assistant messages that ended), USD. */
	costUsd: number;
	/** The newest steps, oldest first. */
	recent: ActivityStep[];
}

export interface ActivityGetParams {
	/** One thread, with up to `ACTIVITY_MAX_STEPS` steps (its last run when it is not running). */
	threadId?: string;
	/** Only this captain's threads. */
	captainId?: string;
}
export interface ActivityGetResult {
	/** Running threads (or the one asked for), captains first. */
	threads: ThreadActivity[];
}

export interface ActivitySubscribeParams {
	/** Only this captain's threads. */
	captainId?: string;
}
export interface ActivitySubscribeResult {
	subscriptionId: string;
	/** The picture now; notifications replace it. */
	threads: ThreadActivity[];
}

export interface ActivityUnsubscribeParams {
	subscriptionId: string;
}
export interface ActivityUnsubscribeResult {
	unsubscribed: boolean;
}

/** Server → client: the whole picture of running threads, replacing the previous one. */
export const ACTIVITY_NOTIFICATION = "activity";
export interface ActivityNotificationParams {
	subscriptionId: string;
	threads: ThreadActivity[];
}
