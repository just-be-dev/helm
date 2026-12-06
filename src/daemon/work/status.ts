/**
 * An entry's status from facts helmd has, not from the model's words: the model wrote the status
 * when it last saw the entry, and nothing tells it when a thread is archived later or a needs-you
 * item is answered. Applied whenever a summary is shown (`work.recent`, RECENT.md); the stored
 * summary keeps the model's status.
 */

import type { DigestItem, ThreadState } from "../../protocol/model.ts";
import type { WorkEntry, WorkLogEntry, WorkStatus } from "../../protocol/work.ts";

export interface WorkFacts {
	/** A thread's state now, and whether it waits for a slot; undefined when it is gone. */
	thread(threadId: string): { state: ThreadState; queued: boolean } | undefined;
	/** The agent's open needs-you items. */
	openNeedsYou: readonly Pick<DigestItem, "id" | "text">[];
}

const ACTIVE: readonly ThreadState[] = ["running", "needs_input"];

/**
 * The entry with its status (and, when that changed, its outcome) checked against the facts:
 * 1. one of its needs-you items is still open: waiting (for the user);
 * 2. one of its threads is running, asking its agent or queued: in progress;
 * 3. it has threads and all are archived (or gone): done, or abandoned when the model said so;
 * 4. the model says in progress or waiting but nothing is running: waiting when a thread is
 *    left idle or failed, done when it only had needs-you items and all were answered;
 * otherwise the model's status stands (no facts to go on).
 */
export function checkStatus(entry: WorkEntry, log: ReadonlyMap<string, WorkLogEntry>, facts: WorkFacts): WorkEntry {
	const derived = deriveStatus(entry, log, facts);
	if (!derived || (derived.status === entry.status && derived.outcome === undefined)) return entry;
	const next: WorkEntry = { ...entry, status: derived.status };
	if (derived.outcome !== undefined && derived.status !== entry.status) next.outcome = derived.outcome;
	return next;
}

function deriveStatus(
	entry: WorkEntry,
	log: ReadonlyMap<string, WorkLogEntry>,
	facts: WorkFacts,
): { status: WorkStatus; outcome?: string } | undefined {
	const { threadIds, needsYouIds } = entry.sources;
	// Needs-you ids change when an agent rewrites its digest without them, so match the text too.
	const texts = new Set(
		entry.sources.logIds
			.map((id) => log.get(id))
			.filter((e): e is WorkLogEntry => e?.kind === "needs_you")
			.map((e) => e.text),
	);
	const open = facts.openNeedsYou.some((n) => needsYouIds.includes(n.id) || texts.has(n.text));
	if (open) return { status: "waiting", outcome: "needs your answer" };
	const threads = threadIds.map((id) => facts.thread(id));
	if (threads.some((t) => t !== undefined && (ACTIVE.includes(t.state) || t.queued)))
		return { status: "in_progress", outcome: "thread running" };
	const merged = entry.sources.commits.at(-1);
	if (threadIds.length > 0 && threads.every((t) => t === undefined || t.state === "archived")) {
		if (entry.status === "done" || entry.status === "abandoned") return undefined;
		return { status: "done", outcome: merged ? `merged ${merged}` : "threads closed" };
	}
	if (entry.status !== "in_progress" && entry.status !== "waiting") return undefined;
	if (threadIds.length > 0) {
		const failed = threads.some((t) => t?.state === "error" || t?.state === "interrupted");
		return { status: "waiting", outcome: failed ? "thread stopped with an error" : "thread idle" };
	}
	if (needsYouIds.length > 0) return { status: "done", outcome: "decided" };
	return undefined;
}
