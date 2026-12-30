/**
 * helmd plugin: each agent's work log and rolling "Recent work" summary (docs/DESIGN.md
 * "Recent work"), and the methods `work.recent` and `work.summarize`.
 *
 * - **Log.** Every published event that is work (`log.ts`) is appended to
 *   `agents/<id>/work/log.jsonl`. No model call. An agent without a log file is backfilled at
 *   start from what `events.jsonl` still holds.
 * - **Summary.** When an agent's turn ends (`agent.reply`) and the log has entries newer than
 *   the summary, a cheap model (`recentWork.model`, default `compaction.model`) folds them into
 *   `agents/<id>/work/summary.json`, at most once per `recentWork.minIntervalMinutes` per
 *   agent (a turn inside the interval schedules one run at its end). `work.summarize` runs one
 *   now; `work.recent` on an agent with a backlog and no summary yet starts one (within the
 *   interval). Each run publishes `work.changed` and rewrites the Drive's `RECENT.md`.
 */

import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatModelRef } from "../../protocol/config.ts";
import { ENV } from "../../protocol/env.ts";
import { forbidden, invalidParams, notFound } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { Agent } from "../../protocol/model.ts";
import { isNetworkError, networkErrorLine } from "../../protocol/network.ts";
import { formatLocalTime } from "../../protocol/time.ts";
import {
	formatWorkSummary,
	type WorkContext,
	type WorkEntry,
	type WorkLogEntry,
	type WorkRecentResult,
	type WorkSummarizeResult,
	type WorkSummary,
} from "../../protocol/work.ts";
import { ensureDir, readJson, writeFileAtomic, writeJsonAtomic } from "../../store/fs.ts";
import { readMachine } from "../../store/machine.ts";
import { agentPaths } from "../../store/paths.ts";
import { profileChildEnv } from "../../store/profiles.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import type { HandlerContext } from "../registry.ts";
import { profileHasLogin, SideModelFallback } from "../side-models.ts";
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

interface AgentWork {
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
	private readonly agents = new Map<string, AgentWork>();
	private readonly extractor: WorkLogExtractor;
	private readonly abort = new AbortController();
	private readonly fallback: SideModelFallback;
	private closed = false;

	constructor(ctx: DaemonContext, options: WorkPluginOptions) {
		this.ctx = ctx;
		this.now = options.now ?? Date.now;
		this.runner = options.runner;
		this.fallback = new SideModelFallback({ warn: (m) => ctx.log.warn(m), now: this.now });
		this.extractor = new WorkLogExtractor((id) => ctx.store.getThread(id));
	}

	/** Backfill the agents that have no log yet, then seed the live extractor. */
	start(): void {
		// An agent another machine holds (or nobody holds, on a shared home) keeps the log its holder writes.
		const missing = this.ctx.store
			.listAgents()
			.filter((c) => actsHere(this.ctx, c.id) && !this.state(c.id).log.exists());
		if (missing.length > 0) this.backfill(new Set(missing.map((c) => c.id)));
		for (const c of this.ctx.store.listAgents()) this.extractor.seedDigest(c.id, this.ctx.store.getDigest(c.id));
		this.extractor.seedTasks(this.ctx.store.listTasks());
	}

	private backfill(ids: Set<string>): void {
		const extractor = new WorkLogExtractor((id) => this.ctx.store.getThread(id));
		const found = new Map<string, WorkLogEntry[]>();
		for (const event of this.ctx.events.readSince(0)) {
			if (!event.agentId || !ids.has(event.agentId)) continue;
			const got = extractor.extract(event);
			if (!got) continue;
			const list = found.get(got.agentId) ?? [];
			list.push(...got.entries);
			found.set(got.agentId, list);
		}
		for (const id of ids) {
			const entries = found.get(id) ?? [];
			this.state(id).log.replace(entries);
			if (entries.length > 0)
				this.ctx.log.info(`recent work: backfilled ${entries.length} log entries of ${id} from ${entries[0]?.time}`);
		}
	}

