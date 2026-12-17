#!/usr/bin/env node
/**
 * A stand-in for `pi --mode rpc` that speaks the real JSONL protocol, for testing RpcPiChild
 * without a model. Prompts:
 *   "ask"         → asks a confirm dialog, replies with the answer
 *   "fail"        → assistant message with stopReason "error"
 *   "slow"        → replies after 300 ms (abortable)
 *   "compact"     → replies, then "compacts" for 600 ms after settling (prompts are rejected
 *                   meanwhile, as Pi does while an extension's idle compaction runs)
 *   anything else → replies "echo: <text>"
 * Remembers prompts per --session file (in memory) and reports them in get_state.messageCount.
 */

import { writeSync } from "node:fs";

const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];
let messageCount = 0;
let streaming = false;
let abortCurrent: (() => void) | undefined;
const dialogs = new Map<string, (answer: Record<string, unknown>) => void>();
let dialogSeq = 0;
let compactingUntil = 0;

function out(record: unknown): void {
	writeSync(1, `${JSON.stringify(record)}\n`);
}

function assistant(text: string, stopReason = "stop", errorMessage?: string): Record<string, unknown> {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, totalTokens: 18, cost: { total: 0.001 } },
	};
}

async function run(text: string): Promise<void> {
	streaming = true;
	out({ type: "agent_start" });
	out({ type: "turn_start" });
	out({ type: "message_end", message: { role: "user", content: text } });
	let aborted = false;
	if (text === "ask") {
		const id = `d${++dialogSeq}`;
		const answer = await new Promise<Record<string, unknown>>((resolve) => {
			dialogs.set(id, resolve);
			out({ type: "extension_ui_request", id, method: "confirm", title: "Proceed?", message: "really?" });
		});
		out({ type: "message_end", message: assistant(`answer: ${JSON.stringify(answer)}`) });
	} else if (text === "fail") {
		out({ type: "message_end", message: assistant("", "error", "overloaded") });
	} else if (text === "slow") {
		aborted = await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), 300);
			abortCurrent = () => {
				clearTimeout(timer);
				resolve(true);
			};
		});
		out({ type: "message_end", message: aborted ? assistant("", "aborted") : assistant("slow done") });
	} else {
		out({ type: "message_end", message: assistant(`thinking about ${text}`) });
		out({ type: "message_end", message: assistant(`echo: ${text}`) });
	}
	messageCount += 2;
	out({ type: "agent_end", messages: [], willRetry: false });
	streaming = false;
	abortCurrent = undefined;
	out({ type: "agent_settled", aborted });
	if (text === "compact") compactingUntil = Date.now() + 600;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	let nl = buffer.indexOf("\n");
	while (nl !== -1) {
		const line = buffer.slice(0, nl);
		buffer = buffer.slice(nl + 1);
		nl = buffer.indexOf("\n");
		if (!line.trim()) continue;
		const cmd = JSON.parse(line) as Record<string, unknown> & { type: string; id?: string };
		const respond = (data?: unknown, error?: string): void =>
			out({ id: cmd.id, type: "response", command: cmd.type, success: !error, ...(error ? { error } : { data }) });
		switch (cmd.type) {
			case "get_state":
				respond({
					sessionFile,
					sessionId: "fake",
					thinkingLevel: "off",
					isStreaming: streaming,
					messageCount,
					pendingMessageCount: 0,
					model: { provider: "fake", id: "m" },
				});
				break;
			case "prompt":
				if (streaming && !cmd.streamingBehavior) {
					respond(undefined, "Agent is already processing");
					break;
				}
				if (Date.now() < compactingUntil) {
					respond(
						undefined,
						"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
					);
					break;
				}
				respond({ disposition: streaming ? "queued" : "started" });
				if (!streaming) void run(String(cmd.message));
				break;
			case "abort":
				abortCurrent?.();
				setTimeout(() => respond(), 10);
				break;
			case "extension_ui_response": {
				const resolve = dialogs.get(String(cmd.id));
				dialogs.delete(String(cmd.id));
				resolve?.(cmd);
				break;
			}
			default:
				respond(undefined, `unknown command ${cmd.type}`);
		}
	}
});
process.stdin.on("end", () => {
	process.stderr.write("fake-pi: stdin closed\n");
	process.exit(0);
});
process.stderr.write(`fake-pi started ${sessionFile}\n`);
// A Helm extension log line, split across writes (helmd forwards it to its log).
process.stderr.write("[helm] compaction: fake ");
process.stderr.write("log line\n");
