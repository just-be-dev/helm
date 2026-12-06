/**
 * The tool-output cap: in the context the model sees (Pi's `context` event, before each LLM call),
 * a tool result's text is cut to about `TOOL_OUTPUT_TOKEN_LIMIT` tokens (characters / 4), keeping
 * its head and tail. The session file is never rewritten: the full output stays there and in
 * helmd's history, and the cut marker says how to get it back (`history_read` with the result's
 * ref, or rerunning the command / reading the file with an offset).
 *
 * Pi's own tools already stop at 50 KB or 2000 lines (and context-mode trims large outputs much
 * earlier), so this mostly catches extension and MCP tools; it is deterministic, so a capped result
 * reads the same on every call and the prompt cache holds.
 *
 * No Pi imports: the extension wires it in `index.ts`; tests call `capToolOutputs` directly.
 */

/** Tokens of one tool result's text the model sees at most (like Tardigrade's `toolOutputTokenLimit`). */
export const TOOL_OUTPUT_TOKEN_LIMIT = 10_000;
export const TOOL_OUTPUT_MAX_CHARS = TOOL_OUTPUT_TOKEN_LIMIT * 4;
/** `history_read` returns at most this many characters of one entry. */
const HISTORY_READ_MAX_CHARS = 50_000;

type Block = { type?: string; text?: string };
interface ToolResultLike {
	role: "toolResult";
	toolCallId?: string;
	content: Block[] | string;
}

function isToolResult(message: unknown): message is ToolResultLike {
	const m = message as { role?: unknown; content?: unknown } | undefined;
	return m?.role === "toolResult" && (Array.isArray(m.content) || typeof m.content === "string");
}

/** Characters of a tool result's text (all text blocks). */
export function toolResultTextChars(message: unknown): number | undefined {
	if (!isToolResult(message)) return undefined;
	if (typeof message.content === "string") return message.content.length;
	let n = 0;
	for (const b of message.content) if (b?.type === "text" && typeof b.text === "string") n += b.text.length;
	return n;
}

/** The marker put where the middle of an output was cut. */
export function cutMarker(cut: number, total: number, ref: string | undefined): string {
	const where = ref
		? `Full output: history_read with ref "${ref}" and maxChars ${HISTORY_READ_MAX_CHARS}${total > HISTORY_READ_MAX_CHARS ? ` (shows at most ${HISTORY_READ_MAX_CHARS} characters)` : ""}, or rerun the command / read the file with offset and limit.`
		: "Full output: rerun the command or read the file with offset and limit.";
	return `[… ${cut} of ${total} characters cut: tool output is capped at ~${TOOL_OUTPUT_TOKEN_LIMIT} tokens in context. ${where}]`;
}

/** `text` cut to `maxChars` (marker included): three quarters head, one quarter tail, at line breaks when close. */
export function capText(text: string, maxChars: number, ref: string | undefined): string {
	if (text.length <= maxChars) return text;
	const marker = cutMarker(0, text.length, ref);
	const budget = Math.max(200, maxChars - marker.length - 20);
	let headEnd = Math.floor((budget * 3) / 4);
	let tailStart = text.length - (budget - headEnd);
	const nl = text.lastIndexOf("\n", headEnd);
	if (nl > headEnd - 500 && nl > 0) headEnd = nl;
	const nl2 = text.indexOf("\n", tailStart);
	if (nl2 >= 0 && nl2 < tailStart + 500) tailStart = nl2 + 1;
	const cut = tailStart - headEnd;
	return `${text.slice(0, headEnd)}\n\n${cutMarker(cut, text.length, ref)}\n\n${text.slice(tailStart)}`;
}

/**
 * The messages with every tool result over `maxChars` capped (new objects; the input is not
 * changed). `refOf(toolCallId)` gives the result's history ref, when it has one.
 */
export function capToolOutputs<M>(
	messages: readonly M[],
	refOf: (toolCallId: string | undefined) => string | undefined,
	maxChars = TOOL_OUTPUT_MAX_CHARS,
): { messages: M[]; capped: number } {
	let capped = 0;
	const out = messages.map((message) => {
		const chars = toolResultTextChars(message);
		if (chars === undefined || chars <= maxChars) return message;
		// SAFETY: toolResultTextChars returned a number, so `message` is a tool result.
		const m = message as unknown as ToolResultLike;
		const ref = refOf(m.toolCallId);
		capped++;
		if (typeof m.content === "string") return { ...m, content: capText(m.content, maxChars, ref) } as M;
		const text = m.content
			.filter((b) => b?.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("\n");
		const content: Block[] = [];
		let placed = false;
		for (const b of m.content) {
			if (b?.type !== "text") content.push(b);
			else if (!placed) {
				content.push({ ...b, text: capText(text, maxChars, ref) });
				placed = true;
			}
		}
		return { ...m, content } as M;
	});
	return { messages: out, capped };
}
