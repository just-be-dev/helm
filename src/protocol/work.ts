/**
 * Recent work (docs/DESIGN.md "Recent work"): helmd keeps a per-captain work log from the events
 * it already publishes, and a cheap model folds the log into a short rolling summary: one paragraph
 * for the user (`recap`, what shipped lately) and, behind it, the captain's recent pieces of work.
 * Each piece links back to the log entries that drove it (the captain's memory and the CLI).
 */

/** What one work-log entry records. */
export type WorkLogKind =
	/** The user asked the captain something (`captain.message`, source `user`). */
	| "ask"
	/** The user answered a needs-you item (a `needsYou.answer` delivery). */
	| "answer"
	/** A schedule fired a task at the captain. */
	| "schedule"
	/** The captain's reply at the end of a turn. */
	| "reply"
	/** The captain started a crew thread; `text` is the brief. */
	| "crew_start"
	/** A crew thread's turn settled; `text` is its report. */
	| "crew_report"
	/** A crew thread was archived, or ended in error. */
	| "crew_end"
	/** The captain asked the user something (a needs-you item was added). */
	| "needs_you"
	/** A needs-you item left the open list (`outcome`, with the user's answer when there was one). */
	| "resolved"
	/** The captain listed something as done in its digest. */
	| "done";

export const WORK_LOG_KINDS: readonly WorkLogKind[] = [
	"ask",
	"answer",
	"schedule",
	"reply",
	"crew_start",
	"crew_report",
	"crew_end",
	"needs_you",
	"resolved",
	"done",
];

export interface WorkLogEntry {
	/** `e<seq>` of the event it came from, `e<seq>.<n>` for the n-th entry of one event. */
	id: string;
	/** Seq of the event it came from. */
	seq: number;
	/** ISO 8601. */
	time: string;
	kind: WorkLogKind;
	/** Excerpt (see `WORK_TEXT_MAX`). */
	text: string;
	/** `captain.message` id (ask, answer, schedule), or the user message a reply answers. */
	messageId?: string;
	threadId?: string;
	threadName?: string;
	/** Needs-you or done item id. */
	itemId?: string;
	/** Commit hashes named in the text (done items, replies, reports). */
	commits?: string[];
	/** Cost of a crew turn (crew_report). */
	costUsd?: number;
	/** resolved: `resolved` or `dropped`; crew_end: `archived` or `error`. */
	outcome?: string;
	/** resolved: the user's answer (option or words). */
	answer?: string;
}

/** Text kept per log entry: requests and briefs longest, reports next, the rest shorter. */
export const WORK_TEXT_MAX = { ask: 2000, brief: 2000, report: 1200, other: 600 } as const;
/** Entries a captain's log keeps (the newest), and the age past which entries are dropped. */
export const WORK_LOG_MAX = 1000;
export const WORK_LOG_MAX_DAYS = 30;

export type WorkStatus = "done" | "in_progress" | "waiting" | "abandoned";
export const WORK_STATUSES: readonly WorkStatus[] = ["done", "in_progress", "waiting", "abandoned"];

/** What a piece of work links to; helmd derives these from the log entries the model cited. */
export interface WorkSources {
	/** Work-log entry ids. */
	logIds: string[];
	/** User messages (asks and answers). */
	messageIds: string[];
	/** Crew threads. */
	threadIds: string[];
	/** Needs-you items. */
	needsYouIds: string[];
	commits: string[];
}

/** One piece of work. */
export interface WorkEntry {
	/** Stable across summaries: `w-<n>`. */
	id: string;
	/** Short, e.g. "Text wrapping in the app". */
	title: string;
	/** A few sentences: what was asked and why, what was done, decisions, outcome. */
	summary: string;
	status: WorkStatus;
	/** Commit, branch or state in a few words, e.g. "merged 9a134ec". */
	outcome?: string;
	/** Time of the oldest and newest log entry it covers. */
	startedAt?: string;
	updatedAt: string;
	sources: WorkSources;
	/** Spend of its crew threads (`Thread.usage.costUsd`), when it has any. */
	costUsd?: number;
	/** The driving context, in `work.recent` with `context: true` only. */
	context?: WorkContext;
}

/** The log entries behind a piece of work, for a view to expand. */
export interface WorkContext {
	/** The user's requests and answers, oldest first. */
	asks: WorkLogEntry[];
	/** Crew briefs (crew_start), oldest first. */
	briefs: WorkLogEntry[];
	/** Needs-you items and how they ended. */
	decisions: WorkLogEntry[];
	/** The newest crew report or captain reply: the outcome as the agents put it. */
	latest?: WorkLogEntry;
}

export interface WorkSummary {
	captainId: string;
	/**
	 * What the user sees: one short paragraph (2–4 sentences) of what shipped or finished lately, or
	 * one line saying nothing did. Rewritten by every update; absent in summaries written before it
	 * existed (helmd writes one on the next update).
	 */
	recap?: string;
	/** Newest first. At most `recentWork.maxEntries`. The detail behind `recap`. */
	entries: WorkEntry[];
	/** Older work in one short paragraph ("" when none). */
	earlier: string;
	/** Number of the next new entry id (`w-<n>`), so ids are never reused. */
	nextId?: number;
	/** Seq of the newest log entry folded in. */
	throughSeq: number;
	updatedAt: string;
	/** Model that wrote the last update, "provider/id". */
	model?: string;
	/** Cost of the last update, and of all updates so far. */
	lastCostUsd?: number;
	totalCostUsd?: number;
}

/** Limits on what the model may write (helmd cuts longer text). */
export const WORK_TITLE_MAX = 80;
export const WORK_SUMMARY_MAX = 700;
export const WORK_OUTCOME_MAX = 80;
export const WORK_EARLIER_MAX = 1200;
export const WORK_RECAP_MAX = 600;

export interface WorkRecentParams {
	/** Omit on a captain connection (its own). Required for the user's clients. */
	captainId?: string;
	/** Fill `WorkEntry.context` from the log. Default false. */
	context?: boolean;
}
export interface WorkRecentResult {
	/** Undefined until the first summary. */
	summary?: WorkSummary;
	/** Log entries newer than the summary (not folded in yet). */
	pending: number;
	/** A summary is being written now. */
	running: boolean;
	/** The last attempt failed (cleared by the next success). */
	lastError?: string;
}

export interface WorkSummarizeParams {
	captainId?: string;
}
export interface WorkSummarizeResult {
	/** True when a summary started (or one was already running). */
	started: boolean;
	/** Why not, when `started` is false (nothing new, turned off). */
	reason?: string;
}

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
 * A summary as Markdown: the Drive's RECENT.md (`title`), `helm captain recent` and Dispatch's
 * /recent. The recap paragraph first, then the pieces of work behind it under "Details". With
 * `context`, each entry quotes the user's first request and the first crew brief.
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
		if (brief) lines.push("", `> Brief to ${brief.threadId ?? "crew"}: ${oneLine(brief.text, 300)}`);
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
