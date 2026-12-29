/**
 * Live activity: what each running thread is doing right now (`activity.*`).
 *
 * helmd watches every Pi child's event stream (tool calls, streaming, retries, compaction) and
 * keeps, per thread, a plain-language "doing now" line, the run's elapsed time and cost so far,
 * and its last few steps. Nothing of it is written to `events.jsonl`: it is ephemeral, lost on a
 * restart, and pushed only to connections that subscribe (`activity.subscribe`), at most once per
 * `ACTIVITY_THROTTLE_MS`. Orchestrator draws it in its activity widget and `/activity`; the Helm app
 * in its activity strip.
 */

import * as Schema from "effect/Schema";
import { ThreadBackground, ThreadProgress, ThreadState } from "./model.ts";
import { MutableStruct } from "./schema.ts";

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
export const ActivityStep = MutableStruct({
	/** ISO time it started. */
	at: Schema.String,
	/** Plain words, e.g. "running mise run check", "editing src/x.ts". */
	text: Schema.String,
	/** The Pi tool name, for tool calls. */
	tool: Schema.optionalKey(Schema.String),
	/** Its tool call id (`thread.cancelTool`), for tool calls. */
	toolCallId: Schema.optionalKey(Schema.String),
	/** Set when it finished. */
	durationMs: Schema.optionalKey(Schema.Finite),
	/** The tool call failed. */
	error: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ActivityStep" });
export interface ActivityStep extends Schema.Schema.Type<typeof ActivityStep> {}

/** How old an activity summary may be and still stand in for the live step. */
export const ACTIVITY_SUMMARY_FRESH_MS = 120_000;

/** A model-written summary of what a thread is doing. */
export const ActivitySummary = MutableStruct({
	text: Schema.String,
	/** ISO time it was written. */
	at: Schema.String,
}).annotate({ identifier: "ActivitySummary" });
export interface ActivitySummary extends Schema.Schema.Type<typeof ActivitySummary> {}

/** What one thread is doing. Present while it runs; `activity.get` with a `threadId` also returns the last run. */
export const ThreadActivity = MutableStruct({
	threadId: Schema.String,
	agentId: Schema.String,
	role: Schema.Literals(["agent", "thread"]),
	/** The thread's name (for an agent's own thread, the agent's name). */
	name: Schema.String,
	state: ThreadState,
	/** ISO time the current (or last) run started. Absent while it waits for a slot. */
	runStartedAt: Schema.optionalKey(Schema.String),
	/** ISO time the last run ended; absent while it runs. */
	runEndedAt: Schema.optionalKey(Schema.String),
	/** Plain words for what it is doing now, e.g. "running mise run check", "thinking", "waiting for a free slot". */
	doing: Schema.String,
	/** ISO time `doing` started. */
	doingSince: Schema.String,
	/** Tool calls in this run so far. */
	toolCalls: Schema.Finite,
	/** Cost of this run so far (assistant messages that ended), USD. */
	costUsd: Schema.Finite,
	/** The newest steps, oldest first. */
	recent: Schema.mutable(Schema.Array(ActivityStep)),
	/** The thread's latest progress line (`thread.progress`), when it set one in this run. */
	progress: Schema.optionalKey(ThreadProgress),
	/**
	 * A cheap model's few words on what it is doing now (`models.activity`), from this run. The app
	 * shows it when there is no progress line and it is fresh (`ACTIVITY_SUMMARY_FRESH_MS`).
	 */
	summary: Schema.optionalKey(ActivitySummary),
	/**
	 * `Thread.background`. A thread with one is in the picture also when it does not run: `doing` is
	 * then "waiting on …" (state `idle`) or says what still runs in the background.
	 */
	background: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadBackground))),
}).annotate({ identifier: "ThreadActivity" });
export interface ThreadActivity extends Schema.Schema.Type<typeof ThreadActivity> {}

export const ActivityGetParams = MutableStruct({
	/** One thread, with up to `ACTIVITY_MAX_STEPS` steps (its last run when it is not running). */
	threadId: Schema.optionalKey(Schema.String),
	/** Only this agent's threads. */
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ActivityGetParams" });
export interface ActivityGetParams extends Schema.Schema.Type<typeof ActivityGetParams> {}
export const ActivityGetResult = MutableStruct({
	/** Running threads (or the one asked for), agents first. */
	threads: Schema.mutable(Schema.Array(ThreadActivity)),
}).annotate({ identifier: "ActivityGetResult" });
export interface ActivityGetResult extends Schema.Schema.Type<typeof ActivityGetResult> {}

export const ActivitySubscribeParams = MutableStruct({
	/** Only this agent's threads. */
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ActivitySubscribeParams" });
export interface ActivitySubscribeParams extends Schema.Schema.Type<typeof ActivitySubscribeParams> {}
export const ActivitySubscribeResult = MutableStruct({
	subscriptionId: Schema.String,
	/** The picture now; notifications replace it. */
	threads: Schema.mutable(Schema.Array(ThreadActivity)),
}).annotate({ identifier: "ActivitySubscribeResult" });
export interface ActivitySubscribeResult extends Schema.Schema.Type<typeof ActivitySubscribeResult> {}

export const ActivityUnsubscribeParams = MutableStruct({
	subscriptionId: Schema.String,
}).annotate({ identifier: "ActivityUnsubscribeParams" });
export interface ActivityUnsubscribeParams extends Schema.Schema.Type<typeof ActivityUnsubscribeParams> {}
export const ActivityUnsubscribeResult = MutableStruct({
	unsubscribed: Schema.Boolean,
}).annotate({ identifier: "ActivityUnsubscribeResult" });
export interface ActivityUnsubscribeResult extends Schema.Schema.Type<typeof ActivityUnsubscribeResult> {}

/** Server → client: the whole picture of running threads, replacing the previous one. */
export const ACTIVITY_NOTIFICATION = "activity";
export const ActivityNotificationParams = MutableStruct({
	subscriptionId: Schema.String,
	threads: Schema.mutable(Schema.Array(ThreadActivity)),
}).annotate({ identifier: "ActivityNotificationParams" });
export interface ActivityNotificationParams extends Schema.Schema.Type<typeof ActivityNotificationParams> {}
