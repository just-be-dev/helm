/**
 * Helm's background ("async") compaction, opencode-style, for one Pi session.
 *
 * 1. Background summary. At a turn boundary (`turn_end`) or when the run settles, once the prompt
 *    reaches `startTokens`, Helm summarises everything before a cut point that keeps about
 *    `keepRecentTokens` of the newest history verbatim. The summary runs on a cheap model next to
 *    the session (never awaited by it). The cut is at a completed message, so nothing of the turn
 *    in progress is summarised. The summary is held (and saved in the session as a `helm-compaction`
 *    custom entry, so a restarted process still has it) but not applied: applying it early would
 *    throw away the prompt cache for every turn until compaction is due.
 * 2. Swap. Once the prompt reaches `swapTokens`, at the next turn boundary (`turn_end` or
 *    `agent_before_settle`, the points where Pi itself compacts, never inside a turn) Helm appends
 *    a compaction entry made of the held summary, with the cut as `firstKeptEntryId`. No model call
 *    is needed then. When the summary is only ready after the run settled, Helm calls
 *    `ctx.compact()` while idle and its `session_before_compact` handler hands Pi the held summary.
 * 3. Fallbacks. A summary that no longer fits (the history was compacted or rewound since, or the
 *    verbatim part grew past half of `swapTokens`) is dropped and a new one starts. When Pi
 *    compacts on its own (its threshold, an overflow, `/compact`), the handler uses the held summary,
 *    waits up to `waitMs` for one in flight (not on overflow), or lets Pi summarise as usual. After
 *    `maxFailures` failed summaries Helm stops trying until the next compaction and, once past
 *    `swapTokens`, asks Pi for its own compaction at the next idle point. A summary call that does not
 *    finish within `summaryTimeoutMs` is aborted and counts as a failure (a hung call used to block
 *    every later summary for the rest of the process: cantrip-2 grew to 430k).
 * 4. Guard. Once the prompt is `FORCE_FACTOR` x `swapTokens` (210k for threads, 240k for agents)
 *    Helm compacts at the next turn boundary whatever its state: it swaps a held summary that fits,
 *    or waits (up to `forceWaitMs`, the run paused at the boundary) for a fresh one, ignoring the
 *    failure count and the growth gate. If that fails too, Pi compacts with its own summary once the
 *    run settles. Pi's own threshold (near the context window) stays on as the last backstop.
 *
 * The controller holds no Pi imports: the summariser and the Helm-specific parts are injected, so
 * tests drive it with a fake context.
 */

import { ACTIVITY_SUMMARISING, COMPACTION_STATUS_KEY } from "../../protocol/activity.ts";
import type { CompactionRole, CompactionSettings } from "../../protocol/config.ts";
import {
	addUsage,
	baseCompaction,
	checkHeld,
	type EntryLike,
	estimateEntriesTokens,
	type ProjectedLike,
	piWouldRefuseCompaction,
	planCatchUp,
	planSummary,
	promptAfterBase,
	type SummaryPlan,
} from "./plan.ts";
import { finishSummary, recallNote, stripHelmBlocks } from "./prompt.ts";
import { formatRequestBlock, quotedRequests } from "./user-request.ts";

/** Custom entry type of a held summary saved in the session. */
export const HELD_ENTRY_TYPE = "helm-compaction";
/** Status key and text while a background summary runs (helmd's activity view reads them). */
export { ACTIVITY_SUMMARISING as STATUS_SUMMARISING, COMPACTION_STATUS_KEY };

/** What a summary request carries. */
export interface SummaryRequest {
	role: CompactionRole;
	model: string;
	messages: unknown[];
	/** The session entry id of each of `messages`, for history refs. */
	entryIds?: string[];
	/** The session's own history thread (refs are `<historyThreadId>:<entryId>`). */
	historyThreadId?: string;
	previousSummary?: string;
	signal: AbortSignal;
}

export interface SummaryResult {
	summary: string;
	/** "provider/id" of the model that wrote it. */
	model: string;
	usage?: unknown;
}

/** The subset of Pi's ExtensionContext the controller uses. */
export interface CompactionContext {
	getContextUsage(): { tokens: number | null } | undefined;
	sessionManager: {
		buildSessionProjection(): { entries: ProjectedLike[] };
		getBranch(): EntryLike[];
	};
	isIdle(): boolean;
	compact(options?: { onComplete?: (result: unknown) => void; onError?: (error: Error) => void }): void;
	hasUI: boolean;
	ui: { setStatus(key: string, text: string | undefined): void };
}

