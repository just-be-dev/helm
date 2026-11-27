/**
 * Read a thread transcript straight from its Pi session file (JSONL, docs/session-format.md).
 * Works whether or not a child is running: Pi appends whole lines, and a torn last line is
 * skipped. Entry ids are Pi's stable cursors.
 */

import { readFileSync } from "node:fs";
import type { TranscriptItem, TranscriptToolCall } from "../protocol/model.ts";

interface Entry {
	type: string;
	id?: string;
	timestamp?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolName?: string;
		isError?: boolean;
		customType?: string;
		toolCallId?: string;
		durationMs?: number;
		details?: { diff?: unknown; patch?: unknown };
		model?: string;
		usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
		stopReason?: string;
		errorMessage?: string;
	};
	summary?: string;
	tokensBefore?: number;
}

/** Longest string kept in a tool call's arguments (an edit's old and new text). */
const ARG_MAX_CHARS = 4000;
/** Tool output is what people open to read: keep more of it than prose. */
const TOOL_TEXT_MAX_CHARS = 12000;

function cap(value: unknown): unknown {
	if (typeof value === "string") return value.length > ARG_MAX_CHARS ? `${value.slice(0, ARG_MAX_CHARS - 1)}…` : value;
	if (Array.isArray(value)) return value.map(cap);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cap(v)]));
	return value;
}

function blocksOf(content: unknown): Array<Record<string, unknown>> {
	return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
}

function toolCallsOf(content: unknown): TranscriptToolCall[] {
	const calls: TranscriptToolCall[] = [];
	for (const b of blocksOf(content)) {
		if (b?.type !== "toolCall" || typeof b.name !== "string") continue;
		const args = b.arguments && typeof b.arguments === "object" ? (cap(b.arguments) as Record<string, unknown>) : {};
		calls.push({ id: typeof b.id === "string" ? b.id : "", name: b.name, args });
	}
	return calls;
}

function thinkingOf(content: unknown): string {
	const parts: string[] = [];
	for (const b of blocksOf(content))
		if (b?.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
	return parts.join("\n\n").trim();
}

function blocksText(content: unknown, toolCalls = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as Array<Record<string, unknown>>) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (toolCalls && block?.type === "toolCall" && typeof block.name === "string")
			parts.push(`[tool: ${block.name}]`);
	}
	return parts.join("\n").trim();
}

function toItem(entry: Entry): TranscriptItem | undefined {
	if (!entry.id) return undefined;
	const base = { entryId: entry.id, timestamp: entry.timestamp ?? "" };
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		const item: TranscriptItem = { ...base, role: "summary", text: entry.summary ?? "" };
		if (typeof entry.tokensBefore === "number") item.tokensBefore = entry.tokensBefore;
		return item;
	}
	if (entry.type !== "message" || !entry.message) return undefined;
	const m = entry.message;
	switch (m.role) {
		case "user":
			return { ...base, role: "user", text: blocksText(m.content) };
		case "assistant": {
			const item: TranscriptItem = { ...base, role: "assistant", text: blocksText(m.content, true) };
			const thinking = thinkingOf(m.content);
			if (thinking) item.thinking = thinking;
			const toolCalls = toolCallsOf(m.content);
			if (toolCalls.length > 0) item.toolCalls = toolCalls;
			if (m.model) item.model = m.model;
			if (typeof m.durationMs === "number") item.durationMs = m.durationMs;
			if (m.usage) {
				item.usage = {
					input: m.usage.input ?? 0,
					output: m.usage.output ?? 0,
					cacheRead: m.usage.cacheRead ?? 0,
					cacheWrite: m.usage.cacheWrite ?? 0,
					costUsd: m.usage.cost?.total ?? 0,
				};
			}
			if (m.stopReason) item.stopReason = m.stopReason;
			if (m.errorMessage) item.errorMessage = m.errorMessage;
			return item;
		}
		case "toolResult": {
			const item: TranscriptItem = { ...base, role: "tool", text: blocksText(m.content) };
			if (m.toolName) item.toolName = m.toolName;
			if (m.isError) item.isError = true;
			if (m.toolCallId) item.toolCallId = m.toolCallId;
			if (typeof m.durationMs === "number") item.durationMs = m.durationMs;
			const patch = m.details?.patch ?? m.details?.diff;
			if (typeof patch === "string" && patch)
				item.diff = patch.length > TOOL_TEXT_MAX_CHARS ? patch.slice(0, TOOL_TEXT_MAX_CHARS) : patch;
			return item;
		}
		case "custom":
			return {
				...base,
				role: "custom",
				text: blocksText(m.content),
				...(m.customType ? { customType: m.customType } : {}),
			};
		default:
			return undefined; // system prompts, bash executions, etc.
	}
}

export interface ReadTranscriptOptions {
	/** Only entries after this entry id (in append order). Unknown id: from the start. */
	sinceEntryId?: string;
	/** Only entries before this entry id (older history, paging back). Unknown id: up to the end. */
	beforeEntryId?: string;
	/** Keep the last N items. Default 50. */
	limit?: number;
	/** Truncate each item's text. Default 4000. */
	maxItemChars?: number;
}

export function readTranscript(
	sessionFile: string,
	options: ReadTranscriptOptions = {},
): { items: TranscriptItem[]; lastEntryId?: string; truncated?: boolean } {
	let text: string;
	try {
		text = readFileSync(sessionFile, "utf8");
	} catch {
		return { items: [] };
	}
	const entries: Entry[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			entries.push(JSON.parse(line) as Entry);
		} catch {
			// torn line
		}
	}
	let start = 0;
	if (options.sinceEntryId) {
		const index = entries.findIndex((e) => e.id === options.sinceEntryId);
		if (index >= 0) start = index + 1;
	}
	let end = entries.length;
	if (options.beforeEntryId) {
		const index = entries.findIndex((e) => e.id === options.beforeEntryId);
		if (index >= 0) end = index;
	}
	const lastEntryId = [...entries].reverse().find((e) => e.id)?.id;
	const max = options.maxItemChars ?? 4000;
	const items = entries
		.slice(start, end)
		.map(toItem)
		.filter(
			(item): item is TranscriptItem =>
				item !== undefined &&
				(item.text.length > 0 || !!item.toolCalls || !!item.thinking || !!item.errorMessage || item.role === "tool"),
		)
		.map((item) => {
			const limit = item.role === "tool" ? Math.max(max, TOOL_TEXT_MAX_CHARS) : max;
			return item.text.length > limit ? { ...item, text: `${item.text.slice(0, limit - 1)}…` } : item;
		});
	const limited = items.slice(-(options.limit ?? 50));
	const result: { items: TranscriptItem[]; lastEntryId?: string; truncated?: boolean } = { items: limited };
	if (lastEntryId) result.lastEntryId = lastEntryId;
	if (limited.length < items.length) result.truncated = true;
	return result;
}

/**
 * The text of the last assistant message that has text, in full (`Thread.lastReply` is cut at
 * `LAST_REPLY_MAX_CHARS`). Undefined when the session has none or cannot be read.
 */
export function lastAssistantText(sessionFile: string): string | undefined {
	let text: string;
	try {
		text = readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (!line?.includes('"assistant"')) continue;
		try {
			const entry = JSON.parse(line) as Entry;
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const reply = blocksText(entry.message.content);
			if (reply) return reply;
		} catch {
			// torn line
		}
	}
	return undefined;
}
