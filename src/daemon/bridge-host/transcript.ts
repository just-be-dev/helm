/**
 * Read the bridge transcript straight from its Pi session file (docs/session-format.md in the Pi
 * install): user and assistant messages, tool results, and the Helm items the bridge extension
 * puts into the thread, both as custom messages (`custom_message`) and as custom entries
 * (`custom`). Pi appends whole lines; a torn last line is skipped. Entry ids are the cursor.
 */

import { readFileSync } from "node:fs";
import { BRIDGE_ITEM_TYPES, type BridgeItem, type BridgeReadResult } from "../../protocol/bridge.ts";

interface Entry {
	type?: string;
	id?: string;
	timestamp?: string;
	customType?: string;
	content?: unknown;
	display?: boolean;
	details?: unknown;
	data?: unknown;
	summary?: string;
	message?: {
		role?: string;
		content?: unknown;
		toolName?: string;
		isError?: boolean;
		customType?: string;
		display?: boolean;
		details?: unknown;
		stopReason?: string;
		errorMessage?: string;
	};
}

const HELM_TYPES: ReadonlySet<string> = new Set(BRIDGE_ITEM_TYPES);

function blocks(content: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(content)) return [];
	return content.filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null);
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	return blocks(content)
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string)
		.join("\n")
		.trim();
}

/** The plain-text fallback of a Helm item stored as a custom entry (entries carry only `data`). */
function detailsText(details: unknown): string {
	if (typeof details !== "object" || details === null) return "";
	const text = (details as { text?: unknown }).text;
	return typeof text === "string" ? text : "";
}

function customItem(
	base: { entryId: string; timestamp: string },
	customType: string | undefined,
	text: string,
	details: unknown,
	display: boolean,
): BridgeItem | undefined {
	if (!customType) return undefined;
	if (HELM_TYPES.has(customType)) {
		const item: BridgeItem = { ...base, role: "helm", text, customType };
		if (details !== undefined) item.details = details;
		return item;
	}
	// Other extensions' visible messages; hidden ones (the route hint) are the model's business.
	if (!display || text.length === 0) return undefined;
	return { ...base, role: "custom", text, customType };
}

export function toBridgeItem(entry: Entry): BridgeItem | undefined {
	if (!entry.id) return undefined;
	const base = { entryId: entry.id, timestamp: entry.timestamp ?? "" };
	switch (entry.type) {
		case "compaction":
		case "branch_summary":
			return entry.summary ? { ...base, role: "summary", text: entry.summary } : undefined;
		case "custom_message":
			return customItem(base, entry.customType, contentText(entry.content), entry.details, entry.display !== false);
		case "custom":
			// Entries never reach the model; only Helm's are items (the cursor entry is bookkeeping).
			if (!entry.customType || !HELM_TYPES.has(entry.customType)) return undefined;
			return customItem(base, entry.customType, detailsText(entry.data), entry.data, true);
		case "message":
			break;
		default:
			return undefined;
	}
	const m = entry.message;
	if (!m) return undefined;
	switch (m.role) {
		case "user": {
			const text = contentText(m.content);
			return text ? { ...base, role: "user", text } : undefined;
		}
		case "assistant": {
			const text = contentText(m.content);
			const toolCalls = blocks(m.content)
				.filter((b) => b.type === "toolCall" && typeof b.name === "string")
				.map((b) => b.name as string);
			const failed = m.stopReason === "error" || m.stopReason === "aborted";
			if (!text && toolCalls.length === 0 && !failed) return undefined;
			const item: BridgeItem = { ...base, role: "assistant", text };
			if (toolCalls.length > 0) item.toolCalls = toolCalls;
			if (failed && m.stopReason) item.stopReason = m.stopReason;
			if (failed && m.errorMessage) item.errorMessage = m.errorMessage;
			return item;
		}
		case "toolResult": {
			const item: BridgeItem = { ...base, role: "tool", text: contentText(m.content) };
			if (m.toolName) item.toolName = m.toolName;
			if (m.isError) item.isError = true;
			return item;
		}
		case "custom":
			return customItem(base, m.customType, contentText(m.content), m.details, m.display !== false);
		default:
			return undefined;
	}
}

export interface ReadBridgeOptions {
	sinceEntryId?: string;
	/** Keep the last N items. Default 200. */
	limit?: number;
	/** Truncate the text of tool results. Default 4000. */
	maxToolChars?: number;
}

export function readBridgeTranscript(
	sessionFile: string | undefined,
	options: ReadBridgeOptions = {},
): BridgeReadResult {
	if (!sessionFile) return { items: [] };
	let raw: string;
	try {
		raw = readFileSync(sessionFile, "utf8");
	} catch {
		return { sessionFile, items: [], ...(options.sinceEntryId ? { reset: true } : {}) };
	}
	const entries: Entry[] = [];
	for (const line of raw.split("\n")) {
		if (!line) continue;
		try {
			entries.push(JSON.parse(line) as Entry);
		} catch {
			// torn last line
		}
	}
	let start = 0;
	let reset = false;
	if (options.sinceEntryId) {
		const index = entries.findIndex((e) => e.id === options.sinceEntryId);
		if (index >= 0) start = index + 1;
		else reset = true;
	}
	const maxTool = options.maxToolChars ?? 4000;
	const items: BridgeItem[] = [];
	for (const entry of entries.slice(start)) {
		const item = toBridgeItem(entry);
		if (!item) continue;
		if (item.role === "tool" && item.text.length > maxTool) item.text = `${item.text.slice(0, maxTool - 1)}…`;
		items.push(item);
	}
	const limit = options.limit ?? 200;
	const kept = items.slice(-limit);
	const result: BridgeReadResult = { sessionFile, items: kept };
	const lastEntryId = [...entries].reverse().find((e) => e.id)?.id;
	if (lastEntryId) result.lastEntryId = lastEntryId;
	if (kept.length < items.length) result.truncated = true;
	if (reset) result.reset = true;
	return result;
}
