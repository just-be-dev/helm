/**
 * Plain-text rendering of `history.search` / `history.read` results, shared by the agent tools
 * (`history_search`, `history_read`) and `helm history`. Node built-ins only.
 */

import type { HistoryReadResult, HistorySearchResult } from "../protocol/history.ts";
import type { TranscriptItem } from "../protocol/model.ts";

function shortTime(iso: string): string {
	return iso ? iso.slice(0, 16).replace("T", " ") : "?";
}

export function formatSearch(result: HistorySearchResult, options: { showCaptain?: boolean } = {}): string {
	const lines: string[] = [];
	if (result.rewrittenQuery) lines.push(`(query searched as ${result.rewrittenQuery})`);
	if (result.hits.length === 0) {
		lines.push("No matches. Try other words, fewer words, a prefix (compact*), or a wider since/kind.");
	}
	for (const hit of result.hits) {
		const who = options.showCaptain ? `${hit.captainId}/` : "";
		const name = hit.threadName ? ` "${hit.threadName}"` : "";
		const kind = hit.tool ? `${hit.kind}(${hit.tool}${hit.isError ? ", error" : ""})` : hit.kind;
		lines.push(`${hit.ref}  ${shortTime(hit.time)}  ${who}${hit.threadId}${name}  ${kind}\n    ${hit.snippet}`);
	}
	const more = result.total - result.hits.length;
	if (result.hits.length > 0) {
		lines.push(
			more > 0
				? `${more} more match${more === 1 ? "" : "es"} (capped per thread); narrow with thread/kind/since. Read a ref with history_read.`
				: "Read a ref with history_read for the surrounding conversation.",
		);
	}
	if (result.pending) lines.push(`(index catching up: ${result.pending} session file(s) pending)`);
	return lines.join("\n");
}

function itemText(item: TranscriptItem): string {
	switch (item.role) {
		case "assistant": {
			const calls = (item.toolCalls ?? []).map((c) => {
				let args = JSON.stringify(c.args);
				if (args.length > 300) args = `${args.slice(0, 299)}…`;
				return `  → ${c.name} ${args}`;
			});
			return [item.text, ...calls].filter((t) => t.length > 0).join("\n");
		}
		case "tool":
			return item.text;
		default:
			return item.text;
	}
}

export function formatRead(result: HistoryReadResult): string {
	const name = result.threadName ? ` "${result.threadName}"` : "";
	const lines = [`${result.captainId}/${result.threadId}${name}`];
	if (result.moreBefore && result.firstRef)
		lines.push(`(earlier entries: history_read ${result.firstRef} with before)`);
	for (const item of result.items) {
		const label =
			item.role === "tool"
				? `tool ${item.toolName ?? ""}${item.isError ? " (error)" : ""}`.trim()
				: item.role === "custom"
					? (item.customType ?? "custom")
					: item.role;
		lines.push(`--- [${result.threadId}:${item.entryId}] ${shortTime(item.timestamp)} ${label}`);
		lines.push(itemText(item));
	}
	if (result.moreAfter && result.lastRef) lines.push(`(later entries: history_read ${result.lastRef} with after)`);
	return lines.join("\n");
}
