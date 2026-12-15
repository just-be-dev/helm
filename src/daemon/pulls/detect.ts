/**
 * The `gh pr create` detector, the fallback for PRs an agent or thread forgot to register: a `bash`
 * tool call whose command runs `gh pr create` and whose output holds a GitHub PR URL registers
 * that PR on the thread's agent (`via: "detected"`). Links a run merely mentions never count.
 */

import type { PiChildEvent } from "../../pi-child/types.ts";
import { type PullRequestRef, pullRequestUrls } from "../../protocol/pull-requests.ts";

const GH_PR_CREATE = /\bgh\s+pr\s+create\b/;

type Rec = Record<string, unknown>;

/** The text of a tool result (`{ content: [{ type: "text", text }] }`, or a string). */
function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	const content = (result as Rec | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return content.map((c) => (typeof (c as Rec)?.text === "string" ? ((c as Rec).text as string) : "")).join("\n");
}

export class PrCreateDetector {
	/** `gh pr create` calls in flight, by thread and tool call id. */
	private readonly calls = new Set<string>();

	private readonly found: (threadId: string, pr: PullRequestRef) => void;

	constructor(found: (threadId: string, pr: PullRequestRef) => void) {
		this.found = found;
	}

	onEvent(threadId: string, event: PiChildEvent): void {
		if (event.type === "exit") {
			for (const key of this.calls) if (key.startsWith(`${threadId}\u0000`)) this.calls.delete(key);
			return;
		}
		if (event.type !== "pi_event") return;
		// SAFETY: read as a plain record; every field is checked before use (Pi docs/rpc.md tool events).
		const e = event.event as unknown as Rec;
		const key = `${threadId}\u0000${String(e.toolCallId ?? "")}`;
		if (e.type === "tool_execution_start") {
			const command = (e.args as Rec | undefined)?.command;
			if (e.toolName === "bash" && typeof command === "string" && GH_PR_CREATE.test(command)) this.calls.add(key);
		} else if (e.type === "tool_execution_end") {
			if (!this.calls.delete(key) || e.isError === true) return;
			for (const pr of pullRequestUrls(resultText(e.result))) this.found(threadId, pr);
		}
	}
}
