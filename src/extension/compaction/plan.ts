/**
 * Pure planning over Pi's session projection: where to cut, what to summarise, and whether a
 * summary made earlier still fits the history.
 *
 * Pi's projection (`sessionManager.buildSessionProjection()`) is the model-visible history: after
 * a compaction its first entry is that compaction (summary), then the kept entries and everything
 * after. A summary covers the entries before a cut point; the cut entry and everything after stay
 * verbatim (`firstKeptEntryId`). Pi does not validate `firstKeptEntryId` (checked in Pi 1.6.0:
 * `appendCompaction` stores it as given and `buildContextEntries` keeps from it on, or nothing when
 * it is not on the path), so Helm only cuts where Pi itself would: at a user, assistant,
 * bash-execution or custom message, never at a tool result (it must stay with its tool call).
 */

/** The parts of a session entry the planner reads. */
export interface EntryLike {
	type: string;
	id: string;
	customType?: string;
	data?: unknown;
	summary?: string;
	message?: { role?: string };
}

/** The parts of a projected entry the planner reads. */
export interface ProjectedLike<M = unknown> {
	sourceEntry: EntryLike;
	messages: M[];
}

const CUT_ROLES = new Set(["user", "assistant", "bashExecution", "custom"]);

/** Whether the kept history may start at this entry. */
export function isCutPoint(entry: ProjectedLike): boolean {
	const e = entry.sourceEntry;
	if (entry.messages.length === 0) return false; // omitted or state-only
	if (e.type === "message") return CUT_ROLES.has(e.message?.role ?? "");
	return e.type === "custom_message" || e.type === "branch_summary";
}

/** Message fields that are not sent as text (or are tiny and fixed). */
const SKIPPED_KEYS = new Set([
	"role",
	"type",
	"usage",
	"timestamp",
	"id",
	"thinkingSignature",
	"stopReason",
	"api",
	"provider",
	"model",
]);

/** Rough token count of one message: characters / 4, images 1200 (what Pi's estimate does). */
export function estimateMessageTokens(message: unknown): number {
	let chars = 0;
	const visit = (value: unknown): void => {
		if (typeof value === "string") chars += value.length;
		else if (Array.isArray(value)) for (const item of value) visit(item);
		else if (value && typeof value === "object") {
			const v = value as Record<string, unknown>;
			if (v.type === "image") {
				chars += 4800;
				return;
			}
			if (v.type === "thinking") return; // not sent back on most providers
			for (const [key, field] of Object.entries(v)) {
				if (SKIPPED_KEYS.has(key)) continue;
				visit(field);
			}
		}
	};
	visit(message);
	return Math.ceil(chars / 4);
}

export function estimateEntriesTokens(entries: readonly ProjectedLike[]): number {
	let total = 0;
	for (const entry of entries) for (const m of entry.messages) total += estimateMessageTokens(m);
	return total;
}

/** The compaction the projection starts with, if any. */
export function baseCompaction(projected: readonly ProjectedLike[]): { id: string; summary: string } | undefined {
	const first = projected[0]?.sourceEntry;
	if (first?.type !== "compaction") return undefined;
	return { id: first.id, summary: first.summary ?? "" };
}

export interface SummaryPlan<M = unknown> {
	/** First kept entry (`firstKeptEntryId`). */
	cutEntryId: string;
	/** The compaction the summary builds on (null: none yet). */
	baseId: string | null;
	previousSummary?: string;
	/** Model-visible messages before the cut, system messages left out. */
	messages: M[];
	/** Estimated tokens of `messages`. */
	summarisedTokens: number;
	/** Estimated tokens kept verbatim (the cut and after). */
	keptTokens: number;
}

/**
 * Where to cut so that about `keepRecentTokens` of the newest history stay verbatim. Undefined
 * when there is nothing (or less than `minSummarisedTokens`) before the cut.
 */
export function planSummary<M>(
	projected: readonly ProjectedLike<M>[],
	keepRecentTokens: number,
	minSummarisedTokens = 1,
): SummaryPlan<M> | undefined {
	const base = baseCompaction(projected);
	const plan = planFrom(projected, base ? 1 : 0, keepRecentTokens, minSummarisedTokens);
	if (!plan) return undefined;
	const out: SummaryPlan<M> = { ...plan, baseId: base?.id ?? null };
	if (base?.summary) out.previousSummary = base.summary;
	return out;
}