	/** This machine's id (machine.json), for machine-unique work-log ids; none before helmd wrote it. */
	private machineId(): string | undefined {
		try {
			return readMachine(this.ctx.paths.machine)?.id;
		} catch {
			return undefined;
		}
	}

	private state(agentId: string): AgentWork {
		let s = this.agents.get(agentId);
		if (!s) {
			const summary = readJson<WorkSummary>(agentPaths(this.ctx.paths, agentId).workSummary);
			s = {
				log: new WorkLog(this.ctx.paths, agentId, { machineId: this.machineId() }),
				summary,
				lastAttempt: summary ? Date.parse(summary.updatedAt) || 0 : 0,
			};
			this.agents.set(agentId, s);
		}
		return s;
	}

	onEvent(event: HelmEvent): void {
		if (this.closed) return;
		if (event.type === "network.changed") {
			if (event.network.state === "online") this.afterOffline();
			return;
		}
		if (event.type === "agent.changed" && event.change === "deleted") {
			const s = this.agents.get(event.agentId);
			if (s?.timer) clearTimeout(s.timer);
			this.agents.delete(event.agentId);
			return;
		}
		const got = this.extractor.extract(event);
		if (event.agentId && !actsHere(this.ctx, event.agentId)) return; // its holder's log (shared home)
		if (got && this.ctx.store.getAgent(got.agentId)) {
			try {
				this.state(got.agentId).log.append(got.entries);
			} catch (error) {
				this.ctx.log.error(`recent work: logging for ${got.agentId} failed`, error);
			}
		}
		if (event.type === "agent.reply") this.trigger(event.agentId, false);
		// A status in RECENT.md may have changed with the facts (a thread archived, an item answered).
		if ((event.type === "thread.archived" || event.type === "digest.changed") && event.agentId) {
			if (this.ctx.store.getAgent(event.agentId)) this.writeRecentMd(event.agentId, this.state(event.agentId));
		}
	}

	/** Log entries not folded into the summary yet. */
	pending(agentId: string): WorkLogEntry[] {
		const s = this.state(agentId);
		return s.log.since(s.summary?.throughSeq ?? 0);
	}

	/**
	 * Start a summary when there is something new. Without `force`, at most once per interval: a
	 * call inside it schedules one run at its end.
	 */
	trigger(agentId: string, force: boolean): WorkSummarizeResult {
		const config = this.ctx.config().recentWork;
		if (!config.enabled) return { started: false, reason: "recentWork.enabled is false" };
		if (!actsHere(this.ctx, agentId))
			return { started: false, reason: "another machine runs this agent (or nobody holds its lease yet)" };
		const s = this.state(agentId);
		if (s.running) return { started: true };
		if (this.pending(agentId).length === 0 && !needsRecap(s))
			return { started: false, reason: "nothing new since the last summary" };
		const wait = s.lastAttempt + config.minIntervalMinutes * 60_000 - this.now();
		if (!force && wait > 0) {
			if (!s.timer) {
				s.timer = setTimeout(() => {
					s.timer = undefined;
					this.trigger(agentId, false);
				}, wait);
				s.timer.unref();
			}
			return { started: false, reason: `next summary in ${Math.ceil(wait / 60_000)} min` };
		}
		if (s.timer) clearTimeout(s.timer);
		s.timer = undefined;
		s.lastAttempt = this.now();
		s.running = this.run(agentId, s).finally(() => {
			s.running = undefined;
		});
		return { started: true };
	}

	/** The network is back: summaries that failed on it run again. */
	private afterOffline(): void {
		for (const [agentId, s] of this.agents) {
			if (!s.offline) continue;
			s.offline = false;
			this.trigger(agentId, true);
		}
	}

	/** Wait for a running summary (tests). */
	async idle(agentId: string): Promise<void> {
		await this.agents.get(agentId)?.running;
	}

