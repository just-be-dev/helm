/**
 * The user's latest request, quoted word for word in an agent's compaction summary. A paraphrase
 * drops rules and weakens the condition for when the work is done, so agents stopped early (the
 * pi-posthorse comparison of 144 sessions); the code inserts the quote, the summary model never
 * writes it.
 *
 * What is quoted: the user's messages (not `[helm]` notes, except the user's answers to needs-you
 * items) the agent has not answered yet, newest last; when all are answered, the latest one, marked
 * answered, so the agent keeps the user's wording for the current direction. A message is answered
 * by a turn that ends with text and starts or messages no threads (`thread_start`, `thread_send`),
 * or by `answer_user`: the rule helmd's open questions follow (src/daemon/supervisor/questions.ts).
 * Messages that stay verbatim after the cut are not quoted again. The block of the previous
 * compaction is carried forward when the user wrote nothing since.
 */

import type { ProjectedLike } from "./plan.ts";

export const REQUEST_BLOCK_START = "<helm-request>";
export const REQUEST_BLOCK_END = "</helm-request>";

/** Longest quote of one message, in characters. */
export const REQUEST_QUOTE_MAX_CHARS = 4000;
/** At most this many open requests are quoted (the newest). */
export const MAX_OPEN_REQUESTS = 3;

const NEEDS_YOU_ANSWER = "[helm] The user answered your needs-you item";
/** Tools whose call defers the answer: the reply waits on threads. */
const DEFERRING_TOOLS = new Set(["thread_start", "thread_send"]);

export interface QuotedRequest {
	/** History ref (`helm-agent:3f9a1c0e`), when the session has a history thread. */
	ref?: string;
	/** The message, already cut to the quote cap. */
	text: string;
	open: boolean;
}

interface Block {
	type?: string;
	text?: string;
	name?: string;
}

function blocks(message: { content?: unknown }): Block[] {
	const c = message.content;
	if (typeof c === "string") return [{ type: "text", text: c }];
	return Array.isArray(c) ? (c as Block[]) : [];
}

function textOf(message: { content?: unknown }): string {
	return blocks(message)
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

/** Whether a user-role message is the user's own words (or their answer to a needs-you item). */
export function isUserRequest(text: string): boolean {
	if (!text) return false;
	return !text.startsWith("[helm]") || text.startsWith(NEEDS_YOU_ANSWER);
}

/** The message cut to `max` characters (at a line when one is near), with a marker naming the ref. */
export function capQuote(text: string, ref: string | undefined, max = REQUEST_QUOTE_MAX_CHARS): string {
	if (text.length <= max) return text;
	let cut = text.slice(0, max);
	const nl = cut.lastIndexOf("\n");
	if (nl > max * 0.8) cut = cut.slice(0, nl);
	const where = ref ? `history_read ${ref}` : "history_search";
	return `${cut.trimEnd()}\n…(cut, see ${where})`;
}

/**
 * The requests to quote, from the model-visible history and the block of the previous compaction
 * (`previous`, carried forward). `cutEntryId`: the first kept entry; requests from there on stay
 * verbatim and are not quoted.
 */
export function quotedRequests(
	projected: readonly ProjectedLike[],
	options: { cutEntryId?: string; historyThreadId?: string; previous?: string },
): QuotedRequest[] {
	interface Seen extends QuotedRequest {
		kept: boolean;
	}
	const carried: Seen[] = (options.previous ? parseRequestBlock(options.previous) : []).map((r) => ({
		...r,
		kept: false,
	}));
	let pending = carried.filter((r) => r.open);
	let latest = carried.at(-1);
	let deferred = false;
	let kept = false;
	const answer = () => {
		for (const r of pending) r.open = false;
		pending = [];
	};
	for (const entry of projected) {
		if (entry.sourceEntry.type === "compaction") continue;
		if (entry.sourceEntry.id === options.cutEntryId) kept = true;
		for (const raw of entry.messages) {
			const message = raw as { role?: string; content?: unknown; stopReason?: string };
			if (message.role === "user") {
				const text = textOf(message);
				if (!isUserRequest(text)) continue;
				const ref = options.historyThreadId ? `${options.historyThreadId}:${entry.sourceEntry.id}` : undefined;
				const r: Seen = { text: capQuote(text, ref), open: true, kept };
				if (ref) r.ref = ref;
				pending.push(r);
				latest = r;
			} else if (message.role === "assistant") {
				const calls = blocks(message).filter((b) => b.type === "toolCall");
				if (calls.some((b) => b.name === "answer_user")) answer();
				if (calls.some((b) => DEFERRING_TOOLS.has(b.name ?? ""))) deferred = true;
				const final = calls.length === 0 && message.stopReason !== "error" && message.stopReason !== "aborted";
				if (final && textOf(message)) {
					if (!deferred) answer();
					deferred = false;
				}
			}
		}
	}
	const open = pending.slice(-MAX_OPEN_REQUESTS);
	const chosen = open.length > 0 ? open : latest ? [latest] : [];
	// The newest request stays verbatim after the cut: everything it would repeat is in context.
	return chosen.filter((r) => !r.kept).map(({ kept: _, ...r }) => r);
}

/** The block quoting the requests, or undefined when there is nothing to quote. */
export function formatRequestBlock(requests: readonly QuotedRequest[]): string | undefined {
	if (requests.length === 0) return undefined;
	const open = requests.some((r) => r.open);
	const heading = open
		? `## Open user request${requests.length > 1 ? "s" : ""} (verbatim)`
		: "## Latest user request (verbatim, answered)";
	const intro = open
		? "Not answered yet. The user's exact words: the work is done only when what they ask is met."
		: "Already answered; the user's exact words for the current direction.";
	const parts = [heading, intro];
	for (const r of requests) {
		const quote = r.text
			.split("\n")
			.map((line) => (line ? `> ${line}` : ">"))
			.join("\n");
		parts.push(`${r.ref ? `\`${r.ref}\`` : "request"} (${r.open ? "open" : "answered"}):\n${quote}`);
	}
	return `${REQUEST_BLOCK_START}\n${parts.join("\n\n")}\n${REQUEST_BLOCK_END}`;
}

const ENTRY_LINE = /^(?:`([^`]+)`|request) \((open|answered)\):$/;

/** The requests quoted in a summary's block (the inverse of `formatRequestBlock`). */
export function parseRequestBlock(summary: string): QuotedRequest[] {
	const at = summary.indexOf(REQUEST_BLOCK_START);
	if (at < 0) return [];
	const close = summary.indexOf(REQUEST_BLOCK_END, at);
	const body = summary.slice(at + REQUEST_BLOCK_START.length, close < 0 ? undefined : close);
	const out: Array<QuotedRequest & { lines: string[] }> = [];
	for (const line of body.split("\n")) {
		const m = ENTRY_LINE.exec(line);
		if (m) {
			const r: QuotedRequest & { lines: string[] } = { text: "", open: m[2] === "open", lines: [] };
			if (m[1]) r.ref = m[1];
			out.push(r);
		} else if (out.length > 0 && (line === ">" || line.startsWith("> "))) {
			out.at(-1)!.lines.push(line.slice(2));
		}
	}
	return out.map(({ lines, ...r }) => ({ ...r, text: lines.join("\n") }));
}
