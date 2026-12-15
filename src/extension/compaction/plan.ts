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

import { toolResultMaxChars, toolResultTextChars } from "./tool-cap.ts";

/** The parts of a session entry the planner reads. */
export interface EntryLike {
	type: string;
	id: string;
	/** ISO time Pi wrote the entry. */
	timestamp?: string;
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
	// A tool result over the cap is sent capped (tool-cap.ts): count what the model sees.
	const toolChars = toolResultTextChars(message);
	const overCap = toolChars !== undefined ? Math.max(0, toolChars - toolResultMaxChars(message)) : 0;
	chars -= overCap;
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

/** Pi's built-in `compaction.keepRecentTokens`. */
export const PI_DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/**
 * Pi's effective `keepRecentTokens` for a model, resolved the way Pi's settings manager does:
 * `compaction.modelOverrides["provider/id"]`, then `compaction.keepRecentTokens`, then 20000.
 * `settings` is `pi.getSettings()` (global and trusted project settings merged).
 */
export function piKeepRecentTokens(settings: unknown, model?: { provider: string; id: string }): number {
	const valid = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
	const compaction = (settings as { compaction?: Record<string, unknown> } | undefined)?.compaction;
	const overrides = compaction?.modelOverrides as
		| Record<string, { keepRecentTokens?: unknown } | undefined>
		| undefined;
	const override = model ? overrides?.[`${model.provider}/${model.id}`]?.keepRecentTokens : undefined;
	if (valid(override)) return override;
	return valid(compaction?.keepRecentTokens) ? compaction.keepRecentTokens : PI_DEFAULT_KEEP_RECENT_TOKENS;
}

/**
 * Whether Pi's `compact()` would refuse before `session_before_compact` runs ("Nothing to compact"
 * / "Already compacted"). Pi's `prepareCompaction` (not exported) walks back from the end over the
 * entries after the last compaction with the characters / 4 estimate (unscaled, as here); while
 * they stay under its `keepRecentTokens` its cut is the first one, so nothing is left to summarise.
 */
export function piWouldRefuseCompaction(
	branch: readonly EntryLike[],
	projected: readonly ProjectedLike[],
	piKeep: number,
): boolean {
	if (branch.at(-1)?.type === "compaction") return true;
	const start = projected[0]?.sourceEntry.type === "compaction" ? 1 : 0;
	const after = projected.slice(start);
	if (!after.some(isCutPoint)) return true;
	return estimateEntriesTokens(after) < piKeep;
}

/** Bounds of the token scale (real tokens per estimated token). */
export const MIN_TOKEN_SCALE = 0.75;
export const MAX_TOKEN_SCALE = 2.5;

/** Prompt tokens the provider reported for an assistant message (input + cache read + cache write). */
function promptTokens(message: unknown): number | undefined {
	const m = message as { role?: string; usage?: Record<string, unknown> } | undefined;
	if (m?.role !== "assistant" || !m.usage) return undefined;
	const { input, cacheRead, cacheWrite } = m.usage;
	if (typeof input !== "number" || typeof cacheRead !== "number" || typeof cacheWrite !== "number") return undefined;
	const total = input + cacheRead + cacheWrite;
	return total > 0 ? total : undefined;
}

const time = (entry: EntryLike | undefined): number | undefined => {
	const t = entry?.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
	return Number.isFinite(t) ? t : undefined;
};

/**
 * Real tokens per estimated token, measured on this history. The characters / 4 estimate runs low
 * on code and tool output (about 1.65× on Helm's thread sessions: the planner kept ~25k estimated,
 * ~43k real, where 20k was configured), so the planner scales its estimate by what the provider
 * reported: between two assistant calls the prompt grows by what came in between (the first
 * call's answer, tool results, user messages). Pairs that straddle the base compaction (kept
 * entries carry their pre-compaction usage) or that shrank are skipped. 1 when there is nothing to
 * measure.
 */
export function tokenScale(projected: readonly ProjectedLike[]): number {
	const baseTime = projected[0]?.sourceEntry.type === "compaction" ? time(projected[0].sourceEntry) : undefined;
	const hasBase = projected[0]?.sourceEntry.type === "compaction";
	const after = (entry: EntryLike): boolean | undefined => {
		if (!hasBase) return true;
		const t = time(entry);
		return t === undefined || baseTime === undefined ? undefined : t >= baseTime;
	};
	let real = 0;
	let estimated = 0;
	let prev: { index: number; tokens: number; after: boolean | undefined } | undefined;
	for (let i = 0; i < projected.length; i++) {
		const entry = projected[i]!;
		const tokens = entry.messages.reduce<number | undefined>((found, m) => found ?? promptTokens(m), undefined);
		if (tokens === undefined) continue;
		const side = after(entry.sourceEntry);
		if (prev && side !== undefined && side === prev.after && tokens > prev.tokens) {
			const est = estimateEntriesTokens(projected.slice(prev.index, i));
			if (est > 0) {
				real += tokens - prev.tokens;
				estimated += est;
			}
		}
		prev = { index: i, tokens, after: side };
	}
	// Too little to measure: keep the plain estimate.
	if (estimated < 2000) return 1;
	return Math.min(MAX_TOKEN_SCALE, Math.max(MIN_TOKEN_SCALE, real / estimated));
}

/**
 * The prompt of the first assistant call after the base compaction (the context size right after
 * it), from the usage Pi recorded. Undefined without a base compaction or such a call.
 */
export function promptAfterBase(projected: readonly ProjectedLike[]): number | undefined {
	const base = projected[0]?.sourceEntry;
	if (base?.type !== "compaction") return undefined;
	const baseTime = time(base);
	if (baseTime === undefined) return undefined;
	for (let i = 1; i < projected.length; i++) {
		const entry = projected[i]!;
		const t = time(entry.sourceEntry);
		if (t === undefined || t < baseTime) continue;
		for (const m of entry.messages) {
			const tokens = promptTokens(m);
			if (tokens !== undefined) return tokens;
		}
	}
	return undefined;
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
	/** The session entry id of each of `messages` (same order), for history refs. */
	entryIds: string[];
	/** Tokens of `messages` (estimate times `tokenScale`). */
	summarisedTokens: number;
	/** Tokens kept verbatim, the cut and after (estimate times `tokenScale`). */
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
	const plan = planFrom(projected, base ? 1 : 0, keepRecentTokens, minSummarisedTokens, tokenScale(projected));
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
	const plan = planFrom(projected, start, keepRecentTokens, minSummarisedTokens, tokenScale(projected));
	if (!plan) return undefined;
	return { ...plan, baseId: held.baseId, previousSummary: held.summary };
}

/**
 * Cut after `start` so that about `keepRecentTokens` stay verbatim; summarise `start` up to the cut.
 * Token counts are the estimate times `scale` (see `tokenScale`), so they compare to real tokens.
 */
function planFrom<M>(
	projected: readonly ProjectedLike<M>[],
	start: number,
	keepRecentTokens: number,
	minSummarisedTokens: number,
	scale: number,
): Omit<SummaryPlan<M>, "baseId"> | undefined {
	const size = (entry: ProjectedLike<M>): number => estimateEntriesTokens([entry]) * scale;
	let kept = 0;
	let index = projected.length;
	// Walk back until the kept part reaches the budget.
	while (index > start && kept < keepRecentTokens) {
		index--;
		kept += size(projected[index]!);
	}
	// Then back to the nearest valid cut point (keeps a bit more, never less).
	while (index > start && !isCutPoint(projected[index]!)) {
		index--;
		kept += size(projected[index]!);
	}
	if (index <= start || !isCutPoint(projected[index]!)) return undefined;
	const before = projected.slice(start, index);
	const messages: M[] = [];
	const entryIds: string[] = [];
	for (const e of before)
		for (const m of e.messages) {
			if ((m as { role?: string }).role === "system") continue;
			messages.push(m);
			entryIds.push(e.sourceEntry.id);
		}
	const summarisedTokens = Math.round(messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0) * scale);
	if (messages.length === 0 || summarisedTokens < minSummarisedTokens) return undefined;
	return {
		cutEntryId: projected[index]!.sourceEntry.id,
		messages,
		entryIds,
		summarisedTokens,
		keptTokens: Math.round(kept),
	};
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
	const keptTokens = Math.round(estimateEntriesTokens(projected.slice(index)) * tokenScale(projected));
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
