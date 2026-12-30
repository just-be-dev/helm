/**
 * The Helm state block an agent's compaction summary ends with: its open threads, open
 * needs-you items and in-progress digest lines, read from helmd when the summary is applied. It is
 * deterministic (not written by the summary model), so a compaction cannot lose a thread or a
 * question to the user.
 */

import type { HelmClient } from "../../client/index.ts";
import type { DigestItem, Thread } from "../../protocol/model.ts";
import { formatTimeForAgent } from "../../protocol/time.ts";

const MAX_LINE = 240;

const clip = (text: string): string => {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 1)}…` : one;
};

export interface StateBlockInput {
	threads: readonly Thread[];
	needsYou: readonly DigestItem[];
	inProgress: readonly DigestItem[];
	/** ISO time the state was read. */
	at: string;
}

export function formatStateBlock(input: StateBlockInput): string {
	const lines = [
		`## Helm state (read from helmd at ${formatTimeForAgent(input.at)}; current, unlike the summary above)`,
		"",
	];
	const workThread = input.threads.filter((t) => t.role === "thread" && t.state !== "archived");
	lines.push("### Threads (not archived)");
	if (workThread.length === 0) lines.push("- none");
	for (const t of workThread) {
		let line = `- ${t.id} "${clip(t.name)}": ${t.state}`;
		if (t.state === "needs_input" && t.needs) line += `, asks: ${clip(t.needs)}`;
		if (t.state === "error" && t.error) line += `, error: ${clip(t.error)}`;
		if (t.worktree) line += ` (branch ${t.worktree.branch})`;
		lines.push(line);
	}
	lines.push("", "### Needs you (open items)");
	if (input.needsYou.length === 0) lines.push("- none");
	for (const item of input.needsYou) {
		let line = `- [${item.id}] ${clip(item.text)}`;
		if (item.threadId) line += ` (thread ${item.threadId})`;
		if (item.answer) {
			const answer = [item.answer.option, item.answer.text].filter(Boolean).join(": ");
			line += `; the user answered "${clip(answer)}", resolve it`;
		}
		lines.push(line);
	}
	lines.push("", "### In progress (digest)");
	if (input.inProgress.length === 0) lines.push("- none");
	for (const item of input.inProgress)
		lines.push(`- ${clip(item.text)}${item.threadId ? ` (thread ${item.threadId})` : ""}`);
	lines.push(
		"",
		"Your long-term memory is NOTES.md in your Drive (RECENT.md has a summary of recent work); read it before continuing.",
	);
	return lines.join("\n");
}

/** Read the state from helmd and format it. */
export async function fetchStateBlock(client: HelmClient, agentId: string, now = new Date()): Promise<string> {
	const [threads, digest] = await Promise.all([
		client.request("thread.list", { agentId, role: "thread" }),
		client.request("digest.get", { agentId }),
	]);
	const mine = digest.agents.find((c) => c.agentId === agentId)?.digest;
	return formatStateBlock({
		threads: threads.threads,
		needsYou: mine?.needsYou ?? [],
		inProgress: mine?.inProgress ?? [],
		at: now.toISOString(),
	});
}
