/**
 * Needs-you items as Orchestrator shows them: the list `/needs` opens (open items first, then the
 * ones the user answered and the agent has not resolved yet), and the lines of one item in
 * context. Pure functions of the agents' digests, so the overlay and the text fallback (RPC
 * hosts) share them and tests drive them without a terminal.
 */

import type { AgentDigest, DigestItem } from "../../protocol/model.ts";
import { agentThreadId } from "../../store/store.ts";
import { agoIso, oneLine } from "./text.ts";

/** Shortcut that opens `/needs` in the TUI. Shown in hints; registered by the ui module. */
export const NEEDS_SHORTCUT = "alt+n";

export interface NeedEntry {
	agentId: string;
	agentName: string;
	alias?: string;
	item: DigestItem;
}

/** Whether the user answered the item (it waits for its agent to resolve it). */
export function isAnswered(item: DigestItem): boolean {
	return item.answer !== undefined;
}

function askedMs(item: DigestItem): number {
	const t = item.askedAt ? Date.parse(item.askedAt) : Number.NaN;
	return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
}

/**
 * Every needs-you item across agents: unanswered first (oldest question first: it has waited
 * longest), then answered ones (newest answer first).
 */
export function needEntries(agents: AgentDigest[]): NeedEntry[] {
	const out: NeedEntry[] = [];
	for (const c of agents) {
		for (const item of c.digest?.needsYou ?? []) {
			const entry: NeedEntry = { agentId: c.agentId, agentName: oneLine(c.name) || c.agentId, item };
			if (c.alias) entry.alias = c.alias;
			out.push(entry);
		}
	}
	return out.sort((a, b) => {
		const answered = Number(isAnswered(a.item)) - Number(isAnswered(b.item));
		if (answered !== 0) return answered;
		if (isAnswered(a.item)) return (b.item.answer?.answeredAt ?? "").localeCompare(a.item.answer?.answeredAt ?? "");
		return askedMs(a.item) - askedMs(b.item);
	});
}

/** "Blue/green — go ahead", "Blue/green", or the text. */
export function answerText(item: DigestItem): string {
	const a = item.answer;
	if (!a) return "";
	const text = oneLine(a.text);
	if (a.option && text) return `${a.option} — ${text}`;
	return a.option ?? text;
}

/** Short state of an item: its age when open, "answered" when it waits for the agent. */
export function needState(item: DigestItem, nowMs: number): { text: string; tone: "warning" | "success" | "muted" } {
	if (item.answer) return { text: item.elicitation ? "waiting for decision in browser" : "answered", tone: "success" };
	const age = agoIso(item.askedAt, nowMs);
	return { text: age && age !== "now" ? `${age} ago` : age === "now" ? "just now" : "open", tone: "muted" };
}

export interface NeedChoice {
	kind: "option" | "write" | "thread" | "agent";
	label: string;
	description?: string;
	/** For options: the label sent to helmd. For thread/agent: the thread id to show. */
	value?: string;
}

/**
 * What the user can do with one item, in order: pick an option, write an answer (unless the
 * agent allows only its options), show the linked thread, show the agent's thread.
 */
export function needChoices(entry: NeedEntry): NeedChoice[] {
	const item = entry.item;
	const out: NeedChoice[] = [];
	for (const o of item.options ?? []) {
		const choice: NeedChoice = { kind: "option", label: o.label, value: o.label };
		if (o.description) choice.description = o.description;
		if (o.openLink && item.link) choice.description = [o.description, `opens ${item.link}`].filter(Boolean).join(" · ");
		out.push(choice);
	}
	if (item.allowText !== false || (item.options?.length ?? 0) === 0) {
		out.push({
			kind: "write",
			label: (item.options?.length ?? 0) > 0 ? "Write something else…" : "Write an answer…",
		});
	}
	if (item.threadId) out.push({ kind: "thread", label: `Show thread ${item.threadId}`, value: item.threadId });
	out.push({ kind: "agent", label: `Show ${entry.agentName}'s thread`, value: agentThreadId(entry.agentId) });
	return out;
}

/** The item in context, as plain lines: who asks, when, what, links, and the answer so far. */
export function needContextLines(entry: NeedEntry, nowMs: number): string[] {
	const item = entry.item;
	const asked = agoIso(item.askedAt, nowMs);
	const lines = [
		`⚑ ${entry.agentName}${entry.alias ? ` (@${entry.alias})` : ""} needs you${asked ? ` · asked ${asked === "now" ? "just now" : `${asked} ago`}` : ""} · ${item.id}`,
		item.text,
	];
	const refs = [item.threadId ? `thread ${item.threadId}` : "", item.link ?? ""].filter(Boolean);
	if (refs.length) lines.push(refs.join(" · "));
	const { merge } = item;
	if (merge && !merge.state)
		lines.push(
			`${merge.note ? `${merge.note} ` : ""}"${merge.option}" merges ${merge.branch} at ${merge.commit.slice(0, 7)} into ${merge.into}${merge.push ? " and pushes" : ""}.`,
		);
	if (merge?.state === "merging") lines.push(`Merging ${merge.branch} into ${merge.into}…`);
	else if (merge?.state === "failed")
		lines.push(`Could not merge: ${merge.note ?? "unknown"} · waiting for ${entry.agentName}`);
	else if (item.answer) {
		const when = agoIso(item.answer.answeredAt, nowMs);
		lines.push(
			`✓ You answered${when ? ` ${when === "now" ? "just now" : `${when} ago`}` : ""}: ${answerText(item)} · ${item.elicitation ? "waiting for decision in browser" : `waiting for ${entry.agentName} to resolve it`}`,
		);
	}
	return lines;
}

/** `/needs` as text (RPC hosts, and when the overlay cannot open). */
export function needsText(entries: NeedEntry[], nowMs: number): string[] {
	if (entries.length === 0) return ["Nothing needs you."];
	const lines: string[] = [];
	for (const entry of entries) {
		lines.push(...needContextLines(entry, nowMs));
		for (const o of entry.item.options ?? [])
			lines.push(
				`  - ${o.label}${o.description ? `: ${o.description}` : ""}${o.openLink && entry.item.link ? ` (opens ${entry.item.link})` : ""}`,
			);
		lines.push("");
	}
	lines.push("Answer with /needs <id> <answer>, or pick an option with /needs <id> <option label>.");
	return lines;
}
