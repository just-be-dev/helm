/**
 * Needs-you items as Dispatch shows them: the list `/needs` opens (open items first, then the
 * ones the user answered and the captain has not resolved yet), and the lines of one item in
 * context. Pure functions of the captains' digests, so the overlay and the text fallback (RPC
 * hosts) share them and tests drive them without a terminal.
 */

import type { CaptainDigest, DigestItem } from "../../protocol/model.ts";
import { captainThreadId } from "../../store/store.ts";
import { agoIso, oneLine } from "./text.ts";

/** Shortcut that opens `/needs` in the TUI. Shown in hints; registered by the ui module. */
export const NEEDS_SHORTCUT = "alt+n";

export interface NeedEntry {
	captainId: string;
	captainName: string;
	alias?: string;
	item: DigestItem;
}

/** Whether the user answered the item (it waits for its captain to resolve it). */
export function isAnswered(item: DigestItem): boolean {
	return item.answer !== undefined;
}

function askedMs(item: DigestItem): number {
	const t = item.askedAt ? Date.parse(item.askedAt) : Number.NaN;
	return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
}

/**
 * Every needs-you item across captains: unanswered first (oldest question first: it has waited
 * longest), then answered ones (newest answer first).
 */
export function needEntries(captains: CaptainDigest[]): NeedEntry[] {
	const out: NeedEntry[] = [];
	for (const c of captains) {
		for (const item of c.digest?.needsYou ?? []) {
			const entry: NeedEntry = { captainId: c.captainId, captainName: oneLine(c.name) || c.captainId, item };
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

/** Short state of an item: its age when open, "answered" when it waits for the captain. */
export function needState(item: DigestItem, nowMs: number): { text: string; tone: "warning" | "success" | "muted" } {
	if (item.answer) return { text: "answered", tone: "success" };
	const age = agoIso(item.askedAt, nowMs);
	return { text: age && age !== "now" ? `${age} ago` : age === "now" ? "just now" : "open", tone: "muted" };
}

export interface NeedChoice {
	kind: "option" | "write" | "thread" | "captain";
	label: string;
	description?: string;
	/** For options: the label sent to helmd. For thread/captain: the thread id to show. */
	value?: string;
}

/**
 * What the user can do with one item, in order: pick an option, write an answer (unless the
 * captain allows only its options), show the linked thread, show the captain's thread.
 */
export function needChoices(entry: NeedEntry): NeedChoice[] {
	const item = entry.item;
	const out: NeedChoice[] = [];
	for (const o of item.options ?? []) {
		const choice: NeedChoice = { kind: "option", label: o.label, value: o.label };
		if (o.description) choice.description = o.description;
		out.push(choice);
	}
	if (item.allowText !== false || (item.options?.length ?? 0) === 0) {
		out.push({
			kind: "write",
			label: (item.options?.length ?? 0) > 0 ? "Write something else…" : "Write an answer…",
		});
	}
	if (item.threadId) out.push({ kind: "thread", label: `Show thread ${item.threadId}`, value: item.threadId });
	out.push({ kind: "captain", label: `Show ${entry.captainName}'s thread`, value: captainThreadId(entry.captainId) });
	return out;
}

/** The item in context, as plain lines: who asks, when, what, links, and the answer so far. */
export function needContextLines(entry: NeedEntry, nowMs: number): string[] {
	const item = entry.item;
	const asked = agoIso(item.askedAt, nowMs);
	const lines = [
		`⚑ ${entry.captainName}${entry.alias ? ` (@${entry.alias})` : ""} needs you${asked ? ` · asked ${asked === "now" ? "just now" : `${asked} ago`}` : ""} · ${item.id}`,
		item.text,
	];
	const refs = [item.threadId ? `thread ${item.threadId}` : "", item.link ?? ""].filter(Boolean);
	if (refs.length) lines.push(refs.join(" · "));
	if (item.answer) {
		const when = agoIso(item.answer.answeredAt, nowMs);
		lines.push(
			`✓ You answered${when ? ` ${when === "now" ? "just now" : `${when} ago`}` : ""}: ${answerText(item)} · waiting for ${entry.captainName} to resolve it`,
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
		for (const o of entry.item.options ?? []) lines.push(`  - ${o.label}${o.description ? `: ${o.description}` : ""}`);
		lines.push("");
	}
	lines.push("Answer with /needs <id> <answer>, or pick an option with /needs <id> <option label>.");
	return lines;
}
