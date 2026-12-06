/**
 * Turning Pi session entries into history rows (docs/design/history.md "The index"), and
 * redacting secret-shaped strings before anything is indexed or shown.
 */

import type { HistoryKind } from "../../protocol/history.ts";

export interface HistoryRow {
	entryId: string;
	ts: string;
	kind: HistoryKind;
	tool?: string;
	isError?: boolean;
	body: string;
}

/** A tool call's name and arguments, cut to this. */
export const TOOL_CALL_MAX_CHARS = 1000;
/** A tool result keeps its head and tail. */
export const TOOL_RESULT_HEAD_CHARS = 1500;
export const TOOL_RESULT_TAIL_CHARS = 500;
/** Any other row (a pasted log in a user message, a long summary). */
export const TEXT_MAX_CHARS = 16_000;

/** Helm's blocks in a compaction summary (the state block and the recall note): not worth indexing. */
const STATE_BLOCK = /<helm-(state|recall)>[\s\S]*?(<\/helm-\1>|$)/g;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
	[/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, "[redacted]"],
	[/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, "[redacted]"],
	[/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [redacted]"],
	[
		/\b([A-Za-z_]*(?:token|secret|password|passwd|api[_-]?key|apikey)[A-Za-z_]*)(["']?\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{12,})/gi,
		"$1$2[redacted]",
	],
];

/** Blank out strings shaped like credentials (API keys, bearer tokens, private keys, `token=…`). */
export function redact(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
	return out;
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function headTail(text: string, head: number, tail: number): string {
	if (text.length <= head + tail + 20) return text;
	return `${text.slice(0, head)}\n[…${text.length - head - tail} chars…]\n${text.slice(-tail)}`;
}

type Block = Record<string, unknown>;

function blocks(content: unknown): Block[] {
	return Array.isArray(content) ? (content as Block[]) : [];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const b of blocks(content)) if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
	return parts.join("\n").trim();
}

interface SessionEntry {
	type?: string;
	id?: string;
	timestamp?: string;
	summary?: string;
	message?: { role?: string; content?: unknown; toolName?: string; isError?: boolean };
}

/** The rows of one session line (none for a torn line, a system entry, thinking or images). */
export function rowsOfLine(line: string): HistoryRow[] {
	let entry: SessionEntry;
	try {
		entry = JSON.parse(line) as SessionEntry;
	} catch {
		return [];
	}
	if (!entry || typeof entry.id !== "string") return [];
	const base = { entryId: entry.id, ts: typeof entry.timestamp === "string" ? entry.timestamp : "" };
	const rows: HistoryRow[] = [];
	const push = (row: Omit<HistoryRow, "entryId" | "ts">): void => {
		const body = redact(row.body).trim();
		if (body) rows.push({ ...base, ...row, body });
	};
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		if (typeof entry.summary === "string")
			push({ kind: "summary", body: cut(entry.summary.replace(STATE_BLOCK, ""), TEXT_MAX_CHARS) });
		return rows;
	}
	if (entry.type !== "message" || !entry.message) return rows;
	const m = entry.message;
	switch (m.role) {
		case "user":
			push({ kind: "user", body: cut(textOf(m.content), TEXT_MAX_CHARS) });
			break;
		case "assistant": {
			push({ kind: "assistant", body: cut(textOf(m.content), TEXT_MAX_CHARS) });
			for (const b of blocks(m.content)) {
				if (b?.type !== "toolCall" || typeof b.name !== "string") continue;
				let args = "";
				try {
					args = JSON.stringify(b.arguments ?? {});
				} catch {
					// unserializable arguments: keep the name
				}
				push({ kind: "tool_call", tool: b.name, body: cut(`${b.name} ${args}`, TOOL_CALL_MAX_CHARS) });
			}
			break;
		}
		case "toolResult": {
			const row: Omit<HistoryRow, "entryId" | "ts"> = {
				kind: "tool_result",
				body: headTail(textOf(m.content), TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS),
			};
			if (m.toolName) row.tool = m.toolName;
			if (m.isError) row.isError = true;
			push(row);
			break;
		}
		default:
			break;
	}
	return rows;
}
