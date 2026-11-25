/**
 * Spend analysis (`usage.summary`): what model spend went to, over a time range.
 *
 * helmd keeps a durable usage ledger (`$HELM_HOME/usage.jsonl`, see `src/daemon/usage/`). Its
 * source of truth is the Pi session files themselves: every assistant message carries its model,
 * token counts and cost, and every compaction (Helm's background summary or Pi's own) carries the
 * usage of the call that wrote it. helmd reads the new part of each session file (threads and the
 * bridge) and appends compact hourly rows to the ledger, so totals survive archived threads,
 * deleted session files and the rotation of `events.jsonl`. Router classifier calls come from
 * `routing.jsonl`; the classifier reports no cost, so they count as calls at $0.
 *
 * Only the user's connections (bridge, CLI, the Helm app) may call `usage.summary`.
 */

/** Time ranges `usage.summary` accepts. Days are helmd's local days; `today` starts at local midnight. */
export const USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

export function isUsageRange(value: unknown): value is UsageRange {
	return typeof value === "string" && (USAGE_RANGES as readonly string[]).includes(value);
}

/**
 * What spend is attributed to:
 * - `bridge`: the bridge model (terminal bridge and the app's hosted bridge share its sessions);
 * - `captain`: captains' own turns;
 * - `crew`: crew threads' turns;
 * - `compaction`: context summaries (Helm's background compaction and Pi's own), in any session;
 * - `classifier`: the router's classifier calls (no cost data; counted as calls).
 */
export const USAGE_ROLES = ["bridge", "captain", "crew", "compaction", "classifier"] as const;
export type UsageRole = (typeof USAGE_ROLES)[number];

/** Token counts and cost of a group of model calls. */
export interface UsageTotals {
	/** Model calls (assistant messages, summaries, classifier calls). */
	calls: number;
	/** Uncached input tokens. */
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
}

export interface UsageByRole extends UsageTotals {
	role: UsageRole;
}

export interface UsageByModel extends UsageTotals {
	/** "provider/id", or "unknown". */
	model: string;
}

export interface UsageByCaptain extends UsageTotals {
	captainId: string;
	/** Absent when the captain no longer exists. */
	name?: string;
	archived?: boolean;
}

export interface UsageByThread extends UsageTotals {
	threadId: string;
	captainId: string;
	role: "captain" | "crew";
	/** Thread name; for a captain's own thread, the captain's name. Absent when the thread is gone. */
	name?: string;
	kind?: string;
	/** The thread's model now ("provider/id"). */
	model?: string;
	state?: string;
	archived: boolean;
	/** Part of `costUsd` spent on compaction summaries of this thread. */
	compactionUsd: number;
}

/** One bar of the trend: a local day (`YYYY-MM-DD`), or an hour (`YYYY-MM-DDTHH`, local) for `today`. */
export interface UsageTrendPoint {
	start: string;
	costUsd: number;
	calls: number;
}

export interface UsageSummaryParams {
	/** Default `7d`. */
	range?: UsageRange;
	/** Rows of `byThread` (default 20, at most 200). */
	topThreads?: number;
	/** Restrict to one captain (its threads, its compactions; no bridge or classifier). */
	captainId?: string;
}

export interface UsageSummaryResult {
	range: UsageRange;
	/** ISO start of the range (absent for `all`). */
	since?: string;
	/** ISO time the summary was made. */
	until: string;
	total: UsageTotals;
	/**
	 * Share of prompt tokens read from the cache: cacheRead / (input + cacheRead + cacheWrite).
	 * 0 when there were none.
	 */
	cacheReadShare: number;
	/** Every role, in `USAGE_ROLES` order (zero rows included). */
	byRole: UsageByRole[];
	/** By cost, highest first. */
	byModel: UsageByModel[];
	/** By cost, highest first. */
	byCaptain: UsageByCaptain[];
	/** The top threads by cost, highest first (`topThreads`). */
	byThread: UsageByThread[];
	/** Threads with any usage in the range (`byThread` may be cut short). */
	threadCount: number;
	/** Hours for `today`, days otherwise (zero-filled, oldest first). */
	trendUnit: "hour" | "day";
	trend: UsageTrendPoint[];
	/** ISO time of the oldest usage the ledger holds (absent when empty). */
	firstAt?: string;
	/** What the numbers do not include, in plain words. */
	notes: string[];
}

export function emptyUsageTotals(): UsageTotals {
	return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

/** cacheRead / (input + cacheRead + cacheWrite), 0 without prompt tokens. */
export function cacheReadShare(t: UsageTotals): number {
	const prompt = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
	return prompt > 0 ? t.cacheReadTokens / prompt : 0;
}