/** A boundary draft Pi appends (`turn_end` / `agent_before_settle` result entries). */
export type BoundaryDraft =
	| { type: "custom"; customType: string; data?: unknown }
	| { type: "compaction"; summary: string; firstKeptEntryId: string | null; details?: unknown; usage?: unknown };

export interface HeldSummary {
	summary: string;
	cutEntryId: string;
	baseId: string | null;
	model: string;
	usage?: unknown;
	createdAt: string;
	/** The Helm state block at the time the summary was made (used if helmd is unreachable at swap). */
	stateBlock?: string;
}

/** `details` of a compaction entry Helm wrote. */
export interface HelmCompactionDetails {
	helm: { model: string; summarisedAt: string; path: "boundary" | "hook" };
}

export interface CompactionDeps {
	role: CompactionRole;
	/** Current settings (the caller caches config). */
	settings(): Promise<CompactionSettings>;
	/**
	 * Pi's effective `compaction.keepRecentTokens` for the session's model. Helm keeps at least as
	 * much, and skips an idle `ctx.compact()` Pi would refuse. Undefined: no adjustment.
	 */
	piKeepRecentTokens?(ctx: CompactionContext): number | undefined;
	summarize(request: SummaryRequest, ctx: CompactionContext): Promise<SummaryResult>;
	/** Persist a held summary while idle (`pi.appendEntry`). */
	appendEntry(customType: string, data: unknown): void;
	/** The session's thread id in helmd's history (`HELM_THREAD_ID`): summaries point into it. */
	historyThreadId?: string;
	/** Agents: the deterministic block of open threads and needs-you items, from helmd. */
	stateBlock?(): Promise<string | undefined>;
	/** After any compaction of the session (Helm's or Pi's). */
	onCompacted?(info: { byHelm: boolean }): void;
	log?(message: string): void;
	now?(): number;
	/** Upper bound for helmd calls at swap time. Default 3000. */
	stateBlockTimeoutMs?: number;
	/** Upper bound for one background summary. Default `SUMMARY_TIMEOUT_MS`. */
	summaryTimeoutMs?: number;
	/** How long the guard holds a boundary for a summary. Default `FORCE_WAIT_MS`. */
	forceWaitMs?: number;
}

/** The guard: past this multiple of `swapTokens` Helm compacts at the next opportunity, whatever its state. */
export const FORCE_FACTOR = 1.5;
/** A background summary still running after this long is aborted and counted as a failure. */
export const SUMMARY_TIMEOUT_MS = 5 * 60_000;
/** The longest the guard holds a turn boundary for a summary. */
export const FORCE_WAIT_MS = 3 * 60_000;
/** The guard fires again only after this much growth since the last compaction (no loop on a big kept part). */
const FORCE_MIN_GROWTH = 10_000;
/** After a forced attempt that got no summary, the next one waits for this much more growth. */
const FORCE_RETRY_TOKENS = 20_000;

/** The prompt size at which the guard forces a compaction. */
export function forceTokens(s: Pick<CompactionSettings, "swapTokens">): number {
	return Math.floor(s.swapTokens * FORCE_FACTOR);
}

interface InFlight {
	abort: AbortController;
	promise: Promise<void>;
	cutEntryId: string;
	baseId: string | null;
	/** A catch-up on top of the held summary (the held one stays usable while it runs). */
	catchUp: boolean;
	startedAt: number;
}

/**
 * The catch-up window, from `keepRecentTokens`: at the swap point, a catch-up runs when the held
 * summary would leave more than `keepRecentTokens + slack` verbatim, and the swap waits for it until
 * the prompt is `defer` past `swapTokens`. The catch-up summarises the whole part since the held cut, so
 * it needs room: with a short defer the swap went in before it was ready and kept ~25k more than
 * `keepRecentTokens` (replay of 12 thread sessions: post-swap median 69k with keep/2, 52k with 2 x keep).
 * Capped so `swapTokens + defer` stays under a 200k window for the 160k-swap roles.
 */
const MAX_CATCH_UP_DEFER = 30_000;

