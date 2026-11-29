/**
 * A Pi extension for tests that registers a model provider which calls no API (provider
 * `helm-test`, model `recorder`). Like pi-sub-anthropic, it sends the messages as it gets them
 * (no pi-ai `transformMessages`), so a tool call without a result reaches it as is.
 *
 * - Every request appends one line to `HELM_TEST_PROVIDER_LOG`: the messages it got, reduced to
 *   `{ role, stopReason?, toolCalls?, toolCallId? }`.
 * - When the newest user message contains `CALL_TOOL_THEN_HANG`, it streams a `bash` tool call
 *   and then waits until the request is aborted (the stream ends `aborted`, with the tool call in
 *   the message, as a real provider's would when the abort lands mid-stream). Otherwise it
 *   answers "ok".
 */

import { appendFileSync } from "node:fs";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const HANG_MARKER = "CALL_TOOL_THEN_HANG";

export interface RecordedMessage {
	role: string;
	stopReason?: string;
	toolCalls?: string[];
	toolCallId?: string;
}

function summarize(messages: readonly Message[]): RecordedMessage[] {
	return messages.map((m) => {
		const out: RecordedMessage = { role: m.role };
		if (m.role === "assistant") {
			out.stopReason = m.stopReason;
			const calls = m.content.filter((b) => b.type === "toolCall").map((b) => b.id);
			if (calls.length > 0) out.toolCalls = calls;
		}
		if (m.role === "toolResult") out.toolCallId = m.toolCallId;
		return out;
	});
}

function lastUserText(messages: readonly Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m?.role !== "user") continue;
		if (typeof m.content === "string") return m.content;
		return m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
	}
	return "";
}

let calls = 0;

function stream(model: Model<string>, context: { messages: Message[] }, options?: SimpleStreamOptions) {
	const events = createAssistantMessageEventStream();
	const log = process.env.HELM_TEST_PROVIDER_LOG;
	if (log) appendFileSync(log, `${JSON.stringify(summarize(context.messages))}\n`);
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	(async () => {
		events.push({ type: "start", partial: output });
		if (lastUserText(context.messages).includes(HANG_MARKER)) {
			calls++;
			output.content.push({
				type: "toolCall",
				id: `toolu_test_${calls}`,
				name: "bash",
				arguments: { command: "echo never runs" },
			});
			events.push({ type: "toolcall_start", contentIndex: 0, partial: output });
			// The message never finishes: wait for the abort, as a stream cut off mid-message.
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) resolve();
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			output.stopReason = "aborted";
			output.errorMessage = "The operation was aborted.";
			events.push({ type: "error", reason: "aborted", error: output });
			events.end();
			return;
		}
		output.content.push({ type: "text", text: "ok" });
		events.push({ type: "text_start", contentIndex: 0, partial: output });
		events.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: output });
		events.push({ type: "text_end", contentIndex: 0, content: "ok", partial: output });
		events.push({ type: "done", reason: "stop", message: output });
		events.end();
	})();
	return events;
}

export default function (pi: ExtensionAPI): void {
	pi.registerProvider("helm-test", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "unused",
		api: "helm-test-api",
		models: [
			{
				id: "recorder",
				name: "Recorder",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		],
		streamSimple: stream,
	});
}