/**
 * A catch-up on top of a held summary: the entries from the held summary's cut up to a new cut that
 * keeps about `keepRecentTokens` verbatim, to be merged into the held summary (`previousSummary`).
 * The result covers everything before the new cut, on the same base, so nothing between the two
 * cuts is lost. Undefined when the held cut is gone or less than `minSummarisedTokens` would move.
 */
export function planCatchUp<M>(
	projected: readonly ProjectedLike<M>[],
	held: { cutEntryId: string; baseId: string | null; summary: string },
	keepRecentTokens: number,
	minSummarisedTokens = 1,
): SummaryPlan<M> | undefined {
	const base = baseCompaction(projected);
	if ((base?.id ?? null) !== held.baseId) return undefined;
	const start = projected.findIndex((e) => e.sourceEntry.id === held.cutEntryId);
	if (start < (base ? 1 : 0) || !isCutPoint(projected[start]!)) return undefined;
	const plan = planFrom(projected, start, keepRecentTokens, minSummarisedTokens);
	if (!plan) return undefined;
	return { ...plan, baseId: held.baseId, previousSummary: held.summary };
}

/** Cut after `start` so that about `keepRecentTokens` stay verbatim; summarise `start` up to the cut. */
function planFrom<M>(
	projected: readonly ProjectedLike<M>[],
	start: number,
	keepRecentTokens: number,
	minSummarisedTokens: number,
): Omit<SummaryPlan<M>, "baseId"> | undefined {
	let kept = 0;
	let index = projected.length;
	// Walk back until the kept part reaches the budget.
	while (index > start && kept < keepRecentTokens) {
		index--;
		kept += estimateEntriesTokens([projected[index]!]);
	}
	// Then back to the nearest valid cut point (keeps a bit more, never less).
	while (index > start && !isCutPoint(projected[index]!)) {
		index--;
		kept += estimateEntriesTokens([projected[index]!]);
	}
	if (index <= start || !isCutPoint(projected[index]!)) return undefined;
	const before = projected.slice(start, index);
	const messages = before.flatMap((e) => e.messages.filter((m) => (m as { role?: string }).role !== "system"));
	const summarisedTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
	if (messages.length === 0 || summarisedTokens < minSummarisedTokens) return undefined;
	return { cutEntryId: projected[index]!.sourceEntry.id, messages, summarisedTokens, keptTokens: kept };
}

export type HeldCheck =
	| { ok: true; keptTokens: number }
	| { ok: false; why: "compacted" | "gone" | "stale"; keptTokens?: number };

/**
 * Whether a summary that covers everything before `cutEntryId` (made on top of compaction
 * `baseId`) still fits: no compaction since, the cut still in the model-visible history, and the
 * verbatim part since the cut no larger than `maxKeptTokens`.
 */
export function checkHeld(
	projected: readonly ProjectedLike[],
	held: { cutEntryId: string; baseId: string | null },
	maxKeptTokens: number,
): HeldCheck {
	const base = baseCompaction(projected);
	if ((base?.id ?? null) !== held.baseId) return { ok: false, why: "compacted" };
	const index = projected.findIndex((e) => e.sourceEntry.id === held.cutEntryId);
	if (index < (base ? 1 : 0) || !isCutPoint(projected[index]!)) return { ok: false, why: "gone" };
	const keptTokens = estimateEntriesTokens(projected.slice(index));
	if (keptTokens > maxKeptTokens) return { ok: false, why: "stale", keptTokens };
	return { ok: true, keptTokens };
}

/** Two summary usages added up (token counts and costs). */
export function addUsage(a: unknown, b: unknown): unknown {
	if (!a) return b;
	if (!b) return a;
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	const out: Record<string, unknown> = { ...x };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
		if (typeof x[key] === "number" && typeof y[key] === "number") out[key] = (x[key] as number) + (y[key] as number);
	}
	const cx = x.cost as Record<string, number> | undefined;
	const cy = y.cost as Record<string, number> | undefined;
	if (cx && cy) {
		const cost: Record<string, number> = { ...cx };
		for (const key of Object.keys(cx)) if (typeof cy[key] === "number") cost[key] = (cx[key] ?? 0) + cy[key];
		out.cost = cost;
	}
	return out;
}
