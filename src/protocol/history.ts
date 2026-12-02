/**
 * Searchable history (docs/design/history.md): helmd keeps a full-text index of every captain's
 * and crew thread's Pi session (`$HELM_HOME/history.db`, see `src/daemon/history/`), so agents can
 * find what was said or done before a compaction or in another thread, then read the entries
 * around a hit.
 *
 * Scope: a captain searches its own captain (its session and all its crew threads) by default and
 * may search another captain, or all of them, read-only. A crew thread searches its own captain
 * only. The user's connections (dispatch, cli) search every captain. Only Helm's own sessions are
 * indexed, never the user's other Pi sessions.
 */

import type { TranscriptItem } from "./model.ts";

/** What a history row holds. `summary` (compaction summaries) is left out of searches by default. */
export const HISTORY_KINDS = ["user", "assistant", "tool_call", "tool_result", "summary"] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];

export function isHistoryKind(value: unknown): value is HistoryKind {
	return typeof value === "string" && (HISTORY_KINDS as readonly string[]).includes(value);
}

export interface HistorySearchParams {
	/**
	 * FTS5 syntax: words (all must match), "a phrase", prefix*, OR, NOT. A query FTS5 cannot parse
	 * is retried with each word quoted. Empty: the newest entries that match the filters.
	 */
	query: string;
	/** A captain id, or "all". Default: the caller's own captain (captain, crew); every captain (dispatch, cli). */
	captainId?: string;
	/** Only this thread (a crew thread's id is its task's id). */
	threadId?: string;
	/** Default: every kind but `summary`. */
	kinds?: HistoryKind[];
	/** ISO time, a day (`2026-11-29`), or a duration back from now (`90m`, `24h`, `7d`). */
	since?: string;
	until?: string;
	/** Default 10, at most 50. */
	limit?: number;
	/** At most this many hits from one thread. Default 3; 0 for no cap. */
	perThread?: number;
}

export interface HistoryHit {
	/** `<threadId>:<entryId>`: pass it to `history.read`. */
	ref: string;
	captainId: string;
	threadId: string;
	threadName?: string;
	kind: HistoryKind;
	/** Tool calls and results: the tool. */
	tool?: string;
	isError?: boolean;
	time: string;
	/** Matching text around the hit, the hit words in «». */
	snippet: string;
}

export interface HistorySearchResult {
	hits: HistoryHit[];
	/** Rows that match in scope (before the per-thread cap). */
	total: number;
	/** Set when the query was rewritten because FTS5 could not parse it. */
	rewrittenQuery?: string;
	/** Session files the index has not caught up with yet (backfill running). */
	pending?: number;
}

export interface HistoryReadParams {
	/** A hit's ref, `<threadId>:<entryId>`. */
	ref: string;
	/** Entries before the ref. Default 3, at most 50. */
	before?: number;
	/** Entries after the ref. Default 8, at most 50. */
	after?: number;
	/** Each entry's text is cut to this many characters. Default 2000. */
	maxChars?: number;
}

export interface HistoryReadResult {
	captainId: string;
	threadId: string;
	threadName?: string;
	items: TranscriptItem[];
	/** Refs of the first and last item: read again around them to page. */
	firstRef?: string;
	lastRef?: string;
	/** More entries exist before `firstRef` / after `lastRef`. */
	moreBefore: boolean;
	moreAfter: boolean;
}

export type HistoryStatsParams = Record<string, never>;

export interface HistoryStatsResult {
	path: string;
	rows: number;
	sources: number;
	bytes: number;
	pending: number;
	/** Per captain: indexed rows. */
	byCaptain: Array<{ captainId: string; rows: number }>;
	/** The last completed full pass. */
	lastScanAt?: string;
	lastScanMs?: number;
}

export type HistoryRebuildParams = Record<string, never>;

export interface HistoryRebuildResult {
	/** The rebuild runs in the background; `history.stats` shows progress (`pending`). */
	started: boolean;
}
