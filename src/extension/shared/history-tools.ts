/**
 * `history_search` and `history_read`, shared by captains and crew (docs/design/history.md):
 * full-text search over the captain's sessions and its crew threads, then the conversation
 * around a hit. helmd scopes both (crew: their own captain only).
 */

import { Type } from "typebox";
import { formatRead, formatSearch } from "../../client/history-format.ts";
import { HISTORY_KINDS, type HistoryReadParams, type HistorySearchParams } from "../../protocol/history.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "../captain/tool-kit.ts";

export const HISTORY_SEARCH_TOOL_NAME = "history_search";
export const HISTORY_READ_TOOL_NAME = "history_read";

export function historySearch(ctx: { client: ClientSource }, role: "captain" | "crew") {
	const scope =
		role === "captain"
			? 'your own conversation (including what was compacted away) and every crew thread you ran, archived ones included. Pass captain to search another captain (read-only) or "all".'
			: "your captain's whole history: its conversation with the user and every crew thread it ran, archived ones included (yours too).";
	return defineHelmTool({
		name: HISTORY_SEARCH_TOOL_NAME,
		label: "Search history",
		description: `Full-text search over past conversations: ${scope}

Use it before asking about something that may already have been said or decided, or before redoing work an earlier thread may have done. Each hit has a ref (thread:entry); read the conversation around it with history_read. If nothing matches, search again with other or fewer words. Hits are past events: current state is in tasks, the digest and NOTES.md.

Query syntax (SQLite FTS5): words all must match; "a phrase"; prefix*; a OR b; a NOT b. An empty query lists the newest entries matching the filters.`,
		promptSnippet: "Search past conversations (yours before compaction, crew threads, the user's requests)",
		parameters: Type.Object({
			query: Type.String({ description: 'Words to find, e.g. oauth "client id" or compact*. Empty: newest entries.' }),
			...(role === "captain"
				? { captain: Type.Optional(Type.String({ description: 'Another captain\'s id, or "all". Default: yours.' })) }
				: {}),
			thread: Type.Optional(
				Type.String({ description: "Only this thread (a crew thread id such as helm-34, or a captain's thread)." }),
			),
			kind: Type.Optional(
				Type.Array(stringEnum(HISTORY_KINDS), {
					description: "Only these kinds. Default all but summary (compaction summaries).",
				}),
			),
			since: Type.Optional(
				Type.String({ description: "ISO time, a day (2026-11-29), or back from now: 90m, 24h, 7d." }),
			),
			until: Type.Optional(Type.String({ description: "Same forms as since." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Hits. Default 10." })),
		}),
		async execute(_id, params) {
			const request: HistorySearchParams = { query: params.query };
			const captain = (params as { captain?: string }).captain;
			if (captain) request.captainId = captain;
			if (params.thread) request.threadId = params.thread;
			if (params.kind && params.kind.length > 0) request.kinds = params.kind;
			if (params.since) request.since = params.since;
			if (params.until) request.until = params.until;
			if (params.limit) request.limit = params.limit;
			const result = await callHelm(ctx.client, "history.search", request);
			return textResult(formatSearch(result, { showCaptain: captain !== undefined }), result);
		},
	});
}

export function historyRead(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: HISTORY_READ_TOOL_NAME,
		label: "Read history",
		description:
			"Read the conversation around a history_search hit: a few entries before the ref and more after it, with tool calls and (cut) tool results. Page with the first or last ref shown.",
		promptSnippet: "Read the conversation around a history_search hit",
		parameters: Type.Object({
			ref: Type.String({ description: "A ref from history_search, e.g. helm-34:3f9a1c0e." }),
			before: Type.Optional(Type.Integer({ minimum: 0, maximum: 50, description: "Entries before. Default 3." })),
			after: Type.Optional(Type.Integer({ minimum: 0, maximum: 50, description: "Entries after. Default 8." })),
			maxChars: Type.Optional(
				Type.Integer({ minimum: 100, maximum: 50000, description: "Characters per entry. Default 2000." }),
			),
		}),
		async execute(_id, params) {
			const request: HistoryReadParams = { ref: params.ref };
			if (params.before !== undefined) request.before = params.before;
			if (params.after !== undefined) request.after = params.after;
			if (params.maxChars !== undefined) request.maxChars = params.maxChars;
			const result = await callHelm(ctx.client, "history.read", request);
			return textResult(formatRead(result), result);
		},
	});
}
