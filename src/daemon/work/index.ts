/**
 * helmd plugin: each captain's work log and rolling "Recent work" summary (docs/DESIGN.md
 * "Recent work"), and the methods `work.recent` and `work.summarize`.
 *
 * - **Log.** Every published event that is work (`log.ts`) is appended to
 *   `captains/<id>/work/log.jsonl`. No model call. A captain without a log file is backfilled at
 *   start from what `events.jsonl` still holds.
 * - **Summary.** When a captain's turn ends (`captain.reply`) and the log has entries newer than
 *   the summary, a cheap model (`recentWork.model`, default `compaction.model`) folds them into
 *   `captains/<id>/work/summary.json`, at most once per `recentWork.minIntervalMinutes` per
 *   captain (a turn inside the interval schedules one run at its end). `work.summarize` runs one
 *   now; `work.recent` on a captain with a backlog and no summary yet starts one (within the
 *   interval). Each run publishes `work.changed` and rewrites the Drive's `RECENT.md`.
 */

import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ENV } from "../../protocol/env.ts";
import { forbidden, invalidParams, notFound } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { Captain } from "../../protocol/model.ts";
import { isNetworkError, networkErrorLine } from "../../protocol/network.ts";
import {
	formatWorkSummary,
	type WorkContext,
	type WorkEntry,
	type WorkLogEntry,
	type WorkRecentResult,
	type WorkSummarizeResult,
	type WorkSummary,
} from "../../protocol/work.ts";
import { profileChildEnv } from "../../store/profiles.ts";
import { ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../../store/fs.ts";
import { captainPaths } from "../../store/paths.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import { errorMessage } from "../supervisor/util.ts";
import { WorkLog, WorkLogExtractor } from "./log.ts";
import { checkStatus, type WorkFacts } from "./status.ts";
import {
	applyReply,
	batches,
	buildPrompt,
	type ModelRunner,
	piModelRunner,
	SUMMARY_SYSTEM_PROMPT,
	withModelHint,
} from "./summarize.ts";

export { WorkLog, WorkLogExtractor } from "./log.ts";

export interface WorkPluginOptions {
	/** Runs the summary prompt. Default: a short-lived Pi child from `ctx.piChildFactory`. */
	runner?: ModelRunner;
	/** Clock (tests). */
	now?: () => number;
	/** Receives the controller (tests). */
	onReady?: (work: RecentWork) => void;
}

interface CaptainWork {
	log: WorkLog;
	summary: WorkSummary | undefined;
	running?: Promise<void>;
	/** When the last run started (ms), successful or not. */
	lastAttempt: number;
	timer?: NodeJS.Timeout;
	lastError?: string;
	/** The last run failed on a network error: it runs again when the network is back. */
	offline?: boolean;
}

/** The plugin's state, exported for tests. */
export class RecentWork {
	private readonly ctx: DaemonContext;
	private readonly runner: ModelRunner | undefined;
	private readonly now: () => number;
	private readonly captains = new Map<string, CaptainWork>();
	private readonly extractor: WorkLogExtractor;
	private readonly abort = new AbortController();
	private closed = false;

	constructor(ctx: DaemonContext, options: WorkPluginOptions) {
		this.ctx = ctx;
		this.now = options.now ?? Date.now;
		this.runner = options.runner;
		this.extractor = new WorkLogExtractor((id) => ctx.store.getThread(id));
	}

	/** Backfill the captains that have no log yet, then seed the live extractor. */
	start(): void {
		const missing = this.ctx.store.listCaptains().filter((c) => !this.state(c.id).log.exists());
		if (missing.length > 0) this.backfill(new Set(missing.map((c) => c.id)));
		for (const c of this.ctx.store.listCaptains()) this.extractor.seedDigest(c.id, this.ctx.store.getDigest(c.id));
		this.extractor.seedTasks(this.ctx.store.listTasks());
	}

	private backfill(ids: Set<string>): void {
		const extractor = new WorkLogExtractor((id) => this.ctx.store.getThread(id));
		const found = new Map<string, WorkLogEntry[]>();
		for (const event of this.ctx.events.readSince(0)) {
			if (!event.captainId || !ids.has(event.captainId)) continue;
			const got = extractor.extract(event);
			if (!got) continue;
			const list = found.get(got.captainId) ?? [];
			list.push(...got.entries);
			found.set(got.captainId, list);
		}
		for (const id of ids) {
			const entries = found.get(id) ?? [];
			this.state(id).log.replace(entries);
			if (entries.length > 0)
				this.ctx.log.info(`recent work: backfilled ${entries.length} log entries of ${id} from ${entries[0]?.time}`);
		}
	}

	private state(captainId: string): CaptainWork {
		let s = this.captains.get(captainId);
		if (!s) {
			const summary = readJson<WorkSummary>(captainPaths(this.ctx.paths, captainId).workSummary);
			s = {
				log: new WorkLog(this.ctx.paths, captainId),
				summary,
				lastAttempt: summary ? Date.parse(summary.updatedAt) || 0 : 0,
			};
			this.captains.set(captainId, s);
		}
		return s;
	}

	onEvent(event: HelmEvent): void {
		if (this.closed) return;
		if (event.type === "network.changed") {
			if (event.network.state === "online") this.afterOffline();
			return;
		}
		if (event.type === "captain.changed" && event.change === "deleted") {
			const s = this.captains.get(event.captainId);
			if (s?.timer) clearTimeout(s.timer);
			this.captains.delete(event.captainId);
			return;
		}
		const got = this.extractor.extract(event);
		if (got && this.ctx.store.getCaptain(got.captainId)) {
			try {
				this.state(got.captainId).log.append(got.entries);
			} catch (error) {
				this.ctx.log.error(`recent work: logging for ${got.captainId} failed`, error);
			}
		}
		if (event.type === "captain.reply") this.trigger(event.captainId, false);
		// A status in RECENT.md may have changed with the facts (a thread archived, an item answered).
		if ((event.type === "thread.archived" || event.type === "digest.changed") && event.captainId) {
			if (this.ctx.store.getCaptain(event.captainId)) this.writeRecentMd(event.captainId, this.state(event.captainId));
		}
	}

	/** Log entries not folded into the summary yet. */
	pending(captainId: string): WorkLogEntry[] {
		const s = this.state(captainId);
		return s.log.since(s.summary?.throughSeq ?? 0);
	}

	/**
	 * Start a summary when there is something new. Without `force`, at most once per interval: a
	 * call inside it schedules one run at its end.
	 */
	trigger(captainId: string, force: boolean): WorkSummarizeResult {
		const config = this.ctx.config().recentWork;
		if (!config.enabled) return { started: false, reason: "recentWork.enabled is false" };
		const s = this.state(captainId);
		if (s.running) return { started: true };
		if (this.pending(captainId).length === 0 && !needsRecap(s))
			return { started: false, reason: "nothing new since the last summary" };
		const wait = s.lastAttempt + config.minIntervalMinutes * 60_000 - this.now();
		if (!force && wait > 0) {
			if (!s.timer) {
				s.timer = setTimeout(() => {
					s.timer = undefined;
					this.trigger(captainId, false);
				}, wait);
				s.timer.unref();
			}
			return { started: false, reason: `next summary in ${Math.ceil(wait / 60_000)} min` };
		}
		if (s.timer) clearTimeout(s.timer);
		s.timer = undefined;
		s.lastAttempt = this.now();
		s.running = this.run(captainId, s).finally(() => {
			s.running = undefined;
		});
		return { started: true };
	}

	/** The network is back: summaries that failed on it run again. */
	private afterOffline(): void {
		for (const [captainId, s] of this.captains) {
			if (!s.offline) continue;
			s.offline = false;
			this.trigger(captainId, true);
		}
	}

	/** Wait for a running summary (tests). */
	async idle(captainId: string): Promise<void> {
		await this.captains.get(captainId)?.running;
	}

	private async run(captainId: string, s: CaptainWork): Promise<void> {
		const config = this.ctx.config();
		const model = config.recentWork.model || config.compaction.model;
		const captain = this.ctx.store.getCaptain(captainId);
		let env: Record<string, string> = {};
		try {
			env = profileChildEnv(this.ctx.paths, captain?.profile);
		} catch (error) {
			s.lastError = `profile: ${errorMessage(error)}`;
			return;
		}
		const piBin = process.env[ENV.piBin];
		const runner =
			this.runner ??
			piModelRunner(this.ctx.piChildFactory, {
				command: piBin && piBin.length > 0 ? piBin : config.pi.command,
				extraArgs: [...config.pi.extraArgs],
			});
		const sessions = captainPaths(this.ctx.paths, captainId).workSessions;
		pruneSessions(sessions, this.now());
		const byId = new Map(s.log.all().map((e) => [e.id, e]));
		const list = batches(this.pending(captainId));
		// A summary from before recaps existed, with nothing new: one call writes its recap.
		if (list.length === 0 && needsRecap(s)) list.push([]);
		for (const batch of list) {
			if (this.closed) return;
			const throughSeq = batch[batch.length - 1]?.seq ?? s.summary?.throughSeq;
			if (throughSeq === undefined) continue;
			try {
				const answer = await runner(
					{
						system: SUMMARY_SYSTEM_PROMPT,
						// The model sees statuses as the facts have them now (an archived thread is not in progress).
						prompt: buildPrompt(
							s.summary && this.checked(captainId, s, structuredClone(s.summary)),
							batch,
							config.recentWork.maxEntries,
						),
						model,
						env,
						sessionFile: join(sessions, `${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}.jsonl`),
					},
					this.abort.signal,
				);
				if (this.closed) return;
				const next = applyReply(s.summary, answer.text, {
					captainId,
					maxEntries: config.recentWork.maxEntries,
					log: byId,
					throughSeq,
					now: new Date(this.now()).toISOString(),
				});
				next.model = model;
				next.lastCostUsd = answer.costUsd;
				next.totalCostUsd = (s.summary?.totalCostUsd ?? 0) + answer.costUsd;
				this.save(captainId, s, next);
				s.lastError = undefined;
				s.offline = false;
			} catch (error) {
				if (isNetworkError(error)) {
					// Quietly: no lastError for the app; the summary runs again when the network is back.
					s.offline = true;
					void this.ctx.network.report(errorMessage(error));
					this.ctx.log.info(`recent work: summary of ${captainId} waits for the network: ${networkErrorLine(error)}`);
					return;
				}
				s.lastError = withModelHint(
					errorMessage(error),
					model,
					config.recentWork.model ? "recentWork.model" : "compaction.model",
				);
				this.ctx.log.warn(`recent work: summary of ${captainId} failed: ${s.lastError}`);
				return;
			}
		}
	}

	private save(captainId: string, s: CaptainWork, summary: WorkSummary): void {
		const paths = captainPaths(this.ctx.paths, captainId);
		if (!this.ctx.store.getCaptain(captainId)) return;
		ensureDir(paths.workDir);
		writeJsonAtomic(paths.workSummary, summary);
		s.summary = summary;
		this.writeRecentMd(captainId, s);
		this.ctx.publish({
			type: "work.changed",
			captainId,
			updatedAt: summary.updatedAt,
			entries: summary.entries.length,
		});
	}

	/** The captain's memory copy, statuses checked against the facts of now. */
	private writeRecentMd(captainId: string, s: CaptainWork): void {
		if (!s.summary) return;
		const paths = captainPaths(this.ctx.paths, captainId);
		const summary = this.checked(captainId, s, structuredClone(s.summary));
		try {
			const name = this.ctx.store.getCaptain(captainId)?.name ?? captainId;
			ensureDir(paths.drive);
			const note = `Written by Helm from your work log (${summary.updatedAt.slice(0, 16).replace("T", " ")} UTC). Do not edit.`;
			writeFileAtomic(
				paths.recentMd,
				formatWorkSummary({ summary, pending: 0, running: false }, { title: `Recent work: ${name}`, note }),
			);
		} catch (error) {
			this.ctx.log.warn(`recent work: writing RECENT.md of ${captainId} failed: ${errorMessage(error)}`);
		}
	}

	/** Statuses from facts (threads, open needs-you items) rather than the model's last words. */
	private checked(captainId: string, s: CaptainWork, summary: WorkSummary): WorkSummary {
		const byId = new Map(s.log.all().map((e) => [e.id, e]));
		const facts: WorkFacts = {
			thread: (id) => {
				const t = this.ctx.store.getThread(id);
				return t ? { state: t.state, queued: t.queuedSince !== undefined } : undefined;
			},
			openNeedsYou: this.ctx.store.getDigest(captainId).needsYou,
		};
		summary.entries = summary.entries.map((e) => checkStatus(e, byId, facts));
		return summary;
	}

	recent(captainId: string, withContext: boolean): WorkRecentResult {
		const s = this.state(captainId);
		const pending = this.pending(captainId).length;
		// Someone is looking at a captain whose backlog was never summarised (a backfill), or whose
		// summary predates the recap: start one (within the interval).
		if (((!s.summary && pending > 0) || needsRecap(s)) && !s.running) this.trigger(captainId, false);
		const result: WorkRecentResult = { pending, running: s.running !== undefined };
		if (s.lastError) result.lastError = s.lastError;
		if (s.summary) {
			const summary = this.checked(captainId, s, structuredClone(s.summary));
			if (withContext) {
				const byId = new Map(s.log.all().map((e) => [e.id, e]));
				for (const entry of summary.entries) entry.context = contextOf(entry, byId);
			}
			for (const entry of summary.entries) {
				const cost = this.costOf(entry);
				if (cost !== undefined) entry.costUsd = cost;
			}
			result.summary = summary;
		}
		return result;
	}

	/** Spend of the entry's crew threads (their whole usage, from the thread records). */
	private costOf(entry: WorkEntry): number | undefined {
		let total = 0;
		let any = false;
		for (const id of entry.sources.threadIds) {
			const thread = this.ctx.store.getThread(id);
			if (thread?.role !== "crew") continue;
			total += thread.usage.costUsd;
			any = true;
		}
		return any ? total : undefined;
	}

	close(): void {
		this.closed = true;
		this.abort.abort();
		for (const s of this.captains.values()) if (s.timer) clearTimeout(s.timer);
	}
}

/** A summary written before recaps existed (it gets one on the next run, even with nothing new). */
function needsRecap(s: CaptainWork): boolean {
	return s.summary !== undefined && !s.summary.recap;
}

/** Summary sessions are kept this long: the usage ledger reads them within minutes, and its rows outlive them. */
export const WORK_SESSION_KEEP_DAYS = 7;

/** Make the sessions directory, and drop summary sessions older than `WORK_SESSION_KEEP_DAYS`. */
function pruneSessions(dir: string, now: number): void {
	ensureDir(dir);
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".jsonl")) continue;
		const path = join(dir, name);
		try {
			if (now - statSync(path).mtimeMs > WORK_SESSION_KEEP_DAYS * 86_400_000) rmSync(path, { force: true });
		} catch {
			// gone already
		}
	}
}

