/**
 * Replies to one exchange of the Orchestrator feed (the app's Reply on a card, `dispatch.send`'s
 * `replyTo`).
 *
 * helmd's Orchestrator host knows the transcript, so it resolves the target there (the user's
 * question and the agent's answer) and hands the result to the Orchestrator router as a marker line in
 * front of the user's text: `[helm:reply-to] {json}`. The router splits it off
 * (`splitReplyMarker`), sends the message straight to `agentId` with no classifier call, puts
 * `context` before the user's words in what the agent receives, and shows the routed item as a
 * reply to that card. Pure functions, no I/O.
 */

/** What the router needs about the replied-to exchange. */
export interface ReplyMarker {
	/** The card's agent: the message goes there. */
	agentId: string;
	/** The user message of the card (`helm-routed` `messageId`). */
	messageId?: string;
	/** The Orchestrator entry id of the agent's reply (`helm-reply`). */
	replyId?: string;
	/** A short quote of the replied-to message, for the feed's "↩ reply to …" line. */
	quote: string;
	/** The reference block the agent reads before the user's text. */
	context: string;
}

const PREFIX = "[helm:reply-to] ";

/** Answer chars quoted to the agent, and chars of the user's question. */
export const REPLY_ANSWER_CHARS = 300;
export const REPLY_QUESTION_CHARS = 160;
/** The feed's quote. */
export const REPLY_QUOTE_CHARS = 80;

/** The marker line, then the user's text. */
export function joinReplyMarker(marker: ReplyMarker, text: string): string {
	return `${PREFIX}${JSON.stringify(marker)}\n${text}`;
}

/** The marker and the user's text, when the text starts with a marker line. */
export function splitReplyMarker(text: string): { marker: ReplyMarker; body: string } | undefined {
	if (!text.startsWith(PREFIX)) return undefined;
	const end = text.indexOf("\n");
	const json = end < 0 ? text.slice(PREFIX.length) : text.slice(PREFIX.length, end);
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const v = value as Record<string, unknown>;
	if (typeof v.agentId !== "string" || !v.agentId || typeof v.context !== "string") return undefined;
	const marker: ReplyMarker = {
		agentId: v.agentId,
		quote: typeof v.quote === "string" ? v.quote : "",
		context: v.context,
	};
	if (typeof v.messageId === "string") marker.messageId = v.messageId;
	if (typeof v.replyId === "string") marker.replyId = v.replyId;
	return { marker, body: end < 0 ? "" : text.slice(end + 1) };
}

/** One line, whitespace collapsed, cut to `max` characters with an ellipsis. */
export function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** What the host found about the replied-to exchange. */
export interface ReplyExchange {
	/** The user's message of the card. */
	question?: string;
	/** The agent's answer. */
	answer?: string;
	/** When the answer (else the question) came, ISO. */
	at?: string;
	/** The agent's thread that answered, for `history_search`. */
	threadId?: string;
	messageId?: string;
}

/** `16:53` in local time, or "" for a bad timestamp. */
function clock(iso: string | undefined): string {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * The block the agent reads before the user's text, e.g.
 * `[Replying to your answer at 16:53 to "we need a better name…": "Here are a few name ideas: …" (thread helm, message m-1)]`.
 */
export function replyContext(x: ReplyExchange): string {
	const at = clock(x.at);
	const when = at ? ` at ${at}` : "";
	const question = x.question ? `"${clip(x.question, REPLY_QUESTION_CHARS)}"` : undefined;
	const refs = [x.threadId ? `thread ${x.threadId}` : "", x.messageId ? `message ${x.messageId}` : ""].filter(Boolean);
	const ref = refs.length ? ` (${refs.join(", ")})` : "";
	if (x.answer) {
		const to = question ? ` to ${question}` : "";
		return `[Replying to your answer${when}${to}: "${clip(x.answer, REPLY_ANSWER_CHARS)}"${ref}]`;
	}
	if (question) return `[Replying to the user's earlier message${when}: ${question}${ref}]`;
	return `[Replying to an earlier exchange with you${ref}]`;
}

/** The feed's quote: the answer's start, else the question's. */
export function replyQuote(x: ReplyExchange): string {
	return clip(x.answer ?? x.question ?? "", REPLY_QUOTE_CHARS);
}