	private async run(agentId: string, s: AgentWork): Promise<void> {
		const config = this.ctx.config();
		const model = config.recentWork.model || config.compaction.model;
		const setting = config.recentWork.model ? "recentWork.model" : "compaction.model";
		let used = model;
		const agent = this.ctx.store.getAgent(agentId);
		let env: Record<string, string> = {};
		try {
			env = profileChildEnv(this.ctx.paths, agent?.profile);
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
		const sessions = agentPaths(this.ctx.paths, agentId).workSessions;
		pruneSessions(sessions, this.now());
		const byId = new Map(s.log.all().map((e) => [e.id, e]));
		const list = batches(this.pending(agentId));
		// A summary from before recaps existed, with nothing new: one call writes its recap.
		if (list.length === 0 && needsRecap(s)) list.push([]);
		for (const batch of list) {
			if (this.closed) return;
			const throughSeq = batch[batch.length - 1]?.seq ?? s.summary?.throughSeq;
			if (throughSeq === undefined) continue;
			try {
				// The model sees statuses as the facts have them now (an archived thread is not in progress).
				const prompt = buildPrompt(
					s.summary && this.checked(agentId, s, structuredClone(s.summary)),
					batch,
					config.recentWork.maxEntries,
				);
				const sessionFile = join(sessions, `${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}.jsonl`);
				// No borrowing: without a login for the model, the agent's own model on the same profile.
				const answer = await this.fallback.run(
					setting,
					agent?.profile ?? "main",
					model,
					[agent && formatModelRef(agent.model)],
					(m) => {
						used = m;
						return runner({ system: SUMMARY_SYSTEM_PROMPT, prompt, model: m, env, sessionFile }, this.abort.signal);
					},
					profileHasLogin(this.ctx, agent?.profile),
				);
				if (this.closed) return;
				const next = applyReply(s.summary, answer.text, {
					agentId,
					maxEntries: config.recentWork.maxEntries,
					log: byId,
					throughSeq,
					now: new Date(this.now()).toISOString(),
				});
				next.model = used;
				next.lastCostUsd = answer.costUsd;
				next.totalCostUsd = (s.summary?.totalCostUsd ?? 0) + answer.costUsd;
				this.save(agentId, s, next);
				s.lastError = undefined;
				s.offline = false;
			} catch (error) {
				if (isNetworkError(error)) {
					// Quietly: no lastError for the app; the summary runs again when the network is back.
					s.offline = true;
					void this.ctx.network.report(errorMessage(error));
					this.ctx.log.info(`recent work: summary of ${agentId} waits for the network: ${networkErrorLine(error)}`);
					return;
				}
				// The hint names the setting, so only when its own model failed.
				s.lastError = used === model ? withModelHint(errorMessage(error), model, setting) : errorMessage(error);
				this.ctx.log.warn(`recent work: summary of ${agentId} failed: ${s.lastError}`);
				return;
			}
		}
	}

	private save(agentId: string, s: AgentWork, summary: WorkSummary): void {
		const paths = agentPaths(this.ctx.paths, agentId);
		if (!this.ctx.store.getAgent(agentId)) return;
		ensureDir(paths.workDir);
		writeJsonAtomic(paths.workSummary, summary);
		s.summary = summary;
		this.writeRecentMd(agentId, s);
		this.ctx.publish({
			type: "work.changed",
			agentId,
			updatedAt: summary.updatedAt,
			entries: summary.entries.length,
		});
	}

	/** The agent's memory copy, statuses checked against the facts of now. */
	private writeRecentMd(agentId: string, s: AgentWork): void {
		if (!s.summary) return;
		const paths = agentPaths(this.ctx.paths, agentId);
		const summary = this.checked(agentId, s, structuredClone(s.summary));
		try {
			const name = this.ctx.store.getAgent(agentId)?.name ?? agentId;
			ensureDir(paths.drive);
			const note = `Written by Helm from your work log (${formatLocalTime(summary.updatedAt)}). Do not edit.`;
			writeFileAtomic(
				paths.recentMd,
				formatWorkSummary({ summary, pending: 0, running: false }, { title: `Recent work: ${name}`, note }),
			);
		} catch (error) {
			this.ctx.log.warn(`recent work: writing RECENT.md of ${agentId} failed: ${errorMessage(error)}`);
		}
	}

	/** Statuses from facts (threads, open needs-you items) rather than the model's last words. */
	private checked(agentId: string, s: AgentWork, summary: WorkSummary): WorkSummary {
		const byId = new Map(s.log.all().map((e) => [e.id, e]));
		const facts: WorkFacts = {
			thread: (id) => {
				const t = this.ctx.store.getThread(id);
				return t ? { state: t.state, queued: (t.queuedSince ?? t.worktreePending) !== undefined } : undefined;
			},
			openNeedsYou: this.ctx.store.getDigest(agentId).needsYou,
		};
		summary.entries = summary.entries.map((e) => checkStatus(e, byId, facts));
		return summary;
	}

	recent(agentId: string, withContext: boolean): WorkRecentResult {
		const s = this.state(agentId);
		const pending = this.pending(agentId).length;
		// Someone is looking at an agent whose backlog was never summarised (a backfill), or whose
		// summary predates the recap: start one (within the interval).
		if (((!s.summary && pending > 0) || needsRecap(s)) && !s.running) this.trigger(agentId, false);
		const result: WorkRecentResult = { pending, running: s.running !== undefined };
		if (s.lastError) result.lastError = s.lastError;
		if (s.summary) {
			const summary = this.checked(agentId, s, structuredClone(s.summary));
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

	/** Spend of the entry's threads (their whole usage, from the thread records). */
	private costOf(entry: WorkEntry): number | undefined {
		let total = 0;
		let any = false;
		for (const id of entry.sources.threadIds) {
			const thread = this.ctx.store.getThread(id);
			if (thread?.role !== "thread") continue;
			total += thread.usage.costUsd;
			any = true;
		}
		return any ? total : undefined;
	}

	close(): void {
		this.closed = true;
		this.abort.abort();
		for (const s of this.agents.values()) if (s.timer) clearTimeout(s.timer);
	}
}

/** A summary written before recaps existed (it gets one on the next run, even with nothing new). */
function needsRecap(s: AgentWork): boolean {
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
		briefs: items.filter((e) => e.kind === "thread_start"),
		decisions: items.filter((e) => e.kind === "needs_you" || e.kind === "resolved"),
	};
	const latest = [...items]
		.reverse()
		.find((e) => e.kind === "thread_report" || e.kind === "reply" || e.kind === "done");
	if (latest) context.latest = latest;
	return context;
}

/** The agent a call may read: its own for an agent connection, any for the user's clients. */
function readableAgent(ctx: DaemonContext, h: HandlerContext, agentId: string | undefined): Agent {
	if (agentId !== undefined && typeof agentId !== "string") throw invalidParams("agentId must be a string");
	if (h.conn.role === "thread") throw forbidden("threads may not read an agent's recent work");
	if (h.conn.role === "agent") {
		if (agentId !== undefined && agentId !== h.conn.agentId)
			throw forbidden("an agent may only read its own recent work");
		agentId = h.conn.agentId;
	}
	if (!agentId) throw invalidParams("agentId is required");
	const agent = ctx.store.getAgent(agentId);
	if (!agent) throw notFound(`agent ${agentId}`);
	return agent;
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
			const agent = readableAgent(ctx, h, p.agentId);
			return work.recent(agent.id, p.context === true);
		});
		ctx.handlers.register("work.summarize", (params, h) => {
			const agent = readableAgent(ctx, h, params?.agentId);
			return work.trigger(agent.id, true);
		});
		options.onReady?.(work);
		return () => {
			off();
			work.close();
		};
	};
}

export const defaultWorkPlugin: DaemonPlugin = workPlugin();