export function catchUpWindow(s: CompactionSettings): { slack: number; defer: number } {
	return { slack: Math.floor(s.keepRecentTokens / 4), defer: Math.min(2 * s.keepRecentTokens, MAX_CATCH_UP_DEFER) };
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(done, ms);
		function done(): void {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	return Promise.race([promise, sleep(ms).then(() => undefined)]);
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
	return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

export class CompactionController {
	private readonly deps: CompactionDeps;
	private held: HeldSummary | undefined;
	private inflight: InFlight | undefined;
	/** A held summary not yet written to the session. */
	private unsaved = false;
	private failures = 0;
	/** Helm asked Pi for its own compaction in this cycle (after failures). */
	private fallbackAsked = false;
	/** Helm called ctx.compact() to apply the held summary. */
	private swapAsked = false;
	/** A catch-up was started in this cycle (at most one per compaction). */
	private catchUpTried = false;
	private lastCtx: CompactionContext | undefined;
	private disposed = false;
	/** The context size right after the last compaction (undefined: unknown, no gate). */
	private floorTokens: number | undefined;
	/** A compaction happened; the next measured context size becomes `floorTokens`. */
	private awaitFloor = false;
	/** The guard got no summary in time: its next boundary attempt waits until the prompt reaches this. */
	private forceRetryAt: number | undefined;
	/** The guard asked Pi to compact while idle in this cycle. */
	private forceAsked = false;

	constructor(deps: CompactionDeps) {
		this.deps = deps;
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private log(message: string): void {
		this.deps.log?.(message);
	}

	/** For tests and the activity view. */
	state(): { held?: HeldSummary; summarising: boolean; failures: number } {
		const out: { held?: HeldSummary; summarising: boolean; failures: number } = {
			summarising: this.inflight !== undefined,
			failures: this.failures,
		};
		if (this.held) out.held = this.held;
		return out;
	}

	/** Wait for the summary in flight, if any (tests). */
	async idle(): Promise<void> {
		while (this.inflight) await this.inflight.promise;
	}

	// ------------------------------------------------------------------ Pi events

	/** `session_start`: pick up a summary a previous process held. */
	onSessionStart(ctx: CompactionContext): void {
		this.lastCtx = ctx;
		this.held = undefined;
		this.unsaved = false;
		if (this.inflight) {
			// A summary of another session (a session switch in the same process).
			this.inflight.abort.abort();
			this.inflight = undefined;
		}
		const branch = ctx.sessionManager.getBranch();
		const projected = ctx.sessionManager.buildSessionProjection().entries;
		const baseId = projected[0]?.sourceEntry.type === "compaction" ? projected[0].sourceEntry.id : null;
		this.floorTokens = promptAfterBase(projected);
		this.awaitFloor = baseId !== null && this.floorTokens === undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type === "compaction") break;
			if (entry.type !== "custom" || entry.customType !== HELD_ENTRY_TYPE) continue;
			const data = entry.data as Partial<HeldSummary> | undefined;
			if (data?.summary && data.cutEntryId && (data.baseId ?? null) === baseId) {
				this.held = {
					summary: data.summary,
					cutEntryId: data.cutEntryId,
					baseId,
					model: data.model ?? "unknown",
					createdAt: data.createdAt ?? new Date(this.now()).toISOString(),
					...(data.usage === undefined ? {} : { usage: data.usage }),
					...(data.stateBlock ? { stateBlock: data.stateBlock } : {}),
				};
			}
			break;
		}
	}

	/** `turn_end`: a boundary between turns of a run. Returns drafts for Pi to append. */
	async onTurnEnd(ctx: CompactionContext): Promise<BoundaryDraft[]> {
		return this.boundary(ctx);
	}

	/** `agent_before_settle`: the last boundary of a run. */
	async onBeforeSettle(ctx: CompactionContext, outcome: string): Promise<BoundaryDraft[]> {
		if (outcome !== "completed") return this.saveDraft();
		return this.boundary(ctx);
	}

	/** `agent_settled`: idle. Apply a summary that got ready after the last boundary, or fall back. */
	async onSettled(ctx: CompactionContext): Promise<void> {
		this.lastCtx = ctx;
		const s = await this.settings(ctx);
		this.saveNow();
		if (!s.enabled) return;
		const tokens = this.tokens(ctx);
		if (tokens === undefined) return;
		const grown = this.grown(tokens, s);
		if (!this.forceAsked && this.pastGuard(tokens, s)) {
			this.forceIdle(ctx, s, tokens);
			return;
		}
		if (!grown) return;
		if (this.held && tokens >= s.swapTokens) {
			const check = this.check(ctx, s);
			if (check.ok) {
				// A catch-up still running applies itself when it ends (afterSummary).
				if (!this.deferSwap(ctx, s, tokens)) this.compactNow(ctx);
				return;
			}
			this.log(`compaction: held summary dropped (${check.why}); summarising again`);
			this.held = undefined;
			this.unsaved = false;
		}
		if (tokens >= s.swapTokens) {
			if (!this.held && !this.inflight && this.failures >= s.maxFailures && !this.fallbackAsked) {
				this.fallbackAsked = true;
				this.log(`compaction: ${this.failures} background summaries failed; asking Pi to compact`);
				try {
					ctx.compact({ onError: (error) => this.log(`compaction: Pi's compaction failed: ${error.message}`) });
				} catch (error) {
					this.log(`compaction: could not start Pi's compaction: ${String(error)}`);
				}
				return;
			}
		}
		if (tokens >= s.startTokens) this.maybeStart(ctx, s);
	}

	/**
	 * `session_before_compact` (Pi compacts: Helm's own `ctx.compact()`, Pi's threshold, an overflow,
	 * `/compact`). Returns Pi's `{ compaction }` result with the held summary, or undefined for Pi's
	 * own summary.
	 */
	async onBeforeCompact(
		ctx: CompactionContext,
		event: { reason?: string; signal?: AbortSignal; preparation?: { tokensBefore?: number } },
	): Promise<
		| {
				compaction: {
					summary: string;
					firstKeptEntryId: string;
					tokensBefore: number;
					usage?: unknown;
					details: HelmCompactionDetails;
				};
		  }
		| undefined
	> {
		this.lastCtx = ctx;
		const s = await this.settings(ctx);
		const ours = this.swapAsked;
		this.swapAsked = false;
		if (!s.enabled) return undefined;
		// Nothing held and nothing in flight (an idle agent compacted before its cache expires, or
		// Pi's own threshold): write the summary now with the compaction model, not Pi's session model.
		if (!this.held && !this.inflight && event.reason !== "overflow" && s.waitMs > 0) this.maybeStart(ctx, s);
		if (!this.held && this.inflight && event.reason !== "overflow" && s.waitMs > 0) {
			this.log(`compaction: Pi compacts (${event.reason ?? "?"}); waiting for the background summary`);
			await Promise.race([this.inflight.promise, sleep(s.waitMs, event.signal)]);
		}
		if (event.signal?.aborted || !this.held) return undefined;
		const check = this.check(ctx, s);
		if (!check.ok) {
			this.log(`compaction: held summary not used (${check.why}); Pi summarises`);
			this.held = undefined;
			return undefined;
		}
		const held = this.held;
		const summary = await this.finalSummary(held, ctx);
		this.log(`compaction: ${ours ? "applying" : `Pi compacts (${event.reason ?? "?"}); using`} the held summary`);
		const compaction: {
			summary: string;
			firstKeptEntryId: string;
			tokensBefore: number;
			usage?: unknown;
			details: HelmCompactionDetails;
		} = {
			summary,
			firstKeptEntryId: held.cutEntryId,
			tokensBefore: event.preparation?.tokensBefore ?? this.tokens(ctx) ?? 0,
			details: { helm: { model: held.model, summarisedAt: held.createdAt, path: "hook" } },
		};
		if (held.usage !== undefined) compaction.usage = held.usage;
		return { compaction };
	}

	/** `session_compact`: Pi appended a compaction (any source). */
	onCompacted(event: { fromExtension?: boolean; compactionEntry?: { details?: unknown } }): void {
		const details = event.compactionEntry?.details as Partial<HelmCompactionDetails> | undefined;
		this.reset();
		this.deps.onCompacted?.({ byHelm: event.fromExtension === true && details?.helm !== undefined });
	}

	/** `session_shutdown` (or a session switch): stop the summary in flight. */
	dispose(): void {
		this.disposed = true;
		this.inflight?.abort.abort();
		this.inflight = undefined;
		this.clearStatus();
	}

	// ------------------------------------------------------------------ internals

	private tokens(ctx: CompactionContext): number | undefined {
		try {
			const tokens = ctx.getContextUsage()?.tokens;
			return typeof tokens === "number" ? tokens : undefined;
		} catch {
			return undefined;
		}
	}

	private projection(ctx: CompactionContext): ProjectedLike[] {
		return ctx.sessionManager.buildSessionProjection().entries;
	}

	private maxKept(s: CompactionSettings): number {
		return Math.max(s.keepRecentTokens * 2, Math.floor(s.swapTokens / 2));
	}

	private check(ctx: CompactionContext, s: CompactionSettings) {
		return checkHeld(this.projection(ctx), this.held!, this.maxKept(s));
	}

	/**
	 * Whether the context grew at least `minGrowthTokens` since the last compaction, so that Helm may
	 * summarise or swap again. The first size measured after a compaction (Pi reports none until the
	 * next response) is the floor. Without this, a compaction that freed little (big kept turns, a
	 * large fixed prompt) is followed by another within minutes, each one rewriting the prompt cache.
	 */
	private grown(tokens: number, s: CompactionSettings): boolean {
		if (this.awaitFloor) {
			this.awaitFloor = false;
			this.floorTokens = tokens;
			this.log(`compaction: context after the compaction is ${tokens} tokens`);
		}
		return this.floorTokens === undefined || tokens - this.floorTokens >= s.minGrowthTokens;
	}

	private reset(): void {
		this.floorTokens = undefined;
		this.awaitFloor = true;
		this.held = undefined;
		this.unsaved = false;
		this.failures = 0;
		this.fallbackAsked = false;
		this.swapAsked = false;
		this.catchUpTried = false;
		this.forceRetryAt = undefined;
		this.forceAsked = false;
		if (this.inflight) {
			this.inflight.abort.abort();
			this.inflight = undefined;
			this.clearStatus();
		}
	}

	private async boundary(ctx: CompactionContext): Promise<BoundaryDraft[]> {
		this.lastCtx = ctx;
		const s = await this.settings(ctx);
		if (!s.enabled) return this.saveDraft();
		const tokens = this.tokens(ctx);
		if (tokens === undefined) return this.saveDraft();
		const grown = this.grown(tokens, s);
		if (this.pastGuard(tokens, s) && (this.forceRetryAt === undefined || tokens >= this.forceRetryAt))
			return this.forceBoundary(ctx, s, tokens);
		if (!grown) return this.saveDraft();
		if (tokens >= s.swapTokens && this.held) {
			const check = this.check(ctx, s);
			if (check.ok) {
				if (this.deferSwap(ctx, s, tokens)) return this.saveDraft();
				const draft = await this.swapDraft(ctx, tokens);
				return [draft];
			}
			this.log(`compaction: held summary dropped (${check.why}); summarising again`);
			this.held = undefined;
			this.unsaved = false;
		}
		if (tokens >= s.startTokens) this.maybeStart(ctx, s);
		return this.saveDraft();
	}

	/**
	 * Whether the prompt is past the guard: `FORCE_FACTOR` x `swapTokens` and grown a little since the
	 * last compaction (so a compaction that left a big context is not repeated at every boundary).
	 */
	private pastGuard(tokens: number, s: CompactionSettings): boolean {
		if (tokens < forceTokens(s)) return false;
		return this.floorTokens === undefined || tokens - this.floorTokens >= FORCE_MIN_GROWTH;
	}

	private describeState(): string {
		const parts = [
			this.held ? `summary held (cut ${this.held.cutEntryId})` : "no summary held",
			this.inflight
				? `${this.inflight.catchUp ? "catch-up" : "summary"} running for ${Math.round((this.now() - this.inflight.startedAt) / 1000)}s`
				: "none running",
			`${this.failures} failed`,
		];
		return parts.join(", ");
	}

	/**
	 * The guard at a turn boundary: compact now, with the held summary if it fits, else with one made
	 * now (the boundary waits up to `forceWaitMs`; a summary running longer than that is dropped).
	 * Ignores the failure count and the growth gate. Without a summary in time, the next attempt waits
	 * for `FORCE_RETRY_TOKENS` more and Pi compacts when the run settles (`onSettled`).
	 */
	private async forceBoundary(ctx: CompactionContext, s: CompactionSettings, tokens: number): Promise<BoundaryDraft[]> {
		this.log(
			`compaction: GUARD: prompt at ${tokens} tokens is past ${FORCE_FACTOR}x the swap threshold (${forceTokens(s)}); forcing a compaction at this boundary (${this.describeState()})`,
		);
		if (await this.ensureSummary(ctx, s)) {
			this.log("compaction: GUARD: compacting now");
			return [await this.swapDraft(ctx, tokens)];
		}
		this.forceRetryAt = tokens + FORCE_RETRY_TOKENS;
		this.log(
			`compaction: GUARD: no summary in time; trying again at ${this.forceRetryAt} tokens, Pi compacts when the run settles`,
		);
		return this.saveDraft();
	}

	/** The guard while idle: apply the held summary, or let Pi compact (it uses a summary that gets ready). */
	private forceIdle(ctx: CompactionContext, s: CompactionSettings, tokens: number): void {
		this.forceAsked = true;
		this.log(
			`compaction: GUARD: prompt at ${tokens} tokens is past ${FORCE_FACTOR}x the swap threshold (${forceTokens(s)}) while idle; compacting (${this.describeState()})`,
		);
		if (this.held && this.check(ctx, s).ok) {
			this.compactNow(ctx);
			return;
		}
		this.held = undefined;
		this.unsaved = false;
		try {
			ctx.compact({ onError: (error) => this.log(`compaction: GUARD: Pi's compaction failed: ${error.message}`) });
		} catch (error) {
			this.log(`compaction: GUARD: could not start Pi's compaction: ${String(error)}`);
		}
	}

	/** For the guard: a held summary that fits, waiting (bounded) for one in flight or a fresh one. */
	private async ensureSummary(ctx: CompactionContext, s: CompactionSettings): Promise<boolean> {
		const usable = (): boolean => this.held !== undefined && this.check(ctx, s).ok;
		if (usable()) return true;
		if (this.held) {
			this.log("compaction: GUARD: the held summary no longer fits; summarising again");
			this.held = undefined;
			this.unsaved = false;
		}
		const wait = this.deps.forceWaitMs ?? FORCE_WAIT_MS;
		const running = this.inflight;
		if (running) {
			const left = wait - (this.now() - running.startedAt);
			if (left > 0) {
				await Promise.race([running.promise, sleep(left)]);
				if (usable()) return true;
			}
			if (this.inflight === running) {
				this.log("compaction: GUARD: dropping the summary in flight (too slow); starting a new one");
				this.dropInflight();
			}
		}
		if (this.disposed || this.inflight) return false;
		const plan = planSummary(this.projection(ctx), s.keepRecentTokens, 1);
		if (!plan) {
			this.log("compaction: GUARD: nothing to summarise before the kept part");
			return false;
		}
		this.startSummary(ctx, s, plan, false);
		const flight = this.inflight as InFlight | undefined;
		if (!flight) return false;
		await Promise.race([flight.promise, sleep(wait)]);
		if (usable()) return true;
		if (this.inflight === flight) this.dropInflight();
		return false;
	}

	private dropInflight(): void {
		this.inflight?.abort.abort();
		this.inflight = undefined;
		this.clearStatus();
	}

	/**
	 * At a swap point: whether the swap waits for a catch-up (started here if due), so that only about
	 * `keepRecentTokens` stay verbatim. Never past `swapTokens + defer`: then the held summary goes in
	 * as it is and the catch-up in flight is dropped.
	 */
	private deferSwap(ctx: CompactionContext, s: CompactionSettings, tokens: number): boolean {
		if (tokens >= s.swapTokens + catchUpWindow(s).defer) return false;
		this.maybeCatchUp(ctx, s);
		return this.inflight?.catchUp === true;
	}

	/**
	 * At the swap point, fold what arrived since the held summary's cut into it (a summary of that
	 * part merged with the held one), so the swap keeps only about `keepRecentTokens` verbatim. Once
	 * per cycle; the thread keeps working meanwhile.
	 */
	private maybeCatchUp(ctx: CompactionContext, s: CompactionSettings): void {
		const held = this.held;
		if (this.disposed || !held || this.inflight || this.catchUpTried || this.failures >= s.maxFailures) return;
		const minimum = Math.max(1, catchUpWindow(s).slack);
		const plan = planCatchUp(this.projection(ctx), held, s.keepRecentTokens, minimum);
		if (!plan) return;
		this.catchUpTried = true;
		this.startSummary(ctx, s, plan, true);
	}

	private async swapDraft(ctx: CompactionContext, tokens: number): Promise<BoundaryDraft> {
		const held = this.held!;
		const summary = await this.finalSummary(held, ctx);
		const details: HelmCompactionDetails = {
			helm: { model: held.model, summarisedAt: held.createdAt, path: "boundary" },
		};
		const draft: BoundaryDraft = { type: "compaction", summary, firstKeptEntryId: held.cutEntryId, details };
		if (held.usage !== undefined) draft.usage = held.usage;
		this.log(`compaction: swapping in the held summary at ${tokens} tokens (kept from ${held.cutEntryId})`);
		// Pi fires no session_compact for boundary drafts: reset and re-inject here.
		this.reset();
		this.deps.onCompacted?.({ byHelm: true });
		return draft;
	}

	/**
	 * The held summary with the user's latest request quoted verbatim (agents) and a fresh Helm state
	 * block (the one from summary time if helmd is away).
	 */
	private async finalSummary(held: HeldSummary, ctx: CompactionContext): Promise<string> {
		let block = held.stateBlock;
		if (this.deps.stateBlock) {
			try {
				const fresh = await withTimeout(this.deps.stateBlock(), this.deps.stateBlockTimeoutMs ?? 3000);
				if (fresh !== undefined) block = fresh;
			} catch {
				// keep the one from summary time
			}
		}
		return finishSummary(
			held.summary,
			recallNote(this.deps.role, this.deps.historyThreadId),
			block,
			this.requestBlock(held, ctx),
		);
	}

	/** Agents: the block quoting the user's open (or latest) request; undefined for other roles. */
	private requestBlock(held: HeldSummary, ctx: CompactionContext): string | undefined {
		if (this.deps.role !== "agent") return undefined;
		try {
			const projected = this.projection(ctx);
			const options: Parameters<typeof quotedRequests>[1] = { cutEntryId: held.cutEntryId };
			if (this.deps.historyThreadId) options.historyThreadId = this.deps.historyThreadId;
			const previous = baseCompaction(projected)?.summary;
			if (previous) options.previous = previous;
			return formatRequestBlock(quotedRequests(projected, options));
		} catch (error) {
			this.log(`compaction: could not quote the user's request: ${String(error)}`);
			return undefined;
		}
	}

	/**
	 * Helm's settings with `keepRecentTokens` raised to Pi's own when Pi keeps more: Pi prepares its
	 * cut with its keep before `session_before_compact` runs and refuses when that keeps everything,
	 * so a held cut under Pi's keep could not be applied while idle.
	 */
	private async settings(ctx: CompactionContext): Promise<CompactionSettings> {
		const s = await this.deps.settings();
		const piKeep = this.deps.piKeepRecentTokens?.(ctx);
		return piKeep !== undefined && piKeep > s.keepRecentTokens ? { ...s, keepRecentTokens: piKeep } : s;
	}

	private compactNow(ctx: CompactionContext): void {
		// Pi's compact() would refuse before the hook runs: leave the swap to the next boundary.
		const piKeep = this.deps.piKeepRecentTokens?.(ctx);
		if (piKeep !== undefined && piWouldRefuseCompaction(ctx.sessionManager.getBranch(), this.projection(ctx), piKeep)) {
			this.log(`compaction: Pi would refuse to compact under its keep (${piKeep}); swapping at the next boundary`);
			return;
		}
		this.swapAsked = true;
		try {
			ctx.compact({
				onError: (error) => {
					this.swapAsked = false;
					this.log(`compaction: applying the held summary failed: ${error.message}`);
				},
			});
		} catch (error) {
			this.swapAsked = false;
			this.log(`compaction: could not start compaction: ${String(error)}`);
		}
	}

	/** Start a background summary unless one is held, running, or failed too often. */
	private maybeStart(ctx: CompactionContext, s: CompactionSettings): void {
		if (this.disposed || this.held || this.inflight || this.failures >= s.maxFailures) return;
		const projected = this.projection(ctx);
		const minimum = Math.min(10_000, Math.floor(s.startTokens / 4));
		const plan = planSummary(projected, s.keepRecentTokens, minimum);
		if (!plan) return;
		this.startSummary(ctx, s, plan, false);
	}

	private startSummary(ctx: CompactionContext, s: CompactionSettings, plan: SummaryPlan, catchUp: boolean): void {
		const abort = new AbortController();
		const request: SummaryRequest = {
			role: this.deps.role,
			model: s.model,
			messages: plan.messages,
			entryIds: plan.entryIds,
			signal: abort.signal,
		};
		if (this.deps.historyThreadId) request.historyThreadId = this.deps.historyThreadId;
		if (plan.previousSummary) request.previousSummary = stripHelmBlocks(plan.previousSummary);
		const what = catchUp ? "catch-up" : "background summary";
		this.log(
			`compaction: ${what} of ~${plan.summarisedTokens} tokens started (keeping ~${plan.keptTokens} from ${plan.cutEntryId})`,
		);
		this.setStatus(ctx, ACTIVITY_SUMMARISING);
		const startedState = this.deps.stateBlock
			? withTimeout(this.deps.stateBlock(), this.deps.stateBlockTimeoutMs ?? 3000).catch(() => undefined)
			: Promise.resolve(undefined);
		const flight: InFlight = {
			abort,
			cutEntryId: plan.cutEntryId,
			baseId: plan.baseId,
			catchUp,
			startedAt: this.now(),
			promise: Promise.resolve(),
		};
		// A call that never settles (a stalled stream) would hold `inflight` for the life of the process
		// and block every later summary and the fallback: give up after the timeout, as a failure.
		const timeoutMs = this.deps.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
				abort.abort();
			}, timeoutMs);
			timer.unref?.();
		});
		timedOut.catch(() => undefined);
		flight.promise = (async () => {
			try {
				const result = await Promise.race([this.deps.summarize(request, ctx), timedOut]);
				if (abort.signal.aborted || this.inflight !== flight) return;
				if (!result.summary.trim()) throw new Error("empty summary");
				const stateBlock = await startedState;
				// A catch-up replaces the summary it built on; that one's usage is kept when it was never
				// saved as its own entry (the usage ledger counts each saved summary once).
				const usage = catchUp && this.unsaved && this.held ? addUsage(this.held.usage, result.usage) : result.usage;
				this.held = {
					summary: result.summary.trim(),
					cutEntryId: plan.cutEntryId,
					baseId: plan.baseId,
					model: result.model,
					createdAt: new Date(this.now()).toISOString(),
					...(usage === undefined ? {} : { usage }),
					...(stateBlock ? { stateBlock } : {}),
				};
				this.unsaved = true;
				this.log(`compaction: ${what} ready (${result.model})`);
			} catch (error) {
				if (this.inflight !== flight) return;
				const timeout = error instanceof Error && error.message.startsWith("timed out after");
				if (!timeout && isAbort(error, abort.signal)) return;
				this.failures++;
				this.log(
					`compaction: ${what} failed (${this.failures}/${s.maxFailures}): ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				clearTimeout(timer);
				if (this.inflight === flight) {
					this.inflight = undefined;
					this.clearStatus();
					void this.afterSummary();
				}
			}
		})();
		this.inflight = flight;
	}

	/** A summary finished: when idle, save it and apply it if due. */
	private async afterSummary(): Promise<void> {
		const ctx = this.lastCtx;
		if (!ctx || this.disposed) return;
		let idle = false;
		try {
			idle = ctx.isIdle();
		} catch {
			return; // stale context
		}
		if (!idle) return; // the next boundary saves and swaps
		this.saveNow();
		const s = await this.settings(ctx);
		const tokens = this.tokens(ctx);
		if (!s.enabled || tokens === undefined || tokens < s.swapTokens || !this.held || !this.grown(tokens, s)) return;
		if (this.check(ctx, s).ok && !this.deferSwap(ctx, s, tokens)) this.compactNow(ctx);
	}

	private heldData(): HeldSummary | undefined {
		return this.held ? { ...this.held } : undefined;
	}

	/** The held summary as a boundary draft, once. */
	private saveDraft(): BoundaryDraft[] {
		const data = this.unsaved ? this.heldData() : undefined;
		if (!data) return [];
		this.unsaved = false;
		return [{ type: "custom", customType: HELD_ENTRY_TYPE, data }];
	}

	/** The held summary appended now (idle only). */
	private saveNow(): void {
		const data = this.unsaved ? this.heldData() : undefined;
		if (!data) return;
		this.unsaved = false;
		try {
			this.deps.appendEntry(HELD_ENTRY_TYPE, data);
		} catch (error) {
			this.log(`compaction: could not save the held summary: ${String(error)}`);
		}
	}

	private setStatus(ctx: CompactionContext, text: string | undefined): void {
		try {
			if (ctx.hasUI) ctx.ui.setStatus(COMPACTION_STATUS_KEY, text);
		} catch {
			// stale context
		}
	}

	private clearStatus(): void {
		if (this.lastCtx) this.setStatus(this.lastCtx, undefined);
	}
}

/** Estimated tokens of the projection (for logs and tests). */
export function projectedTokens(ctx: CompactionContext): number {
	return estimateEntriesTokens(ctx.sessionManager.buildSessionProjection().entries);
}