/** The log entries behind a piece of work, for a view to expand. */
export function contextOf(entry: WorkEntry, log: ReadonlyMap<string, WorkLogEntry>): WorkContext {
	const items = entry.sources.logIds
		.map((id) => log.get(id))
		.filter((e): e is WorkLogEntry => e !== undefined)
		.sort((a, b) => a.seq - b.seq);
	const context: WorkContext = {
		asks: items.filter((e) => e.kind === "ask" || e.kind === "answer" || e.kind === "schedule"),
		briefs: items.filter((e) => e.kind === "crew_start"),
		decisions: items.filter((e) => e.kind === "needs_you" || e.kind === "resolved"),
	};
	const latest = [...items].reverse().find((e) => e.kind === "crew_report" || e.kind === "reply" || e.kind === "done");
	if (latest) context.latest = latest;
	return context;
}

/** The captain a call may read: its own for a captain connection, any for the user's clients. */
function readableCaptain(ctx: DaemonContext, h: HandlerContext, captainId: string | undefined): Captain {
	if (captainId !== undefined && typeof captainId !== "string") throw invalidParams("captainId must be a string");
	if (h.conn.role === "crew") throw forbidden("crew threads may not read a captain's recent work");
	if (h.conn.role === "captain") {
		if (captainId !== undefined && captainId !== h.conn.captainId)
			throw forbidden("a captain may only read its own recent work");
		captainId = h.conn.captainId;
	}
	if (!captainId) throw invalidParams("captainId is required");
	const captain = ctx.store.getCaptain(captainId);
	if (!captain) throw notFound(`captain ${captainId}`);
	return captain;
}

export function workPlugin(options: WorkPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const work = new RecentWork(ctx, options);
		try {
			work.start();
		} catch (error) {
			ctx.log.error("recent work: backfill failed", error);
		}
		const off = ctx.onEvent((event) => {
			try {
				work.onEvent(event);
			} catch (error) {
				ctx.log.error("recent work: event handling failed", error);
			}
		});
		ctx.handlers.register("work.recent", (params, h) => {
			const p = params ?? {};
			const captain = readableCaptain(ctx, h, p.captainId);
			return work.recent(captain.id, p.context === true);
		});
		ctx.handlers.register("work.summarize", (params, h) => {
			const captain = readableCaptain(ctx, h, params?.captainId);
			return work.trigger(captain.id, true);
		});
		options.onReady?.(work);
		return () => {
			off();
			work.close();
		};
	};
}

export const defaultWorkPlugin: DaemonPlugin = workPlugin();
