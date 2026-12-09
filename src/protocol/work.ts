/**
 * Recent work (docs/DESIGN.md "Recent work"): helmd keeps a per-agent work log from the events
 * it already publishes, and a cheap model folds the log into a short rolling summary: one paragraph
 * for the user (`recap`, what shipped lately) and, behind it, the agent's recent pieces of work.
 * Each piece links back to the log entries that drove it (the agent's memory and the CLI).
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** What one work-log entry records. */
export const WorkLogKind = Schema.Literals([
	"ask",
	"answer",
	"schedule",
	"reply",
	"thread_start",
	"thread_report",
	"thread_end",
	"needs_you",
	"resolved",
	"done",
]).annotate({ identifier: "WorkLogKind" });
export type WorkLogKind = typeof WorkLogKind.Type;

export const WORK_LOG_KINDS: readonly WorkLogKind[] = [
	"ask",
	"answer",
	"schedule",
	"reply",
	"thread_start",
	"thread_report",
	"thread_end",
	"needs_you",
	"resolved",
	"done",
];

export const WorkLogEntry = MutableStruct({
	/** `e<seq>` of the event it came from, `e<seq>.<n>` for the n-th entry of one event. */
	id: Schema.String,
	/** Seq of the event it came from. */
	seq: Schema.Finite,
	/** ISO 8601. */
	time: Schema.String,
	kind: WorkLogKind,
	/** Excerpt (see `WORK_TEXT_MAX`). */
	text: Schema.String,
	/** `agent.message` id (ask, answer, schedule), or the user message a reply answers. */
	messageId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
	threadName: Schema.optionalKey(Schema.String),
	/** Needs-you or done item id. */
	itemId: Schema.optionalKey(Schema.String),
	/** Commit hashes named in the text (done items, replies, reports). */
	commits: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Cost of a thread turn (thread_report). */
	costUsd: Schema.optionalKey(Schema.Finite),
	/** resolved: `resolved` or `dropped`; thread_end: `archived` or `error`. */
	outcome: Schema.optionalKey(Schema.String),
	/** resolved: the user's answer (option or words). */
	answer: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "WorkLogEntry" });
export interface WorkLogEntry extends Schema.Schema.Type<typeof WorkLogEntry> {}

/** Text kept per log entry: requests and briefs longest, reports next, the rest shorter. */
export const WORK_TEXT_MAX = { ask: 2000, brief: 2000, report: 1200, other: 600 } as const;
/** Entries an agent's log keeps (the newest), and the age past which entries are dropped. */
export const WORK_LOG_MAX = 1000;
export const WORK_LOG_MAX_DAYS = 30;

export const WorkStatus = Schema.Literals(["done", "in_progress", "waiting", "abandoned"]).annotate({
	identifier: "WorkStatus",
});
export type WorkStatus = typeof WorkStatus.Type;
export const WORK_STATUSES: readonly WorkStatus[] = ["done", "in_progress", "waiting", "abandoned"];

/** What a piece of work links to; helmd derives these from the log entries the model cited. */
export const WorkSources = MutableStruct({
	/** Work-log entry ids. */
	logIds: Schema.mutable(Schema.Array(Schema.String)),
	/** User messages (asks and answers). */
	messageIds: Schema.mutable(Schema.Array(Schema.String)),
	/** Threads. */
	threadIds: Schema.mutable(Schema.Array(Schema.String)),
	/** Needs-you items. */
	needsYouIds: Schema.mutable(Schema.Array(Schema.String)),
	commits: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "WorkSources" });
export interface WorkSources extends Schema.Schema.Type<typeof WorkSources> {}

/** The log entries behind a piece of work, for a view to expand. */
export const WorkContext = MutableStruct({
	/** The user's requests and answers, oldest first. */
	asks: Schema.mutable(Schema.Array(WorkLogEntry)),
	/** Thread briefs (thread_start), oldest first. */
	briefs: Schema.mutable(Schema.Array(WorkLogEntry)),
	/** Needs-you items and how they ended. */
	decisions: Schema.mutable(Schema.Array(WorkLogEntry)),
	/** The newest thread report or agent reply: the outcome as the agents put it. */
	latest: Schema.optionalKey(WorkLogEntry),
}).annotate({ identifier: "WorkContext" });
export interface WorkContext extends Schema.Schema.Type<typeof WorkContext> {}

