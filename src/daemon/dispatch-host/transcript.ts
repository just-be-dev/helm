/**
 * Read the Orchestrator transcript straight from its Pi session file (docs/session-format.md in the Pi
 * install): user and assistant messages, tool results, and the Helm items the Orchestrator extension
 * puts into the thread, both as custom messages (`custom_message`) and as custom entries
 * (`custom`). Pi appends whole lines; a torn last line is skipped. Entry ids are the cursor.
 */

import { readFileSync } from "node:fs";
import type { ImageRef } from "../../protocol/attachments.ts";
import {
	DISPATCH_HELD_TYPE,
	DISPATCH_ITEM_TYPES,
	type DispatchItem,
	type DispatchReadResult,
} from "../../protocol/dispatch.ts";
import { sameString, upgradeV1 } from "../../protocol/legacy.ts";
import { isNetworkError } from "../../protocol/network.ts";
import { storePiImage } from "../../store/attachments.ts";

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

const HELM_TYPES: ReadonlySet<string> = new Set(DISPATCH_ITEM_TYPES);

/** Longest thinking text sent per assistant message; Orchestrator's is usually under 1000 characters. */
const MAX_THINKING = 8000;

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
): DispatchItem | undefined {
	if (!customType) return undefined;
	// A message the user sent while Orchestrator was offline: theirs, shown as they wrote it.
	if (customType === DISPATCH_HELD_TYPE) return text ? { ...base, role: "user", text } : undefined;
	if (HELM_TYPES.has(customType)) {
		// A hidden Helm message is the model's copy of an item Orchestrator already appended as an
		// entry while its model was running (see `ThreadEmitter`): showing it would repeat the item.
		if (!display) return undefined;
		const item: DispatchItem = { ...base, role: "helm", text, customType };
		// Details written before the agents rename carry the old keys (`captainId`…).
		if (details !== undefined) item.details = upgradeV1(details, sameString);
		return item;
	}
	// Other extensions' visible messages; hidden ones (the route hint) are the model's business.
	if (!display || text.length === 0) return undefined;
	return { ...base, role: "custom", text, customType };
}

/** The images of a user message, stored (once) so clients can show them by reference. */
function contentImages(content: unknown, attachmentsDir: string | undefined): ImageRef[] {
	if (!attachmentsDir) return [];
	return blocks(content).flatMap((b) => {
		if (b.type !== "image") return [];
		const ref = storePiImage(attachmentsDir, b);
		return ref ? [ref] : [];
	});
}

export function toDispatchItem(entry: Entry, attachmentsDir?: string): DispatchItem | undefined {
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
			const hasImages = blocks(m.content).some((b) => b.type === "image");
			if (!text && !hasImages) return undefined;
			const images = hasImages ? contentImages(m.content, attachmentsDir) : [];
			return images.length > 0 ? { ...base, role: "user", text, images } : { ...base, role: "user", text };
		}
		case "assistant": {
			const text = contentText(m.content);
			const toolCalls = blocks(m.content)
				.filter((b) => b.type === "toolCall" && typeof b.name === "string")
				.map((b) => b.name as string);
			const failed = m.stopReason === "error" || m.stopReason === "aborted";
			if (!text && toolCalls.length === 0 && !failed) return undefined;
			const item: DispatchItem = { ...base, role: "assistant", text };
			if (toolCalls.length > 0) item.toolCalls = toolCalls;
			const thinking = blocks(m.content)
				.filter((b) => b.type === "thinking" && typeof b.thinking === "string")
				.map((b) => (b.thinking as string).trim())
				.filter(Boolean)
				.join("\n\n");
			if (thinking)
				item.thinking = thinking.length > MAX_THINKING ? `${thinking.slice(0, MAX_THINKING - 1)}…` : thinking;
			if (failed && m.stopReason) item.stopReason = m.stopReason;
			if (failed && m.errorMessage) item.errorMessage = m.errorMessage;
			if (m.stopReason === "error" && isNetworkError(m.errorMessage)) item.network = true;
			return item;
		}
		case "toolResult": {
			const item: DispatchItem = { ...base, role: "tool", text: contentText(m.content) };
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

export interface ReadDispatchOptions {
	sinceEntryId?: string;
	/** Keep the last N items. Default 200. */
	limit?: number;
	/** Truncate the text of tool results. Default 4000. */
	maxToolChars?: number;
	/** Store the images of user messages here and return them as references (`DispatchItem.images`). */
	attachmentsDir?: string;
}

/** An assistant message that only failed on the network (no words, no tool calls). */
export function isNetworkFailure(item: DispatchItem | undefined): boolean {
	return item?.role === "assistant" && item.network === true && !item.text && !item.toolCalls;
}

export function readDispatchTranscript(
	sessionFile: string | undefined,
	options: ReadDispatchOptions = {},
): DispatchReadResult {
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
	const items: DispatchItem[] = [];
	const sources = new Map<DispatchItem, Entry>();
	for (const entry of entries.slice(start)) {
		const item = toDispatchItem(entry);
		if (!item) continue;
		if (item.role === "tool" && item.text.length > maxTool) item.text = `${item.text.slice(0, maxTool - 1)}…`;
		// Pi's retries of one turn on a network error: one note, the last.
		if (isNetworkFailure(item) && isNetworkFailure(items.at(-1))) items.pop();
		items.push(item);
		sources.set(item, entry);
	}
	const limit = options.limit ?? 200;
	const kept = items.slice(-limit);
	// Images only for the items returned: storing means decoding and hashing them.
	if (options.attachmentsDir) {
		for (const item of kept) {
			if (item.role !== "user") continue;
			const source = sources.get(item);
			const images = contentImages(source?.message?.content ?? source?.content, options.attachmentsDir);
			if (images.length > 0) item.images = images;
		}
	}
	const result: DispatchReadResult = { sessionFile, items: kept };
	const lastEntryId = [...entries].reverse().find((e) => e.id)?.id;
	if (lastEntryId) result.lastEntryId = lastEntryId;
	if (kept.length < items.length) result.truncated = true;
	if (reset) result.reset = true;
	return result;
}
