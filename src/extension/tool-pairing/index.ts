/**
 * Keeps every tool call paired with its result in what Pi sends to the model.
 *
 * A run that is cut short can leave a tool call without a result in the session: an abort (helm's
 * interrupt, stop, timeout, a draining restart's pause, or helmd shutting down) that lands while
 * the model is still streaming an assistant message with a tool call records that message with
 * `stopReason: "aborted"` and the tool call in it, and Pi runs no tool for it; a Pi process killed
 * while a tool runs leaves an assistant message with tool calls and no results. Pi's built-in
 * providers repair this when they convert the messages (pi-ai's `transformMessages` skips aborted
 * and errored assistant messages and adds a placeholder result for any other unanswered call),
 * but a provider registered by an extension may not (pi-sub-anthropic sends the history as it is),
 * and Anthropic then rejects every later request with "tool_use ids were found without
 * tool_result blocks". The thread can never run again.
 *
 * So the agent and thread modules repair the messages before every model call, the same way pi-ai
 * does: the session file stays as it is (an append-only record), and a thread already in this
 * state recovers on its next message. When nothing needs repair the hook returns nothing, so the
 * request (and its cache prefix) is unchanged.
 *
 * The hook is `context_with_system` (the full transcript, sent as returned), not `context`: when a
 * `context` handler returns a changed list, Pi replays the *current* prompt sections and tools into
 * one new leading system message, which folds every later section update (`mcp_servers`,
 * `context_mode`, ...) into the head of the request and rewrites the whole prompt cache, on every
 * call of that process. Here system messages stay where they are and only the broken turn changes.
 */

import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

type AgentMessage = ContextEvent["messages"][number];

/** Text of the result helm adds for a tool call that never got one. */
export const MISSING_RESULT_TEXT =
	"No result: this tool call was cut short (the run was aborted or the Pi process stopped, for example by a helmd restart) and did not run to completion.";

interface ToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
}

function isRole(message: AgentMessage, role: string): boolean {
	return (message as { role?: unknown }).role === role;
}

function toolCallsOf(message: AgentMessage): ToolCallBlock[] {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return [];
	return content.filter(
		(block): block is ToolCallBlock =>
			typeof block === "object" && block !== null && block.type === "toolCall" && typeof block.id === "string",
	);
}

/** An assistant message whose stream was aborted or failed: Pi ran none of its tool calls. */
function isCutShort(message: AgentMessage): boolean {
	const stop = (message as { stopReason?: unknown }).stopReason;
	return stop === "aborted" || stop === "error";
}

function missingResult(call: ToolCallBlock): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: MISSING_RESULT_TEXT }],
		isError: true,
		timestamp: Date.now(),
	};
}

/**
 * Pair tool calls with results. Returns `undefined` when the messages need no change, else the
 * repaired list:
 * - an aborted or errored assistant message that holds a tool call without a result is left out
 *   (its turn never ran its tools; pi-ai's providers drop such messages too);
 * - any other tool call without a result before the next message gets an error result;
 * - a tool result whose call is not in the assistant message before it is left out.
 */
export function pairToolCalls(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
	const out: AgentMessage[] = [];
	let changed = false;
	let pending: ToolCallBlock[] = [];
	let answered = new Set<string>();

	const close = () => {
		for (const call of pending) {
			if (answered.has(call.id)) continue;
			out.push(missingResult(call));
			changed = true;
		}
		pending = [];
		answered = new Set();
	};

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i] as AgentMessage;
		// System messages (the prompt, section and tool updates) pass through and end no turn.
		if (isRole(message, "system")) {
			out.push(message);
			continue;
		}
		if (isRole(message, "toolResult")) {
			const id = (message as { toolCallId?: unknown }).toolCallId;
			if (typeof id === "string" && pending.some((call) => call.id === id) && !answered.has(id)) {
				answered.add(id);
				out.push(message);
			} else changed = true; // orphan or duplicate result
			continue;
		}
		close();
		if (isRole(message, "assistant")) {
			const calls = toolCallsOf(message);
			if (calls.length > 0 && isCutShort(message) && !hasAllResults(messages, i, calls)) {
				changed = true;
				// Its results, if any came, would follow it: skip them with it.
				while (i + 1 < messages.length && isRole(messages[i + 1] as AgentMessage, "toolResult")) i++;
				continue;
			}
			pending = calls;
		}
		out.push(message);
	}
	close();
	return changed ? out : undefined;
}

/** Whether every call of the assistant message at `index` has a result right after it. */
function hasAllResults(messages: readonly AgentMessage[], index: number, calls: readonly ToolCallBlock[]): boolean {
	const ids = new Set<string>();
	for (let j = index + 1; j < messages.length; j++) {
		const message = messages[j] as AgentMessage;
		if (isRole(message, "system")) continue;
		if (!isRole(message, "toolResult")) break;
		const id = (messages[j] as { toolCallId?: unknown }).toolCallId;
		if (typeof id === "string") ids.add(id);
	}
	return calls.every((call) => ids.has(call.id));
}

/** Repair tool-call pairing before every model call (Pi's `context_with_system` hook). */
export function registerToolPairing(pi: ExtensionAPI, log?: (message: string) => void): void {
	pi.on("context_with_system", (event) => {
		const repaired = pairToolCalls(event.messages);
		if (!repaired) return;
		log?.(`helm: repaired unpaired tool calls (${event.messages.length} → ${repaired.length} messages)`);
		return { messages: repaired };
	});
}
