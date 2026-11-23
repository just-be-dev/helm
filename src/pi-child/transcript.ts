/**
 * Read a thread transcript straight from its Pi session file (JSONL, docs/session-format.md).
 * Works whether or not a child is running: Pi appends whole lines, and a torn last line is
 * skipped. Entry ids are Pi's stable cursors.
 */

import { readFileSync } from "node:fs";
import type { TranscriptItem } from "../protocol/model.ts";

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
	};
	summary?: string;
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
		return { ...base, role: "summary", text: entry.summary ?? "" };
	}
	if (entry.type !== "message" || !entry.message) return undefined;
	const m = entry.message;
	switch (m.role) {
		case "user":
			return { ...base, role: "user", text: blocksText(m.content) };
		case "assistant":
			return { ...base, role: "assistant", text: blocksText(m.content, true) };
		case "toolResult": {
			const item: TranscriptItem = { ...base, role: "tool", text: blocksText(m.content) };
			if (m.toolName) item.toolName = m.toolName;
			if (m.isError) item.isError = true;
			return item;
		}
		case "custom":
			return { ...base, role: "custom", text: blocksText(m.content) };
		default:
			return undefined; // system prompts, bash executions, etc.
	}
}

export interface ReadTranscriptOptions {
	/** Only entries after this entry id (in append order). Unknown id: from the start. */
	sinceEntryId?: string;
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
	const lastEntryId = [...entries].reverse().find((e) => e.id)?.id;
	const max = options.maxItemChars ?? 4000;
	const items = entries
		.slice(start)
		.map(toItem)
		.filter((item): item is TranscriptItem => item !== undefined && item.text.length > 0)
		.map((item) => (item.text.length > max ? { ...item, text: `${item.text.slice(0, max - 1)}…` } : item));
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