/** One piece of work. */
export const WorkEntry = MutableStruct({
	/** Stable across summaries: `w-<n>`. */
	id: Schema.String,
	/** Short, e.g. "Text wrapping in the app". */
	title: Schema.String,
	/** A few sentences: what was asked and why, what was done, decisions, outcome. */
	summary: Schema.String,
	status: WorkStatus,
	/** Commit, branch or state in a few words, e.g. "merged 9a134ec". */
	outcome: Schema.optionalKey(Schema.String),
	/** Time of the oldest and newest log entry it covers. */
	startedAt: Schema.optionalKey(Schema.String),
	updatedAt: Schema.String,
	sources: WorkSources,
	/** Spend of its threads (`Thread.usage.costUsd`), when it has any. */
	costUsd: Schema.optionalKey(Schema.Finite),
	/** The driving context, in `work.recent` with `context: true` only. */
	context: Schema.optionalKey(WorkContext),
}).annotate({ identifier: "WorkEntry" });
export interface WorkEntry extends Schema.Schema.Type<typeof WorkEntry> {}

export const WorkSummary = MutableStruct({
	agentId: Schema.String,
	/**
	 * What the user sees: one short paragraph (2–4 sentences) of what shipped or finished lately, or
	 * one line saying nothing did. Rewritten by every update; absent in summaries written before it
	 * existed (helmd writes one on the next update).
	 */
	recap: Schema.optionalKey(Schema.String),
	/** Newest first. At most `recentWork.maxEntries`. The detail behind `recap`. */
	entries: Schema.mutable(Schema.Array(WorkEntry)),
	/** Older work in one short paragraph ("" when none). */
	earlier: Schema.String,
	/** Number of the next new entry id (`w-<n>`), so ids are never reused. */
	nextId: Schema.optionalKey(Schema.Finite),
	/** Seq of the newest log entry folded in. */
	throughSeq: Schema.Finite,
	updatedAt: Schema.String,
	/** Model that wrote the last update, "provider/id". */
	model: Schema.optionalKey(Schema.String),
	/** Cost of the last update, and of all updates so far. */
	lastCostUsd: Schema.optionalKey(Schema.Finite),
	totalCostUsd: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "WorkSummary" });
export interface WorkSummary extends Schema.Schema.Type<typeof WorkSummary> {}

/** Limits on what the model may write (helmd cuts longer text). */
export const WORK_TITLE_MAX = 80;
export const WORK_SUMMARY_MAX = 700;
export const WORK_OUTCOME_MAX = 80;
export const WORK_EARLIER_MAX = 1200;
export const WORK_RECAP_MAX = 600;

export const WorkRecentParams = MutableStruct({
	/** Omit on an agent connection (its own). Required for the user's clients. */
	agentId: Schema.optionalKey(Schema.String),
	/** Fill `WorkEntry.context` from the log. Default false. */
	context: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "WorkRecentParams" });
export interface WorkRecentParams extends Schema.Schema.Type<typeof WorkRecentParams> {}
export const WorkRecentResult = MutableStruct({
	/** Undefined until the first summary. */
	summary: Schema.optionalKey(WorkSummary),
	/** Log entries newer than the summary (not folded in yet). */
	pending: Schema.Finite,
	/** A summary is being written now. */
	running: Schema.Boolean,
	/** The last attempt failed (cleared by the next success). */
	lastError: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "WorkRecentResult" });
export interface WorkRecentResult extends Schema.Schema.Type<typeof WorkRecentResult> {}

