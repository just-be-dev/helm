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

import * as Schema from "effect/Schema";
import { TranscriptItem } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/** What a history row holds. `summary` (compaction summaries) is left out of searches by default. */
export const HISTORY_KINDS = ["user", "assistant", "tool_call", "tool_result", "summary"] as const;
export const HistoryKind = Schema.Literals(HISTORY_KINDS).annotate({ identifier: "HistoryKind" });
export type HistoryKind = typeof HistoryKind.Type;

export function isHistoryKind(value: unknown): value is HistoryKind {
	return typeof value === "string" && (HISTORY_KINDS as readonly string[]).includes(value);
}

export const HistorySearchParams = MutableStruct({
	/**
	 * FTS5 syntax: words (all must match), "a phrase", prefix*, OR, NOT. A query FTS5 cannot parse
	 * is retried with each word quoted. Empty: the newest entries that match the filters.
	 */
	query: Schema.String,
	/** A captain id, or "all". Default: the caller's own captain (captain, crew); every captain (dispatch, cli). */
	captainId: Schema.optionalKey(Schema.String),
	/** Only this thread (a crew thread's id is its task's id). */
	threadId: Schema.optionalKey(Schema.String),
	/** Default: every kind but `summary`. */
	kinds: Schema.optionalKey(Schema.mutable(Schema.Array(HistoryKind))),
	/** ISO time, a day (`2026-11-29`), or a duration back from now (`90m`, `24h`, `7d`). */
	since: Schema.optionalKey(Schema.String),
	until: Schema.optionalKey(Schema.String),
	/** Default 10, at most 50. */
	limit: Schema.optionalKey(Schema.Finite),
	/** At most this many hits from one thread. Default 3; 0 for no cap. */
	perThread: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "HistorySearchParams" });
export interface HistorySearchParams extends Schema.Schema.Type<typeof HistorySearchParams> {}

export const HistoryHit = MutableStruct({
	/** `<threadId>:<entryId>`: pass it to `history.read`. */
	ref: Schema.String,
	captainId: Schema.String,
	threadId: Schema.String,
	threadName: Schema.optionalKey(Schema.String),
	kind: HistoryKind,
	/** Tool calls and results: the tool. */
	tool: Schema.optionalKey(Schema.String),
	isError: Schema.optionalKey(Schema.Boolean),
	time: Schema.String,
	/** Matching text around the hit, the hit words in «». */
	snippet: Schema.String,
}).annotate({ identifier: "HistoryHit" });
export interface HistoryHit extends Schema.Schema.Type<typeof HistoryHit> {}

export const HistorySearchResult = MutableStruct({
	hits: Schema.mutable(Schema.Array(HistoryHit)),
	/** Rows that match in scope (before the per-thread cap). */
	total: Schema.Finite,
	/** Set when the query was rewritten because FTS5 could not parse it. */
	rewrittenQuery: Schema.optionalKey(Schema.String),
	/** Session files the index has not caught up with yet (backfill running). */
	pending: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "HistorySearchResult" });
export interface HistorySearchResult extends Schema.Schema.Type<typeof HistorySearchResult> {}

export const HistoryReadParams = MutableStruct({
	/** A hit's ref, `<threadId>:<entryId>`. */
	ref: Schema.String,
	/** Entries before the ref. Default 3, at most 50. */
	before: Schema.optionalKey(Schema.Finite),
	/** Entries after the ref. Default 8, at most 50. */
	after: Schema.optionalKey(Schema.Finite),
	/** Each entry's text is cut to this many characters. Default 2000. */
	maxChars: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "HistoryReadParams" });
export interface HistoryReadParams extends Schema.Schema.Type<typeof HistoryReadParams> {}

export const HistoryReadResult = MutableStruct({
	captainId: Schema.String,
	threadId: Schema.String,
	threadName: Schema.optionalKey(Schema.String),
	items: Schema.mutable(Schema.Array(TranscriptItem)),
	/** Refs of the first and last item: read again around them to page. */
	firstRef: Schema.optionalKey(Schema.String),
	lastRef: Schema.optionalKey(Schema.String),
	/** More entries exist before `firstRef` / after `lastRef`. */
	moreBefore: Schema.Boolean,
	moreAfter: Schema.Boolean,
}).annotate({ identifier: "HistoryReadResult" });
export interface HistoryReadResult extends Schema.Schema.Type<typeof HistoryReadResult> {}

export const HistoryStatsParams = MutableStruct({}).annotate({ identifier: "HistoryStatsParams" });
export type HistoryStatsParams = typeof HistoryStatsParams.Type;

export const HistoryStatsResult = MutableStruct({
	path: Schema.String,
	rows: Schema.Finite,
	sources: Schema.Finite,
	bytes: Schema.Finite,
	pending: Schema.Finite,
	/** Per captain: indexed rows. */
	byCaptain: Schema.mutable(
		Schema.Array(
			MutableStruct({
				captainId: Schema.String,
				rows: Schema.Finite,
			}),
		),
	),
	/** The last completed full pass. */
	lastScanAt: Schema.optionalKey(Schema.String),
	lastScanMs: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "HistoryStatsResult" });
export interface HistoryStatsResult extends Schema.Schema.Type<typeof HistoryStatsResult> {}

export const HistoryRebuildParams = MutableStruct({}).annotate({ identifier: "HistoryRebuildParams" });
export type HistoryRebuildParams = typeof HistoryRebuildParams.Type;

export const HistoryRebuildResult = MutableStruct({
	/** The rebuild runs in the background; `history.stats` shows progress (`pending`). */
	started: Schema.Boolean,
}).annotate({ identifier: "HistoryRebuildResult" });
export interface HistoryRebuildResult extends Schema.Schema.Type<typeof HistoryRebuildResult> {}