export const WorkSummarizeParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "WorkSummarizeParams" });
export interface WorkSummarizeParams extends Schema.Schema.Type<typeof WorkSummarizeParams> {}
export const WorkSummarizeResult = MutableStruct({
	/** True when a summary started (or one was already running). */
	started: Schema.Boolean,
	/** Why not, when `started` is false (nothing new, turned off). */
	reason: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "WorkSummarizeResult" });
export interface WorkSummarizeResult extends Schema.Schema.Type<typeof WorkSummarizeResult> {}

// ---------------------------------------------------------------------------- text forms

const STATUS_LABEL: Record<WorkStatus, string> = {
	done: "done",
	in_progress: "in progress",
	waiting: "waiting",
	abandoned: "abandoned",
};

/** "Title (done: merged 9a134ec, 2026-11-27)". */
export function workEntryHeading(entry: WorkEntry): string {
	const outcome = entry.outcome ? `: ${entry.outcome}` : "";
	return `${entry.title} (${STATUS_LABEL[entry.status]}${outcome}, ${entry.updatedAt.slice(0, 10)})`;
}

/** "threads helm-3; needs-you 1a2b; commits 9a134ec; $4.10" ("" when none). */
export function workEntrySources(entry: WorkEntry): string {
	const s = entry.sources;
	const parts: string[] = [];
	if (s.threadIds.length > 0) parts.push(`threads ${s.threadIds.join(", ")}`);
	if (s.needsYouIds.length > 0) parts.push(`needs-you ${s.needsYouIds.join(", ")}`);
	if (s.commits.length > 0) parts.push(`commits ${s.commits.join(", ")}`);
	if (entry.costUsd !== undefined) parts.push(`$${entry.costUsd.toFixed(2)}`);
	return parts.join("; ");
}

const oneLine = (text: string, max: number): string => {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * A summary as Markdown: the Drive's RECENT.md (`title`), `helm agent recent` and Orchestrator's
 * /recent. The recap paragraph first, then the pieces of work behind it under "Details". With
 * `context`, each entry quotes the user's first request and the first thread brief.
 */
export function formatWorkSummary(
	result: WorkRecentResult,
	options: { title?: string; context?: boolean; note?: string } = {},
): string {
	const lines: string[] = [];
	if (options.title) lines.push(`# ${options.title}`, "");
	if (options.note) lines.push(options.note, "");
	const summary = result.summary;
	if (!summary) {
		lines.push(
			result.running
				? "The first summary is being written; try again in a minute."
				: `No summary yet${result.pending > 0 ? ` (${result.pending} log entries waiting)` : ""}.`,
		);
		if (result.lastError) lines.push(`Last attempt failed: ${result.lastError}`);
		return `${lines.join("\n")}\n`;
	}
	if (summary.recap) lines.push(summary.recap, "");
	if (summary.entries.length === 0 && !summary.recap) lines.push("Nothing yet.", "");
	if (summary.entries.length > 0 || summary.earlier) lines.push("## Details", "");
	for (const entry of summary.entries) {
		lines.push(`### ${workEntryHeading(entry)}`, "", entry.summary);
		const ctx = options.context ? entry.context : undefined;
		const ask = ctx?.asks[0];
		if (ask) lines.push("", `> Asked (${ask.time.slice(0, 10)}): ${oneLine(ask.text, 400)}`);
		const brief = ctx?.briefs[0];
		if (brief) lines.push("", `> Brief to ${brief.threadId ?? "thread"}: ${oneLine(brief.text, 300)}`);
		const sources = workEntrySources(entry);
		if (sources) lines.push("", `Sources: ${sources}`);
		lines.push("");
	}
	if (summary.earlier) lines.push("### Earlier", "", summary.earlier, "");
	const extra: string[] = [];
	if (result.pending > 0)
		extra.push(`${result.pending} newer log entries not summarised yet${result.running ? " (summarising now)" : ""}`);
	if (result.lastError) extra.push(`last attempt failed: ${result.lastError}`);
	if (extra.length > 0) lines.push(`_${extra.join("; ")}._`, "");
	return lines.join("\n");
}
