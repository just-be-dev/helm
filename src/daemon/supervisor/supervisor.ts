/**
 * The supervisor's runtime: one ThreadRunner per thread with work, Pi children started through
 * `ctx.piChildFactory`, the three delivery modes, the running-slot limit, idle stop, reports to
 * agents, `agent.reply`, the run watchdog, restart recovery, and shutdown.
 *
 * Invariants:
 * - Every action on one thread's child (start, prompt, abort, stop) runs under that runner's
 *   lock, so they never interleave. Pi events are handled synchronously by a listener that only
 *   records them; follow-up work is queued on the lock.
 * - A thread is `running` only while a run is tracked (`runner.run`) on a live child, or while
 *   helmd shuts down (then the next start marks it `interrupted`). When a child dies, the run
 *   ends with `error`.
 * - A message is never dropped silently: it is in a run, in the inbox (waiting), in `deferred`
 *   (carried to the next run), or in `inflight` (queued in Pi; re-sent after a helmd crash).
 * - No failure of one thread throws out of a listener or timer; errors are logged.
 *
 * Pi behavior this relies on (verified against Pi 1.5.2, and again against 1.8.0, in
 * test/live/pi-rpc-semantics.live.ts): `prompt` with `streamingBehavior` starts a run on an idle
 * session and queues into a running one; raw `steer`/`follow_up` on an idle session only queue (so
 * helmd never uses them); `agent_settled` arrives before the `abort` response; `abort` keeps queued
 * messages, and `clear_queue` returns them. Pi 1.8.0 also queues a second `prompt` that reaches an
 * idle session in the same tick into the first run instead of failing it.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extensionEntryPath } from "../../client/ensure-daemon.ts";
import { cancelDialog } from "../../pi-child/rpc-child.ts";
import type { PiChild, PiChildEvent, PromptImage, SettledRun } from "../../pi-child/types.ts";
import { describeImage, type ImageRef } from "../../protocol/attachments.ts";
import {
	agentExcludeToolArgs,
	cacheRetentionEnv,
	compactionSettings,
	threadExcludeToolArgs,
} from "../../protocol/config.ts";
import { ENV, LEGACY_ENV, withoutGitRepoEnv } from "../../protocol/env.ts";
import { ErrorCode, HelmError, invalidState, notFound } from "../../protocol/errors.ts";
import type {
	DeliveryMode,
	DeliveryOutcome,
	Digest,
	PauseReason,
	Thread,
	ThreadPause,
	ThreadState,
	ThreadUsage,
	WorktreeInfo,
} from "../../protocol/model.ts";
import { LAST_REPLY_MAX_CHARS } from "../../protocol/model.ts";
import { isCredentialLockError, isNetworkError, networkErrorLine } from "../../protocol/network.ts";
import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import { authErrorProvider, authHealthFor, classifyAuthError } from "../profiles/auth-health.ts";
import { formatRunLine } from "../../protocol/thread-models.ts";
import type { UsageBilling } from "../../protocol/usage.ts";
import { loadImages } from "../../store/attachments.ts";
import { needsYouChanged } from "../../store/digest.ts";
import { leasePiDir, piChildEnv } from "../../store/pi-dirs.ts";
import { loadProviderMap } from "../../store/config.ts";
import { missingModelLogin, readProfiles, claudeProvider } from "../../store/profiles.ts";
import { assertNotViewer } from "../lease/gate.ts";
import { settleLeftoverRuns } from "../leftover-runs.ts";
import { materializeProfileSecrets } from "../profiles/secrets.ts";
import { secretsRegistryOf } from "../secrets/index.ts";
import { truncateText } from "../../store/store.ts";
import type { Clock, ClockTimer } from "../clock.ts";
import type { DaemonContext } from "../context.ts";
import type { Logger } from "../log.ts";
import { BillingResolver } from "../usage/billing.ts";
import {
	crashNote,
	dialogNotice,
	INTERRUPTED_AGENT_NOTE,
	INTERRUPTED_THREAD_NOTE,
	joinAnswers,
	RESUME_AFTER_CANCELLED_RESTART_NOTE,
	RESUME_AFTER_LOCK_NOTE,
	RESUME_AFTER_LOGIN_NOTE,
	RESUME_AFTER_NETWORK_NOTE,
	RESUME_AFTER_PAUSE_NOTE,
	RESUME_AFTER_RESTART_NOTE,
	type ReportItem,
	reportTexts,
	reportMessage,
	resultMark,
} from "./messages.ts";
import { digestsOf } from "./digests.ts";
import { Mutex } from "./mutex.ts";
import {
	type Delivery,
	type DeliverySource,
	emptyPending,
	listPending,
	loadPending,
	type PendingState,
	savePending,
	type WorkRef,
} from "./pending.ts";
import { QUESTION_TTL_MS, QuestionBook, type TurnFacts } from "./questions.ts";
import { sessionFileInUse } from "./session-use.ts";
import { SlotPool } from "./slots.ts";
import { discardLeftovers, discardWorktree, makeThreadWorktree } from "./thread-worktree.ts";
import { errorMessage, settleWithin, withTimeout, withTimeoutUnlessPaused } from "./util.ts";

export interface SupervisorOptions {
	/** A run longer than this is aborted and the thread set to `error`. Default: config `limits.turnTimeoutMinutes` (3 hours). */
	turnTimeoutMs?: number;
	/** Silence from a running child after which helmd checks that it still answers. Default: config `limits.stallMinutes` (10 minutes). */
	stallCheckMs?: number;
	/** Deadline for one control command to a child (state check, abort, clear_queue). Default 30 s. */
	commandTimeoutMs?: number;
	/** Deadline for starting a child. Default 90 s. */
	startTimeoutMs?: number;
	/** Grace for a child to exit after stdin closes, before SIGTERM/SIGKILL. Default 5 s. */
	stopTimeoutMs?: number;
	/** After that grace and the kill signals, how long to wait before abandoning a process. Default 5 s. */
	killWaitMs?: number;
	/** Longest sleep of the scheduler between checks. Default 30 s. */
	schedulerTickMs?: number;
	/**
	 * Report loop guard: after this many consecutive talk-only reports from one thread
	 * (its run was triggered only by its agent and made no tool calls, or repeated its last
	 * report), further such reports do not wake the agent. Default 3.
	 */
	maxTalkOnlyReports?: number;
	/** At most this many report-only wake-ups of one agent per hour. Default 60. */
	maxReportWakesPerHour?: number;
	/**
	 * Wake window for an idle agent's `[helm]` notifications (`holdWake`): wait this long after the
	 * latest one, and at most `wakeWindowMaxMs` after the first, then deliver them as one turn.
	 * Default: config `limits.wakeWindowSeconds` (60) and `limits.wakeWindowMaxSeconds` (120). 0: off.
	 */
	wakeWindowMs?: number;
	wakeWindowMaxMs?: number;
	/** Extension loaded into every child with `-e`. Default: Helm's entry. `null`: none. */
	extensionPath?: string | null;
	/** Clock for the scheduler (tests). */
	now?: () => Date;
	/**
	 * Whether a process still uses a session file (checked before helmd takes back a thread whose
	 * holder vanished without `thread.reclaim`). Default: `pi --session <file>` on a command line.
	 */
	sessionInUse?: (sessionFile: string) => Promise<boolean>;
	/**
	 * How a thread's calls are paid for (subscription login, API key, other), for the
	 * subscription-covered part of `Thread.usage`. Default: its provider's credential in the
	 * profile's auth.json.
	 */
	billing?: (thread: Thread) => UsageBilling;
	/**
	 * After the network is back, how long to wait before the n-th network resume of a thread in a
	 * row (the last one repeats). Default 0, 10 s, 30 s, 60 s, 120 s.
	 */
	networkResumeDelaysMs?: number[];
	/**
	 * Before retrying a run that failed on a held credential-store lock: the base delay; the actual
	 * delay is jittered to between it and twice it. Default 2 s.
	 */
	lockRetryDelayMs?: number;
	/** More environment for an agent's or thread's Pi process (the shell reaper's, `shells.ts`). */
	childEnv?: (thread: Thread) => Record<string, string>;
}

/** Delays between checks of a held thread whose holder is gone (the last one repeats). */
const HOLD_CHECK_DELAYS_MS = [0, 2000, 10_000, 30_000, 60_000];

type ResolvedOptions = Required<
	Omit<SupervisorOptions, "extensionPath" | "now" | "childEnv" | "wakeWindowMs" | "wakeWindowMaxMs">
> & {
	/** Unset: config `limits`, read on each use (so a config change applies at once). */
	wakeWindowMs: number | undefined;
	wakeWindowMaxMs: number | undefined;
	extensionPath: string | null;
	now: () => Date;
	childEnv: ((thread: Thread) => Record<string, string>) | undefined;
};

/**
 * `pause`: the thread is paused (`Thread.pause`): its run stopped at a step boundary (or, past a
 * restart's safety timeout, by Pi's abort) and continues on `thread.resume` or after the restart.
 */
type AbortReason = "interrupt" | "stop" | "timeout" | "release" | "shutdown" | "pause";

/** With `shutdown { force }`, the longest a child gets to exit (and then to die after signals). */
export const FORCE_STOP_MS = 1000;

/**
 * Restart-wake limit: helmd wakes an interrupted agent with the restart note at most this many
 * starts in a row without one of its runs settling. Past it, only the user or a schedule wakes it.
 */
export const MAX_RESTART_WAKES = 2;

/**
 * Network-resume limit: helm resumes a thread whose run failed on a network error at most this
 * many times in a row (no run settling cleanly in between). Past it the thread goes to `error`
 * and its agent is told, as for any other failure (docs/DESIGN.md "Offline").
 */
export const MAX_NETWORK_RESUMES = 5;

/**
 * Lock-retry limit: helm retries a run that failed because another Pi process held the
 * credential-store lock at most this many times in a row; past it the thread goes to `error`.
 */
export const MAX_LOCK_RETRIES = 3;

const NETWORK_RESUME_DELAYS_MS = [0, 10_000, 30_000, 60_000, 120_000];

/** What an interrupted run hands to the run that replaces it. */
interface RunCarry {
	/** User message ids it was answering. */
	userIds?: string[];
	/** Agent runs: the digest when the interrupted run started (for `needsYouChanged`). */
	digestBefore?: Digest;
	/** Report files the interrupted run wrote. */
	reportFiles?: string[];
}

/** Who asked for a stop, so an agent is not told about stops it made itself. */
export type Actor = "user" | "agent" | "helm";

interface ActiveRun {
	id: number;
	startedAt: number;
	lastActivity: number;
	/** Messages this run consumed: the starting ones and those queued into it. */
	deliveries: Delivery[];
	/** Messages queued or steered into the run (may be stranded or lost with the process). */
	queued: Delivery[];
	/** User message ids of an interrupted predecessor, answered by this run. */
	carriedUserIds: string[];
	/** Background results the run starts with, until Pi accepted its prompt (`Delivery.background`). */
	starting: Delivery[];
	/** The user or the agent wrote while the thread waited on a background command: the reply is reported. */
	answersInWait: boolean;
	abortReason?: AbortReason;
	stoppedBy?: Actor;
	/** For agent runs: the digest when the run started (for `needsYouChanged`). */
	digestBefore?: Digest;
	dialogNoticeSent: boolean;
	reportFiles: string[];
	/** Agent runs: threads the agent started or messaged during the run (open questions). */
	threadTouched: string[];
	settled?: SettledRun;
	/** Thread runs: how many of `PendingState.answers` there were when it settled (later ones are a newer run's). */
	answers?: number;
	finished: boolean;
	probing: boolean;
	/** Consecutive probes that found Pi idle while the run was still tracked. */
	idleProbes: number;
	ended: Promise<void>;
	resolveEnded: () => void;
}

class ThreadRunner {
	readonly id: string;
	readonly lock = new Mutex();
	child: PiChild | undefined;
	childOff: (() => void) | undefined;
	run: ActiveRun | undefined;
	pending: PendingState;
	/** Question from thread.ask during the current run; becomes `needs_input` when it settles. */
	ask: string | undefined;
	idleTimer: ClockTimer | undefined;
	/** Agents: fires `compaction.agent.idleCompactMinutes` after the last run, even once the child stopped. */
	idleCompactTimer: ClockTimer | undefined;
	/** The idle compaction was decided for this idle period (done or skipped): do not arm it again until a run. */
	idleCompactHandled = false;
	/** Last `queue_update` from Pi (real children only). */
	lastQueue: { steering: string[]; followUp: string[] } | undefined;
	/** Messages Pi started a run with before helmd saw the run start (attached by run_start). */
	attach: Delivery[] = [];
	/** Why helmd killed the child, for the error message. */
	killNote: string | undefined;
	restartAfterRun = false;
	/** Pi is compacting the session (between `compaction_start` and `compaction_end`): counts as busy. */
	compacting = false;
	/** A restart past its safety timeout wants to stop this run; it waits for the compaction to end. */
	pauseAfterCompaction = false;
	/** Tool calls running now (`tool_execution_start` without its `_end`), by tool call id. */
	readonly openTools = new Set<string>();
	/** `Supervisor.codeGeneration` when the child started: an older one runs old extension code. */
	childGeneration = 0;
	/** The provider its profile ran Claude on when the child started (`claudeProvider`). */
	childClaude: string | undefined;
	/** Being archived or deleted: refuse deliveries and start nothing. */
	retired = false;
	// report loop guard (threads)
	lastReportText: string | undefined;
	talkStreak = 0;
	// report wake rate limit (agent threads)
	reportWakes: number[] = [];
	wakeRetryTimer: ClockTimer | undefined;
	/**
	 * Wake window (agent threads): an idle agent's held `[helm]` notifications go out as one turn
	 * when it closes (`holdWake`). Not persisted: what it holds is in `pending` on disk.
	 */
	wakeTimer: ClockTimer | undefined;
	/** When the open wake window started (its first held notification). */
	wakeWindowStart: number | undefined;
	/**
	 * Report files (thread.report) written while no run was tracked, or by an interrupted run whose
	 * replacement could not start: listed in the thread's next report.
	 */
	reportFiles: string[] = [];
	/** Waits out the backoff before resuming after a network error (the network is back). */
	networkTimer: ClockTimer | undefined;
	/** Waits out the jittered delay before retrying a run that hit a held credential-store lock. */
	lockTimer: ClockTimer | undefined;
	/** Lock retries in a row (in memory: a helmd restart starts over). */
	lockRetries = 0;

	constructor(id: string, pending: PendingState) {
		this.id = id;
		this.pending = pending;
	}
}

/** User message ids a run answers: those carried from runs it replaced, then its own. */
/** A report that wakes an idle agent at once, past its wake window: a thread's question or failure. */
export function urgentReport(item: ReportItem): boolean {
	return item.kind !== "tasks" && (item.state === "needs_input" || item.state === "error");
}

/** The `error` of a thread whose run could not start (`failStart`); its messages were kept. */
function isStartFailure(error: string | undefined): boolean {
	return !!error && (error.startsWith("Pi refused the message: ") || error.startsWith("could not start Pi: "));
}

function runUserIds(run: ActiveRun): string[] {
	const own = run.deliveries.filter((d) => d.source === "user" && d.messageId).map((d) => d.messageId as string);
	return [...new Set([...run.carriedUserIds, ...own])];
}

/** A message someone waits on an answer to, as opposed to helm's own notes. */
function asksThread(d: Delivery): boolean {
	return d.source === "user" || d.source === "agent" || d.source === "schedule";
}

/** Whether the session file holds the result a delivery carries: the run took it before helmd stopped. */
function deliveredResult(sessionFile: string | undefined, d: Delivery): boolean {
	if (!sessionFile || !d.background?.length) return false;
	try {
		const session = readFileSync(sessionFile, "utf8");
		return d.background.every((id) => session.includes(resultMark(id)));
	} catch {
		return false;
	}
}

function carriesBackground(d: Delivery): boolean {
	return (d.background?.length ?? 0) > 0;
}

function combine(deliveries: Delivery[]): string {
	if (deliveries.length === 1) return deliveries[0]?.text ?? "";
	return deliveries.map((d) => d.text).join("\n\n---\n\n");
}

/**
 * What Pi gets for deliveries: the combined text and the images of all of them, read from the
 * attachment store. An image whose file is gone is named in a note instead.
 */
export function promptFor(attachmentsDir: string, deliveries: Delivery[]): { text: string; images: PromptImage[] } {
	const text = combine(deliveries);
	const refs: ImageRef[] = deliveries.flatMap((d) => d.images ?? []);
	if (refs.length === 0) return { text, images: [] };
	const { images, missing } = loadImages(attachmentsDir, refs);
	if (missing.length === 0) return { text, images };
	const note = `[helm] ${missing.length === 1 ? "An image" : `${missing.length} images`} the user attached could not be delivered (no longer stored): ${missing.map(describeImage).join(", ")}.`;
	return { text: text ? `${text}\n\n${note}` : note, images };
}

/** Billing of a thread's calls from its provider's credential in its profile's auth.json. */
function defaultBilling(ctx: DaemonContext): (thread: Thread) => UsageBilling {
	const resolver = new BillingResolver(ctx.paths, process.env, (agentId) => ctx.store.getAgent(agentId)?.profile);
	return (thread) => resolver.billing(thread.agentId, `${thread.model.provider}/${thread.model.id}`);
}

function runUsage(run: SettledRun | undefined, billing: UsageBilling): ThreadUsage {
	const u = run?.usage;
	const usage: ThreadUsage = {
		turns: 1,
		inputTokens: u?.inputTokens ?? 0,
		outputTokens: u?.outputTokens ?? 0,
		cacheReadTokens: u?.cacheReadTokens ?? 0,
		cacheWriteTokens: u?.cacheWriteTokens ?? 0,
		costUsd: u?.costUsd ?? 0,
	};
	if (billing === "subscription") usage.subscriptionUsd = usage.costUsd;
	return usage;
}

function addUsage(a: ThreadUsage, b: ThreadUsage): ThreadUsage {
	const sum: ThreadUsage = {
		turns: a.turns + b.turns,
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0),
		cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
		costUsd: a.costUsd + b.costUsd,
	};
	if (a.subscriptionUsd !== undefined || b.subscriptionUsd !== undefined)
		sum.subscriptionUsd = (a.subscriptionUsd ?? 0) + (b.subscriptionUsd ?? 0);
	return sum;
}

const normalizeText = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

const EVENT_SOURCE: Record<DeliverySource, "user" | "schedule" | "report" | "system"> = {
	user: "user",
	schedule: "schedule",
	report: "report",
	system: "system",
	agent: "system",
};

export class Supervisor {
	readonly ctx: DaemonContext;
	readonly log: Logger;
	readonly options: ResolvedOptions;
	readonly slots: SlotPool;
	private readonly runners = new Map<string, ThreadRunner>();
	private closing = false;
	/**
	 * A restart is pausing every thread (`ctx.lifecycle`): no new turn starts (messages wait in the
	 * inbox on disk) and nothing is queued into runs.
	 */
	private restartPausing = false;
	/**
	 * Agents being handed over to another machine (`handover.release`): none of their threads starts a
	 * turn here (messages wait in the inbox), and running ones pause like for a restart.
	 */
	private readonly handingOver = new Set<string>();
	/** Worktrees of new threads being made, or thrown away after a cancel (`startWorktree`), by thread id. */
	private readonly worktreeJobs = new Map<string, { abort: AbortController; done: Promise<void> }>();
	/** One worktree at a time per repository: seeding clones hold up the disk's other writers. */
	private readonly worktreeLocks = new Map<string, Mutex>();
	/** Threads resumed after the restart that paused them, until their run starts again (`status.daemon.resuming`). */
	readonly resuming = new Set<string>();
	private runSeq = 0;
	private watchdog: ClockTimer | undefined;
	/** The time source of every timer and timestamp here (`ctx.clock`). */
	private readonly clock: Clock;
	/** Pending checks of held threads whose holder is gone (`holderGone`). */
	private readonly holdChecks = new Map<string, ClockTimer>();
	/** Bumped when Helm's extension code changed (`recycle`); children of older generations stop at idle. */
	private codeGeneration = 0;
	/** Watchers of every current child's events (the activity tracker, `activity.ts`). */
	private readonly childWatchers = new Set<(threadId: string, event: PiChildEvent) => void>();

	private tellWatchers(threadId: string, event: PiChildEvent): void {
		for (const watch of this.childWatchers) {
			try {
				watch(threadId, event);
			} catch (error) {
				this.log.warn(`${threadId}: child watcher failed`, errorMessage(error));
			}
		}
	}

	/** Watch every event of every current child; returns a function that stops watching. */
	watchChildren(watcher: (threadId: string, event: PiChildEvent) => void): () => void {
		this.childWatchers.add(watcher);
		return () => this.childWatchers.delete(watcher);
	}

	constructor(ctx: DaemonContext, options: SupervisorOptions = {}) {
		this.ctx = ctx;
		this.clock = ctx.clock;
		this.log = ctx.log.child("supervisor");
		const limits = ctx.config().limits;
		this.options = {
			turnTimeoutMs: options.turnTimeoutMs ?? limits.turnTimeoutMinutes * 60 * 1000,
			stallCheckMs: options.stallCheckMs ?? limits.stallMinutes * 60 * 1000,
			commandTimeoutMs: options.commandTimeoutMs ?? 30_000,
			startTimeoutMs: options.startTimeoutMs ?? 90_000,
			stopTimeoutMs: options.stopTimeoutMs ?? 5000,
			killWaitMs: options.killWaitMs ?? 5000,
			schedulerTickMs: options.schedulerTickMs ?? 30_000,
			maxTalkOnlyReports: options.maxTalkOnlyReports ?? 3,
			maxReportWakesPerHour: options.maxReportWakesPerHour ?? 60,
			wakeWindowMs: options.wakeWindowMs,
			wakeWindowMaxMs: options.wakeWindowMaxMs,
			extensionPath: options.extensionPath === undefined ? extensionEntryPath() : options.extensionPath,
			now: options.now ?? (() => new Date(this.clock.now())),
			sessionInUse: options.sessionInUse ?? ((file) => sessionFileInUse(file)),
			billing: options.billing ?? defaultBilling(ctx),
			networkResumeDelaysMs: options.networkResumeDelaysMs ?? NETWORK_RESUME_DELAYS_MS,
			lockRetryDelayMs: options.lockRetryDelayMs ?? 2000,
			childEnv: options.childEnv,
		};
		this.questions = new QuestionBook(ctx.store);
		this.slots = new SlotPool(() => this.ctx.config().limits.maxRunningThreads);
		const tick = Math.max(20, Math.min(30_000, Math.min(this.options.turnTimeoutMs, this.options.stallCheckMs) / 4));
		this.watchdog = this.clock.setInterval(() => this.checkRuns(), tick);
		this.offNetwork = ctx.network.onChange((status) => {
			if (status.state === "online") this.onNetworkBack();
		});
	}

	private offNetwork: (() => void) | undefined;
	/** Open questions of every agent (questions.ts). */
	readonly questions: QuestionBook;
	private lastQuestionExpiry = 0;

	get isClosing(): boolean {
		return this.closing;
	}

	/** Whether a restart holds new turns back while it pauses threads (tests and displays). */
	get pausingForRestart(): boolean {
		return this.restartPausing;
	}

	/** Live counters for `status`. */
	stats(): { waiting: number; processes: number } {
		let processes = 0;
		for (const r of this.runners.values()) if (r.child && r.child.status !== "exited") processes++;
		return { waiting: this.slots.waiting, processes };
	}

	/**
	 * Threads that are doing something now: a run in progress, a turn waiting for a slot, or an
	 * operation holding the thread's lock (starting, delivering, stopping, idle compaction), or Pi
	 * compacting the session. helmd restarts only when this is empty (`ctx.lifecycle`).
	 */
	busyThreads(): string[] {
		const out: string[] = [];
		for (const r of this.runners.values()) {
			if ((r.run && !r.run.finished) || r.lock.busy || r.compacting || this.slots.isWaiting(r.id)) out.push(r.id);
		}
		return out;
	}

	/**
	 * What a deferred restart (live reload) waits out before it pauses anything: agents with a turn
	 * in progress, and threads with a tool call running. A thread between tool calls (its model step)
	 * is fine to pause: it stops at its next step boundary.
	 */
	quietBlockers(): string[] {
		const out: string[] = [];
		for (const r of this.runners.values()) {
			const running = r.run !== undefined && !r.run.finished;
			if (running && this.ctx.store.getThread(r.id)?.role === "agent") out.push(`${r.id} (turn running)`);
			else if (r.openTools.size > 0) out.push(`${r.id} (tool call)`);
		}
		for (const [id, job] of this.worktreeJobs) if (!job.abort.signal.aborted) out.push(`${id} (making its worktree)`);
		return out;
	}

	/**
	 * Helm's extension code changed: stop the Pi processes with nothing to do now (they start on
	 * the new code with their next message, as after an idle stop), and let busy ones stop as soon
	 * as they go idle instead of after `limits.idleStopSeconds`.
	 */
	recycle(reason: string): void {
		if (this.closing) return;
		this.codeGeneration++;
		for (const r of this.runners.values()) {
			if (!r.child || r.run || r.lock.busy) continue;
			this.armIdleTimer(r);
		}
		this.log.info(`new extension code (${reason}): idle Pi processes stop now, busy ones when they go idle`);
	}

	/** True while the thread has a live Pi process (tests and status displays). */
	hasProcess(threadId: string): boolean {
		const child = this.runners.get(threadId)?.child;
		return child !== undefined && child.status !== "exited";
	}

	/** Messages waiting for a thread (inbox + deferred), for tests and displays. */
	pendingFor(threadId: string): PendingState {
		return this.runners.get(threadId)?.pending ?? emptyPending();
	}

	// ------------------------------------------------------------ thread records

	thread(threadId: string): Thread {
		const thread = this.ctx.store.getThread(threadId);
		if (!thread) throw notFound(`thread ${threadId}`);
		return thread;
	}

	/** Save a patch; publish `thread.state` when the state changes. */
	updateThread(threadId: string, patch: Partial<Omit<Thread, "id" | "agentId">>): Thread {
		const before = this.thread(threadId);
		const after = this.ctx.store.updateThread(threadId, patch);
		const pauseChanged = "pause" in patch && JSON.stringify(patch.pause) !== JSON.stringify(before.pause);
		if ((patch.state !== undefined && patch.state !== before.state) || pauseChanged) {
			const event: Parameters<DaemonContext["publish"]>[0] = {
				type: "thread.state",
				agentId: after.agentId,
				threadId: after.id,
				state: after.state,
				prev: before.state,
			};
			if (after.state === "needs_input" && after.needs) event.needs = after.needs;
			if (after.state === "error" && after.error) event.error = after.error;
			if (after.background?.length) event.background = after.background;
			if (after.pause) event.pause = after.pause;
			if (after.state === "paused" && after.pause?.reason === "restart") event.restart = "paused";
			if (after.state === "running" && patch.resumedAfterRestart) event.restart = "resumed";
			if (after.state !== "idle") this.resuming.delete(after.id);
			if (after.state === "interrupted" && patch.waitingForNetwork) event.networkWait = "waiting";
			if (after.state === "running" && before.waitingForNetwork) event.networkWait = "resumed";
			this.ctx.publish(event);
		}
		return after;
	}

	private runner(threadId: string): ThreadRunner {
		let r = this.runners.get(threadId);
		if (!r) {
			const thread = this.thread(threadId);
			r = new ThreadRunner(threadId, loadPending(this.ctx.store, thread.agentId, threadId));
			this.runners.set(threadId, r);
		}
		return r;
	}

	private persist(r: ThreadRunner): void {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread) return;
		try {
			savePending(this.ctx.store, thread.agentId, r.id, r.pending);
		} catch (error) {
			this.log.error(`could not save pending messages of ${r.id}`, error);
		}
	}

	/** Run `fn` under the thread's lock, logging instead of throwing (for listeners and timers). */
	private background(r: ThreadRunner, what: string, fn: () => Promise<void>): void {
		void r.lock.run(fn).catch((error: unknown) => this.log.error(`${r.id}: ${what} failed`, error));
	}

	// ------------------------------------------------------------ delivery

	/**
	 * Deliver a message to a thread. Resolves with what happened to it. Throws InvalidState for
	 * archived threads or agents, Unavailable during shutdown, PiError when Pi refused it (the
	 * message is then kept and delivered with the next one).
	 */
	async deliver(
		threadId: string,
		input: {
			text: string;
			mode?: DeliveryMode;
			source: DeliverySource;
			messageId?: string;
			images?: ImageRef[];
			shownText?: string;
			/**
			 * A `[helm]` notification that may wait in the agent's wake window (`holdWake`) instead of
			 * waking an idle agent at once. Ignored for threads and for steer/interrupt.
			 */
			hold?: boolean;
		},
	): Promise<DeliveryOutcome> {
		if (this.closing) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
		const thread = this.thread(threadId);
		this.assertDeliverable(thread);
		const delivery: Delivery = {
			text: input.text,
			mode: input.mode ?? "queue",
			source: input.source,
			time: new Date(this.clock.now()).toISOString(),
		};
		if (input.messageId) delivery.messageId = input.messageId;
		if (input.shownText !== undefined && input.shownText !== input.text) delivery.shownText = input.shownText;
		if (input.images && input.images.length > 0) delivery.images = input.images;
		const r = this.runner(threadId);
		const outcome = await r.lock.run(() => this.deliverLocked(r, delivery, input.hold === true));
		return outcome;
	}

	/**
	 * A `[helm]` note that should not cause a turn of its own: it always waits (`deferred`) and goes out
	 * with the thread's next run. Never into the run in progress: queued there, Pi takes it up after the
	 * final answer, as one more turn about the note. (`setNotice` reaches a running turn, but one that
	 * arrives while the model writes its answer causes that same extra turn.) `closes`: work the note
	 * asks to close; the note is dropped when that is closed by now, or by the time it would go out.
	 */
	async noteForNextRun(threadId: string, text: string, closes?: WorkRef): Promise<void> {
		if (this.closing) return;
		const r = this.runner(threadId);
		await r.lock.run(async () => {
			const d: Delivery = { text, mode: "queue", source: "system", time: new Date(this.clock.now()).toISOString() };
			if (closes) d.closes = closes;
			if (this.isMoot(d)) return;
			r.pending.deferred.push(d);
			this.persist(r);
		});
	}

	/** A note whose work is closed: its task is over or its thread archived, and no worktree is left. */
	private isMoot(d: Delivery): boolean {
		if (!d.closes) return false;
		const task = this.ctx.store.getTask(d.closes.taskId ?? d.closes.threadId ?? "");
		const thread = this.ctx.store.getThread(d.closes.threadId ?? d.closes.taskId ?? "");
		const over = task?.status === "done" || task?.status === "cancelled" || thread?.state === "archived";
		return over && !(thread?.worktree && existsSync(thread.worktree.path));
	}

	/** Drop the waiting notes whose work was closed meanwhile. The caller persists. */
	private dropMootNotes(r: ThreadRunner): void {
		r.pending.inbox = r.pending.inbox.filter((d) => !this.isMoot(d));
		r.pending.deferred = r.pending.deferred.filter((d) => !this.isMoot(d));
	}

	/** Whether the thread's notice `key` (`setNotice`) still waits, as far as helmd can tell. */
	hasNotice(threadId: string, key: string): boolean {
		if (!this.ctx.store.getThread(threadId)) return false;
		const r = this.runner(threadId);
		return [...r.pending.inbox, ...r.pending.deferred, ...(r.run ? this.unconsumed(r, r.run) : [])].some(
			(d) => d.notice === key,
		);
	}

	/**
	 * Set (or with `text` undefined take back) the thread's one unread notice `key`. A running turn gets
	 * it after its current tool calls; otherwise it waits for the next run and starts none. An unread
	 * one is replaced, also in Pi's queue. `expectUnread`: the text covers an unread notice too, so when
	 * Pi has read that one meanwhile nothing is set and the result is false. `commit` (sync) runs once
	 * the notice is on disk, before Pi has it.
	 */
	async setNotice(
		threadId: string,
		key: string,
		text: string | undefined,
		options: { expectUnread: boolean; commit: () => void },
	): Promise<boolean> {
		const r = this.runner(threadId);
		return r.lock.run(async () => {
			if (this.closing) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
			const thread = this.thread(threadId);
			if (r.retired || thread.state === "archived") {
				options.commit();
				return true;
			}
			const other = (d: Delivery) => d.notice !== key;
			const before = r.pending.inbox.length + r.pending.deferred.length;
			r.pending.inbox = r.pending.inbox.filter(other);
			r.pending.deferred = r.pending.deferred.filter(other);
			let removed = r.pending.inbox.length + r.pending.deferred.length < before;
			// Pi cannot drop one queued message: take the queue back and send the others again, in order.
			let again: Delivery[] = [];
			if (r.run && this.unconsumed(r, r.run).some((d) => !other(d))) {
				const carried = await this.clearQueueLocked(r, r.run);
				again = carried.filter(other);
				if (again.length < carried.length) removed = true;
			}
			// The ones not sent yet count as deferred: each write on the way keeps them on disk.
			r.pending.deferred.push(...again);
			for (const d of again) {
				if (!r.pending.deferred.includes(d)) continue; // went out with a run that started meanwhile
				r.pending.deferred = r.pending.deferred.filter((x) => x !== d);
				await this.deliverLocked(r, d).catch((error: unknown) =>
					this.log.warn(`${r.id}: queued message kept for the next run: ${errorMessage(error)}`),
				);
			}
			if (!removed && options.expectUnread) {
				this.persist(r);
				return false;
			}
			if (text === undefined) {
				this.persist(r);
				options.commit();
				return true;
			}
			const time = new Date(this.clock.now()).toISOString();
			const d: Delivery = { text, mode: "steer", source: "system", time, notice: key };
			const child = r.child;
			// `busy`: a prompt to a Pi that just settled would start a turn for the notice alone.
			const running = r.run && !r.run.abortReason && child?.status === "ready" && child.busy;
			const held = thread.heldBy || thread.pause || this.restartPausing || this.handingOver.has(thread.agentId);
			if (!running || held) {
				r.pending.deferred.push(d);
				this.persist(r);
				options.commit();
				return true;
			}
			r.pending.inflight.push(d);
			this.persist(r);
			options.commit();
			try {
				await this.deliverLocked(r, d);
			} catch (error) {
				this.log.warn(`${r.id}: notice kept for the next run: ${errorMessage(error)}`);
			} finally {
				// deliverLocked put it where it belongs now (the run's queue, or deferred).
				r.pending.inflight = r.run ? this.unconsumed(r, r.run) : [];
				this.persist(r);
			}
			return true;
		});
	}

	/**
	 * Hand a thread the result of its background command `id` (background.ts), exactly once: the
	 * message is on disk before `commit` (sync) clears the command's entry, and stays there until Pi
	 * has it. A running turn gets it after its current tool call; an idle thread is woken, through the
	 * run slots like for any message; a stopped one gets it with its next turn. An agent's result
	 * counts toward its report wakes. Throws, with nothing done, while helmd shuts down.
	 */
	async deliverBackground(threadId: string, id: string, text: string, commit: () => void): Promise<void> {
		const r = this.runner(threadId);
		await r.lock.run(async () => {
			if (this.closing) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
			const thread = this.thread(threadId);
			if (r.retired || thread.state === "archived") {
				commit();
				return;
			}
			const time = new Date(this.clock.now()).toISOString();
			const d: Delivery = { text, mode: "steer", source: "system", background: [id], time };
			if (r.run && r.child?.status === "ready") {
				r.pending.inflight.push(d);
				this.persist(r);
				commit();
				try {
					this.publishAgentMessage(thread, d, await this.deliverLocked(r, d));
				} catch (error) {
					this.log.warn(`${r.id}: background result kept for the next run: ${errorMessage(error)}`);
				} finally {
					// deliverLocked put it where it belongs now (the run's queue, the inbox, deferred).
					r.pending.inflight = r.run ? this.unconsumed(r, r.run) : [];
					this.persist(r);
				}
				return;
			}
			const stopped = thread.state === "stopped";
			if (thread.role === "agent") {
				const item: ReportItem = {
					kind: "background",
					backgroundId: id,
					threadId,
					name: thread.name,
					state: "idle",
					text,
					time,
				};
				if (stopped) item.quiet = true;
				r.pending.reports.push(item);
			} else (stopped ? r.pending.deferred : r.pending.inbox).push(d);
			this.persist(r);
			commit();
			if (!stopped) await this.drainLocked(r);
		});
	}

	/** Whether the result of background command `id` is saved for the thread already (helmd stopped before clearing its entry). */
	hasBackgroundResult(threadId: string, id: string): boolean {
		const p = this.runner(threadId).pending;
		return (
			[...p.inbox, ...p.deferred, ...p.inflight].some((d) => d.background?.includes(id)) ||
			p.reports.some((item) => item.backgroundId === id)
		);
	}

	/** Whether the thread is being archived or deleted. */
	isRetired(threadId: string): boolean {
		return this.runners.get(threadId)?.retired === true;
	}

	/**
	 * What an idle thread waits on: its background commands, or a result of one that starts its next
	 * turn already (it ended in the same moment as the turn).
	 */
	private waitsInBackground(r: ThreadRunner, stranded: Delivery[] = []): string[] {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread || (r.run === undefined && thread.state !== "idle" && thread.state !== "paused")) return [];
		const coming = [...stranded, ...r.pending.inbox, ...r.attach, ...(r.run?.deliveries ?? [])];
		return [
			...(thread.background ?? []).map((b) => b.waitingOn),
			...(coming.some(carriesBackground) ? ["a background command's result"] : []),
		];
	}

	/**
	 * Environment for a command helmd runs for a thread: the login and secrets its Pi gets, without
	 * what identifies the Pi process (role, token) or records its shells (`shells.ts`).
	 */
	async commandEnv(thread: Thread): Promise<NodeJS.ProcessEnv> {
		const profile = this.ctx.store.getAgent(thread.agentId)?.profile;
		const secrets = await materializeProfileSecrets(this.ctx, secretsRegistryOf(this.ctx), profile);
		const env: NodeJS.ProcessEnv = { ...withoutGitRepoEnv(process.env), ...secrets, ...this.piDirEnv(thread).env };
		for (const name of [ENV.role, ENV.token, ENV.threadId, ENV.agentId, LEGACY_ENV.agentId]) delete env[name];
		return { ...env, [ENV.home]: this.ctx.paths.home, [ENV.socket]: this.ctx.paths.socket };
	}

	private assertDeliverable(thread: Thread): void {
		if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
		const agent = this.ctx.store.getAgent(thread.agentId);
		if (!agent) throw notFound(`agent ${thread.agentId}`);
		if (agent.state === "archived") throw invalidState(`agent ${agent.id} is archived`);
	}

	private async deliverLocked(r: ThreadRunner, d: Delivery, hold = false): Promise<DeliveryOutcome> {
		if (this.closing) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
		if (r.retired || this.runners.get(r.id) !== r) throw invalidState(`thread ${r.id} is being archived`);
		const thread = this.thread(r.id);
		this.assertDeliverable(thread);
		if (d.source === "agent" || d.source === "user") r.ask = undefined; // an answer arrived
		if (d.source === "user" || d.source === "schedule") {
			r.talkStreak = 0;
			// The user or a schedule woke the agent: its threads' loop-guard counts start over.
			if (thread.role === "agent") this.resetThreadStreaks(thread.agentId);
		}

		if (thread.heldBy) {
			r.pending.inbox.push(d);
			this.persist(r);
			return "waiting";
		}

		const run = r.run;
		const child = r.child;
		if (this.restartPausing || thread.pause || this.handingOver.has(thread.agentId)) {
			// Paused or pausing (the thread, or every thread for a restart): no new turn starts and nothing
			// goes into the run; the message waits on disk and goes out on the resume.
			r.pending.inbox.push(d);
			this.persist(r);
			return "waiting";
		}
		if (thread.worktreePending) {
			// Starting: the message goes out with the first run, once the worktree is made.
			r.pending.inbox.push(d);
			this.persist(r);
			await this.drainLocked(r);
			return "waiting";
		}
		if (run && child && child.status === "ready") {
			if (d.mode === "interrupt") return this.interruptLocked(r, run, d);
			const behavior = d.mode === "steer" ? "steer" : "followUp";
			let disposition: Awaited<ReturnType<PiChild["prompt"]>>;
			try {
				const prompt = promptFor(this.ctx.paths.attachments, [d]);
				disposition = await withTimeoutUnlessPaused(
					child.prompt(prompt.text, behavior, prompt.images),
					this.options.commandTimeoutMs,
					"Pi did not accept the message in time",
					() => child.compacting === true,
					this.clock,
				);
			} catch (error) {
				// The child is dying or wedged; keep the message for the next run.
				r.pending.deferred.push(d);
				this.persist(r);
				throw new HelmError(ErrorCode.PiError, `${r.id}: ${errorMessage(error)}; the message is kept for the next run`);
			}
			// If the run settled while Pi answered, its finishRun is queued behind us and will look
			// for this message in Pi's queue (recoverStranded).
			const current = r.run ?? (run.finished ? undefined : run);
			if (current && asksThread(d) && thread.background?.length) current.answersInWait = true;
			if (disposition === "queued" && current) {
				current.deliveries.push(d);
				current.queued.push(d);
				this.saveInflight(r);
				return d.mode === "steer" ? "steered" : "queued";
			}
			// "started": the run settled just before and Pi started a new one with this message
			// (run_start created its record). "handled": an extension consumed it.
			if (disposition === "started") {
				if (r.run) r.run.deliveries.push(d);
				else r.attach.push(d);
			} else if (current) current.deliveries.push(d);
			return disposition === "started" ? "started" : "queued";
		}

		// No run in progress.
		if (!this.ctx.network.online) {
			// Offline: a run would only fail on the network. The message waits and goes out when it is back.
			r.pending.inbox.push(d);
			this.persist(r);
			return "waiting";
		}
		if (hold && thread.role === "agent" && d.mode === "queue" && !this.slots.isWaiting(r.id) && this.holdWake(r)) {
			// An idle agent's notification: it waits on disk for the wake window, then goes with the rest.
			r.pending.inbox.push(d);
			this.persist(r);
			return "waiting";
		}
		if (r.wakeTimer) {
			// A wake window is open and this message does not wait: it goes now, with what the window held.
			this.clearWakeWindow(r);
			r.pending.inbox.push(d);
			this.persist(r);
			return (await this.drainLocked(r)) ? "started" : "waiting";
		}
		if (r.pending.inbox.length > 0 || this.slots.isWaiting(r.id)) {
			r.pending.inbox.push(d);
			this.persist(r);
			this.waitForSlot(r);
			return "waiting";
		}
		if (!this.slots.tryAcquire(r.id, thread.agentId)) {
			r.pending.inbox.push(d);
			this.persist(r);
			this.waitForSlot(r);
			return "waiting";
		}
		await this.startRunLocked(r, [d]);
		return "started";
	}

	private waitForSlot(r: ThreadRunner): void {
		if (this.slots.holds(r.id) || this.slots.isWaiting(r.id)) return;
		const thread = this.thread(r.id);
		const since = this.clock.now();
		if (!thread.queuedSince) this.updateThread(r.id, { queuedSince: new Date(since).toISOString() });
		this.slots.enqueue({
			threadId: r.id,
			agentId: thread.agentId,
			role: thread.role,
			since,
			grant: () => this.background(r, "start after waiting", () => this.onSlotGranted(r)),
		});
	}

	private async onSlotGranted(r: ThreadRunner): Promise<void> {
		const thread = this.ctx.store.getThread(r.id);
		if (thread?.queuedSince) this.updateThread(r.id, { queuedSince: undefined });
		if (r.run) return; // already running (e.g. a run Pi started itself); keep the slot
		const started = await this.drainLocked(r);
		if (!started && !r.run) this.slots.release(r.id);
	}

	/**
	 * Start a run with whatever waits for this thread (inbox, and for agents the batched thread
	 * reports). Needs a slot; waits for one when none is free. Returns whether a run started.
	 */
	private async drainLocked(r: ThreadRunner): Promise<boolean> {
		if (this.closing || r.run || r.retired || this.runners.get(r.id) !== r) return false;
		this.dropMootNotes(r);
		if (r.pending.inbox.length > 0 && r.pending.inbox.every((d) => d.notice !== undefined)) {
			// Only notices (left in Pi's queue, or in flight when helmd stopped): they wait for the next run.
			r.pending.deferred.push(...r.pending.inbox.splice(0));
			this.persist(r);
		}
		if (this.restartPausing) {
			// A restart pauses every thread: what waits stays on disk for after it (or until it is cancelled).
			this.slots.cancel(r.id);
			return false;
		}
		const thread = this.ctx.store.getThread(r.id);
		if (!thread || thread.state === "archived" || thread.heldBy) return false;
		if (thread.pause) {
			// Paused: what waits goes out on the resume.
			this.slots.cancel(r.id);
			return false;
		}
		const agent = this.ctx.store.getAgent(thread.agentId);
		if (!agent || agent.state === "archived") return false;
		if (!this.runsHere(agent.id)) {
			// Being handed over, or another machine holds the agent (its lease): nothing starts here.
			this.slots.cancel(r.id);
			return false;
		}
		if (
			(r.pending.restartWakes ?? 0) > MAX_RESTART_WAKES &&
			!r.pending.inbox.some((d) => d.source === "user" || d.source === "schedule")
		) {
			// Restart-wake limit reached: reports and helm's own notes wait for the user or a schedule.
			this.slots.cancel(r.id);
			return false;
		}

		const fromUser = r.pending.inbox.some((d) => d.source === "user" || d.source === "schedule");
		if (!fromUser && (!this.ctx.network.online || (thread.waitingForNetwork && r.networkTimer))) {
			// Offline, or a resume after a network error waiting out its backoff: reports, resumes and
			// helm's notes go when the network is back (onNetworkBack). A message from the user or a
			// schedule goes now: if the network is still down it waits like any run, and if it gets
			// through (a model on the LAN, a wrong guess) helmd learns it is online (noteSuccess).
			this.slots.cancel(r.id);
			return false;
		}

		const wakeForReports = thread.role === "agent" && this.reportsCanWake(r);
		if (r.pending.inbox.length === 0 && !wakeForReports) {
			this.slots.cancel(r.id);
			return false;
		}
		if (thread.worktreePending && thread.worktree) {
			this.startWorktree(r, thread.worktree);
			return false;
		}
		if (!this.slots.tryAcquire(r.id, thread.agentId)) {
			this.waitForSlot(r);
			return false;
		}
		if (thread.queuedSince) this.updateThread(r.id, { queuedSince: undefined });
		const deliveries = r.pending.inbox.splice(0);
		if (deliveries.length === 0) r.reportWakes.push(this.clock.now());
		try {
			await this.startRunLocked(r, deliveries);
			return true;
		} catch (error) {
			this.log.warn(`${r.id}: could not start a run: ${errorMessage(error)}`);
			return false;
		}
	}

	// ------------------------------------------------------------ worktrees of new threads

	/**
	 * Make the worktree a thread waits for (`Thread.worktreePending`) in the background; its waiting
	 * messages go out once it is made. No-op while one is being made. Caller holds the lock.
	 */
	private startWorktree(r: ThreadRunner, worktree: WorktreeInfo): void {
		const previous = this.worktreeJobs.get(r.id);
		if (previous && !previous.abort.signal.aborted) return;
		// After a failure or a stop the thread is starting again.
		this.updateThread(r.id, {
			state: "idle",
			error: undefined,
			worktreePending: new Date(this.clock.now()).toISOString(),
		});
		const abort = new AbortController();
		this.trackWorktreeJob(r.id, abort, this.makeWorktree(r, worktree, abort.signal, previous?.done));
	}

	private trackWorktreeJob(threadId: string, abort: AbortController, work: Promise<void>): void {
		const done = work
			.catch((error: unknown) => this.log.error(`${threadId}: worktree`, error))
			.finally(() => {
				if (this.worktreeJobs.get(threadId)?.abort === abort) this.worktreeJobs.delete(threadId);
			});
		this.worktreeJobs.set(threadId, { abort, done });
	}

	private async makeWorktree(
		r: ThreadRunner,
		worktree: WorktreeInfo,
		signal: AbortSignal,
		previous: Promise<void> | undefined,
	): Promise<void> {
		await previous;
		let lock = this.worktreeLocks.get(worktree.repo);
		if (!lock) {
			lock = new Mutex();
			this.worktreeLocks.set(worktree.repo, lock);
		}
		let failure: string | undefined;
		try {
			await lock.run(async () => {
				if (!signal.aborted) await makeThreadWorktree({ worktree, signal, log: this.log });
			});
		} catch (error) {
			failure = errorMessage(error);
			// Before the failure is reported: the next message may make it again at once.
			if (!this.closing) await this.tryDiscard(r.id, () => discardWorktree(worktree));
		}
		// A cancel takes the lock too, so it comes before this (seen here) or after the worktree counts.
		await r.lock.run(async () => {
			const thread = this.ctx.store.getThread(r.id);
			if (signal.aborted || this.closing || !thread?.worktreePending) return;
			this.worktreeJobs.delete(r.id);
			if (failure !== undefined) {
				this.worktreeFailed(r, thread, failure);
				return;
			}
			this.updateThread(r.id, {
				worktreePending: undefined,
				// The project's subdirectory may not exist in the commit the worktree starts from.
				...(existsSync(thread.cwd) ? {} : { cwd: worktree.path }),
			});
			await this.drainLocked(r);
		});
		// Shutdown keeps it short: the next helmd throws the leftovers away.
		if (signal.aborted && !this.closing) await this.tryDiscard(r.id, () => discardWorktree(worktree));
	}

	/** The worktree could not be made: the thread fails and its agent is told. Its messages wait for the next one. */
	private worktreeFailed(r: ThreadRunner, thread: Thread, failure: string): void {
		const error = `could not create a worktree: ${failure}`;
		this.log.warn(`${r.id}: ${error}`);
		const deliveries = r.pending.inbox.splice(0);
		r.pending.deferred.push(...deliveries);
		this.persist(r);
		this.updateThread(r.id, { state: "error", error, pause: undefined });
		const item: ReportItem = {
			threadId: thread.id,
			name: thread.name,
			state: "error",
			text: "",
			error,
			note: "The thread never ran. A message to it tries again, with its task; or archive it.",
			time: new Date(this.clock.now()).toISOString(),
		};
		const taskNote = this.taskReportNote?.(thread.id, "error");
		if (taskNote) item.task = taskNote;
		this.guardedReport(r, thread, item, deliveries, true);
	}

	/**
	 * The thread is stopped, archived or handed over before its worktree was made: end the making and
	 * throw away what there is, in the background. The next message makes it again. Caller holds the lock.
	 */
	private cancelWorktree(threadId: string): void {
		const job = this.worktreeJobs.get(threadId);
		if (job) {
			job.abort.abort();
			return;
		}
		const thread = this.ctx.store.getThread(threadId);
		const worktree = thread?.worktree;
		if (!thread?.worktreePending || !worktree || !existsSync(worktree.path)) return;
		const abort = new AbortController();
		abort.abort();
		this.trackWorktreeJob(
			threadId,
			abort,
			this.tryDiscard(threadId, () => discardLeftovers(worktree)),
		);
	}

	private async tryDiscard(threadId: string, discard: () => Promise<void>): Promise<void> {
		try {
			await discard();
		} catch (error) {
			this.log.warn(`${threadId}: could not clean up its unfinished worktree: ${errorMessage(error)}`);
		}
	}

	/** The wake window: quiet time after the latest held notification, and its cap after the first. */
	private wakeWindow(): { quietMs: number; maxMs: number } {
		const limits = this.ctx.config().limits;
		return {
			quietMs: this.options.wakeWindowMs ?? limits.wakeWindowSeconds * 1000,
			maxMs: this.options.wakeWindowMaxMs ?? limits.wakeWindowMaxSeconds * 1000,
		};
	}

	/**
	 * Debounce an idle agent's wake-up: open (or extend) its wake window instead of starting a turn
	 * now. When the window closes (`quietMs` after the latest notification, at most `maxMs` after the
	 * first) everything waiting goes out as one turn. A message that does not wait (the user's, a
	 * schedule, a question or failure from a thread) closes the window early and takes the rest along.
	 * Returns false when the window is off or already over (deliver now). The caller holds the lock;
	 * what the window holds is already in `pending` on disk, so a restart loses nothing.
	 */
	private holdWake(r: ThreadRunner): boolean {
		if (this.closing || r.run) return false;
		const { quietMs, maxMs } = this.wakeWindow();
		if (!(quietMs > 0)) return false;
		const now = this.clock.now();
		const start = r.wakeWindowStart ?? now;
		const due = Math.min(now + quietMs, start + Math.max(0, maxMs));
		if (due <= now) {
			this.clearWakeWindow(r);
			return false;
		}
		r.wakeTimer?.clear();
		r.wakeWindowStart = start;
		r.wakeTimer = this.clock.setTimeout(() => {
			r.wakeTimer = undefined;
			r.wakeWindowStart = undefined;
			this.background(r, "deliver held notifications", async () => void (await this.drainLocked(r)));
		}, due - now);
		return true;
	}

	private clearWakeWindow(r: ThreadRunner): void {
		r.wakeTimer?.clear();
		r.wakeTimer = undefined;
		r.wakeWindowStart = undefined;
	}

	/** Whether batched reports may wake this agent now (loop guard and hourly rate limit). */
	private reportsCanWake(r: ThreadRunner): boolean {
		if (!r.pending.reports.some((item) => !item.quiet)) return false;
		const hourAgo = this.clock.now() - 60 * 60 * 1000;
		r.reportWakes = r.reportWakes.filter((t) => t > hourAgo);
		if (r.reportWakes.length < this.options.maxReportWakesPerHour) return true;
		if (!r.wakeRetryTimer) {
			const oldest = r.reportWakes[0] ?? this.clock.now();
			this.log.warn(
				`${r.id}: ${r.reportWakes.length} report wake-ups in the last hour; holding reports until ${new Date(oldest + 60 * 60 * 1000).toISOString()} or the next message`,
			);
			r.wakeRetryTimer = this.clock.setTimeout(
				() => {
					r.wakeRetryTimer = undefined;
					this.background(r, "deliver held reports", async () => void (await this.drainLocked(r)));
				},
				Math.max(1000, oldest + 60 * 60 * 1000 - this.clock.now()),
			);
		}
		return false;
	}

	private publishAgentMessage(thread: Thread, d: Delivery, outcome: DeliveryOutcome, forwardedTo?: string): void {
		if (thread.role !== "agent") return;
		this.ctx.publish({
			type: "agent.message",
			agentId: thread.agentId,
			threadId: thread.id,
			messageId: d.messageId ?? randomUUID(),
			text: truncateText(d.text),
			source: EVENT_SOURCE[d.source],
			mode: d.mode,
			delivery: outcome,
			...(d.images?.length ? { images: d.images } : {}),
			...(forwardedTo ? { forwardedTo } : {}),
		});
	}

	/** Publish `agent.message` for a delivery to an agent thread (used by the handlers). `forwardedTo`: sent to the machine that holds it. */
	announceAgentMessage(
		threadId: string,
		d: Omit<Delivery, "time">,
		outcome: DeliveryOutcome,
		forwardedTo?: string,
	): void {
		const thread = this.ctx.store.getThread(threadId);
		if (thread)
			this.publishAgentMessage(thread, { ...d, time: new Date(this.clock.now()).toISOString() }, outcome, forwardedTo);
	}

	/** Start a run with `deliveries` (plus anything deferred). The caller holds the lock and a slot. */
	private async startRunLocked(r: ThreadRunner, deliveries: Delivery[], carry: RunCarry = {}): Promise<ActiveRun> {
		const thread = this.thread(r.id);
		this.dropMootNotes(r);
		const all = [...r.pending.deferred, ...deliveries];
		r.pending.deferred = [];
		// An agent's run takes every batched thread report along.
		if (thread.role === "agent" && r.pending.reports.length > 0) {
			const items = r.pending.reports.splice(0);
			const report: Delivery = {
				text: reportMessage(items),
				mode: "queue",
				source: "report",
				time: new Date(this.clock.now()).toISOString(),
				reportThreadIds: [...new Set(items.map((item) => item.threadId))],
			};
			const results = items.flatMap((item) => (item.backgroundId ? [item.backgroundId] : []));
			if (results.length > 0) report.background = results;
			all.push(report);
			this.publishAgentMessage(thread, report, "started");
		}
		// Background results stay on disk until Pi has them: helmd stopping mid-start must not lose one.
		const results = all.filter(carriesBackground);
		if (results.length > 0) {
			r.pending.inflight = [...results];
			this.persist(r);
		}
		this.clearWakeWindow(r); // this run takes everything the window held
		this.clearIdleTimer(r);
		this.clearIdleCompact(r);
		let child: PiChild;
		try {
			child = await this.ensureChild(r, thread);
		} catch (error) {
			r.pending.inflight = [];
			this.failStart(r, all, `could not start Pi: ${errorMessage(error)}`);
			throw new HelmError(ErrorCode.PiError, `${r.id}: could not start Pi: ${errorMessage(error)}`);
		}

		// User ids of a run that helmd's restart (or a failed start) cut short go to this run.
		const carriedIds = [...new Set([...(carry.userIds ?? []), ...(r.pending.runUserIds ?? [])])];
		const run = this.newRun(all, carriedIds);
		if (thread.role === "agent") run.digestBefore = carry.digestBefore ?? this.ctx.store.getDigest(thread.agentId);
		run.starting = results;
		run.answersInWait = (thread.background?.length ?? 0) > 0 && all.some(asksThread);
		r.run = run;
		this.setRunUserIds(r, run);
		const resumed = all.some((d) => d.resume);
		this.updateThread(r.id, {
			state: "running",
			needs: undefined,
			error: undefined,
			queuedSince: undefined,
			pausedForRestart: undefined,
			resumedAfterRestart: resumed ? new Date(this.clock.now()).toISOString() : undefined,
			waitingForNetwork: undefined,
			networkError: undefined,
		});
		this.clearNetworkTimer(r);
		this.persist(r);

		let disposition: Awaited<ReturnType<PiChild["prompt"]>>;
		try {
			const prompt = promptFor(this.ctx.paths.attachments, all);
			disposition = await withTimeoutUnlessPaused(
				child.prompt(prompt.text, "followUp", prompt.images),
				this.options.commandTimeoutMs,
				"Pi did not accept the prompt in time",
				() => child.compacting === true,
				this.clock,
			);
		} catch (error) {
			if (r.run === run) r.run = undefined;
			run.finished = true;
			run.resolveEnded();
			r.pending.inflight = [];
			this.failStart(r, all, `Pi refused the message: ${errorMessage(error)}`);
			throw new HelmError(ErrorCode.PiError, `${r.id}: Pi refused the message: ${errorMessage(error)}`);
		}
		if (run.starting.length > 0) {
			run.starting = [];
			this.saveInflight(r);
		}
		if (disposition === "handled" && r.run === run && !child.busy) {
			// An extension consumed the prompt; no run started.
			r.run = undefined;
			run.finished = true;
			run.resolveEnded();
			this.slots.release(r.id);
			this.updateThread(r.id, { state: "idle" });
			this.armIdleTimer(r);
			return run;
		}
		// The run is under way (its finishRun waits for our lock): give it the carried report files.
		run.reportFiles.unshift(...r.reportFiles.splice(0), ...(carry.reportFiles ?? []));
		return run;
	}

	/** A failed run or start: when the error is about the profile's login, record it (`profiles/auth-health.ts`). */
	private noteAuthFailure(thread: Thread, message: string): void {
		const profile = this.ctx.store.getAgent(thread.agentId)?.profile;
		const { provider } = thread.model;
		authHealthFor(this.ctx).report(profile, authErrorProvider(message, provider), message, thread.id, provider);
	}

	/**
	 * After the user signed in again (`profile.retry`): restart the threads of the profile that
	 * stopped in `error` on a login problem. Each gets a short note and goes on with what it kept.
	 */
	async retryAuthFailed(profileId: string): Promise<string[]> {
		const resumed: string[] = [];
		for (const thread of this.ctx.store.listThreads()) {
			if (thread.state !== "error" || !thread.error || thread.heldBy) continue;
			const agent = this.ctx.store.getAgent(thread.agentId);
			if (!agent || agent.state === "archived" || (agent.profile ?? MAIN_PROFILE_ID) !== profileId) continue;
			if (!classifyAuthError(thread.error)) continue;
			const r = this.runner(thread.id);
			await r.lock.run(async () => {
				if (!r.pending.inbox.some((d) => d.login)) {
					const note: Delivery = {
						text: RESUME_AFTER_LOGIN_NOTE,
						mode: "queue",
						source: "system",
						time: new Date(this.clock.now()).toISOString(),
						login: true,
					};
					r.pending.inbox.unshift(note, ...r.pending.deferred.splice(0));
					this.persist(r);
				}
				this.updateThread(r.id, { state: "interrupted", error: undefined });
				await this.drainLocked(r);
			});
			resumed.push(thread.id);
		}
		return resumed;
	}

	/** A run could not start: keep the messages, release the slot, and set `error` (`isStartFailure`). */
	private failStart(r: ThreadRunner, kept: Delivery[], message: string): void {
		this.slots.release(r.id);
		if (this.closing) {
			// Shutdown stopped the child mid-start: deliver these after the restart.
			r.pending.inbox.unshift(...kept);
			this.persist(r);
			return;
		}
		r.pending.deferred.unshift(...kept);
		this.persist(r);
		// A child that refused or never answered the prompt may still be alive: stop it when idle.
		this.armIdleTimer(r);
		const thread = this.ctx.store.getThread(r.id);
		if (!thread) return;
		this.log.warn(`${r.id}: ${message}`);
		this.noteAuthFailure(thread, message);
		const after = this.updateThread(r.id, { state: "error", error: message, queuedSince: undefined });
		if (thread.state === "error") {
			// Already in error: updateThread published nothing, but a message that waited for this
			// start failed again, and whoever sent it should hear so.
			this.ctx.publish({
				type: "thread.state",
				agentId: after.agentId,
				threadId: after.id,
				state: "error",
				prev: "error",
				error: message,
			});
		}
		if (after.role === "thread") {
			const item: ReportItem = {
				threadId: after.id,
				name: after.name,
				state: "error",
				text: "",
				error: message,
				note: "Its messages are kept and will be delivered with the next one.",
				time: new Date(this.clock.now()).toISOString(),
			};
			if (r.reportFiles.length > 0) item.files = r.reportFiles.splice(0);
			this.guardedReport(r, after, item, kept, true);
		}
	}

	private newRun(deliveries: Delivery[], carriedUserIds: string[] = []): ActiveRun {
		let resolveEnded!: () => void;
		const ended = new Promise<void>((resolve) => {
			resolveEnded = resolve;
		});
		const now = this.clock.now();
		return {
			id: ++this.runSeq,
			startedAt: now,
			lastActivity: now,
			deliveries: [...deliveries],
			queued: [],
			carriedUserIds,
			starting: [],
			answersInWait: false,
			dialogNoticeSent: false,
			reportFiles: [],
			threadTouched: [],
			finished: false,
			probing: false,
			idleProbes: 0,
			ended,
			resolveEnded,
		};
	}

	private saveInflight(r: ThreadRunner): void {
		const run = r.run;
		r.pending.inflight = run ? this.unconsumed(r, run) : [];
		this.persist(r);
	}

	/**
	 * Record (for the next persist) the user message ids `run` answers, or forget them (`undefined`):
	 * after a helmd restart cut the run short, the next run answers them (startRunLocked).
	 */
	private setRunUserIds(r: ThreadRunner, run: ActiveRun | undefined): void {
		const ids = run ? runUserIds(run) : [];
		if (ids.length > 0) r.pending.runUserIds = ids;
		else delete r.pending.runUserIds;
	}

	/** Messages queued into the run that Pi has not consumed, as far as helmd can tell. */
	private unconsumed(r: ThreadRunner, run: ActiveRun): Delivery[] {
		if (run.starting.length > 0) return [...run.starting, ...run.queued];
		if (!r.lastQueue) return [...run.queued]; // no queue_update seen (fake child): assume none consumed
		const left = [...r.lastQueue.steering, ...r.lastQueue.followUp];
		return run.queued.filter((d) => {
			const i = left.indexOf(d.text);
			if (i === -1) return false;
			left.splice(i, 1);
			return true;
		});
	}

	// ------------------------------------------------------------ interrupt, stop, abort

	private async interruptLocked(r: ThreadRunner, run: ActiveRun, d: Delivery): Promise<DeliveryOutcome> {
		run.abortReason = "interrupt";
		const carried = await this.abortLocked(r, run);
		const userIds = [
			...run.carriedUserIds,
			...run.deliveries.filter((x) => x.source === "user" && x.messageId).map((x) => x.messageId as string),
		];
		// The slot is still ours: finishRun for the aborted run runs after us and sees the new run.
		if (!this.slots.tryAcquire(r.id, this.thread(r.id).agentId)) this.slots.forceHold(r.id, this.thread(r.id).agentId);
		// The replacement run answers the same user messages, compares needs-you with the digest
		// from before the interrupted run, and lists the report files it wrote.
		const carry: RunCarry = { userIds, reportFiles: run.reportFiles.splice(0) };
		if (run.digestBefore) carry.digestBefore = run.digestBefore;
		try {
			await this.startRunLocked(r, [d], carry);
		} catch (error) {
			r.pending.deferred.push(...carried);
			r.reportFiles.push(...(carry.reportFiles ?? []));
			this.persist(r);
			throw error;
		}
		// Messages that were queued behind the aborted run follow the new message.
		const next = r.run;
		const child = r.child;
		for (const q of carried) {
			if (!next || !child || child.status !== "ready") {
				r.pending.deferred.push(q);
				continue;
			}
			try {
				const prompt = promptFor(this.ctx.paths.attachments, [q]);
				const disposition = await withTimeoutUnlessPaused(
					child.prompt(prompt.text, "followUp", prompt.images),
					this.options.commandTimeoutMs,
					"Pi did not accept a carried message in time",
					() => child.compacting === true,
					this.clock,
				);
				next.deliveries.push(q);
				if (disposition === "queued") next.queued.push(q);
			} catch {
				r.pending.deferred.push(q);
			}
		}
		this.saveInflight(r);
		return "interrupted";
	}

	/**
	 * Abort the current run: take back queued messages (`clear_queue`), then `abort`. If Pi does
	 * not answer in time, kill the child. Returns the messages taken back. Caller holds the lock.
	 */
	private async abortLocked(r: ThreadRunner, run: ActiveRun): Promise<Delivery[]> {
		const child = r.child;
		if (child?.status !== "ready") return [];
		const carried = await this.clearQueueLocked(r, run);
		try {
			await withTimeout(child.abort(), this.options.commandTimeoutMs, "abort timed out", this.clock);
		} catch (error) {
			this.log.warn(`${r.id}: abort failed (${errorMessage(error)}); stopping the process`);
			await this.killChild(r, `helm could not abort the run (${errorMessage(error)})`);
		}
		return carried;
	}

	/** Take back what is queued in Pi for the run (`clear_queue`). Returns those messages. Caller holds the lock. */
	private async clearQueueLocked(r: ThreadRunner, run: ActiveRun): Promise<Delivery[]> {
		const child = r.child;
		if (child?.status !== "ready" || run.queued.length === 0) return [];
		let carried: Delivery[] = [];
		try {
			const cleared = await withTimeout(
				child.command<{ steering?: string[]; followUp?: string[] } | undefined>({ type: "clear_queue" }),
				this.options.commandTimeoutMs,
				"clear_queue timed out",
				this.clock,
			);
			const texts = [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])];
			carried = run.queued.filter((d) => {
				const i = texts.indexOf(d.text);
				if (i === -1) return false;
				texts.splice(i, 1);
				return true;
			});
			run.queued = run.queued.filter((d) => !carried.includes(d));
			run.deliveries = run.deliveries.filter((d) => !carried.includes(d));
		} catch (error) {
			this.log.warn(`${r.id}: clear_queue failed: ${errorMessage(error)}`);
		}
		return carried;
	}

	/**
	 * Stop a thread's run (thread.stop, agent archive, release). Messages waiting for it are
	 * kept for its next run. Caller holds the lock.
	 */
	async stopLocked(r: ThreadRunner, by: Actor, reason: "stop" | "release" = "stop"): Promise<void> {
		// Stopped or released on purpose: a pause no longer applies, nor resumes it by itself.
		const before = this.ctx.store.getThread(r.id);
		if (before?.pausedForRestart || before?.pause) {
			this.updateThread(r.id, {
				pausedForRestart: undefined,
				pause: undefined,
				...(before.state === "paused" ? { state: "stopped" as const } : {}),
			});
		}
		this.cancelWorktree(r.id);
		// Nor does a wait for the network.
		this.cancelNetworkWait(r);
		if (this.slots.cancel(r.id) || r.pending.inbox.length > 0) {
			// A stop keeps waiting messages for the next run; a release delivers them on reclaim.
			if (reason === "stop") r.pending.deferred.push(...r.pending.inbox.splice(0));
			const thread = this.ctx.store.getThread(r.id);
			if (thread?.queuedSince) this.updateThread(r.id, { queuedSince: undefined });
		}
		const run = r.run;
		if (run) {
			run.abortReason = reason;
			run.stoppedBy = by;
			const carried = await this.abortLocked(r, run);
			// After a stop they ride with the next message; after a release they go out on reclaim.
			if (reason === "release") r.pending.inbox.push(...carried);
			else r.pending.deferred.push(...carried);
			if (run.settled) await this.finishRun(r, run);
			else await this.endRunWithoutSettle(r, run, "stopped");
		}
		this.persist(r);
	}

	/** Stop a thread (thread.stop). */
	async stopThread(threadId: string, by: Actor): Promise<Thread> {
		const r = this.runner(threadId);
		return r.lock.run(async () => {
			const slept = !r.run && this.waitsInBackground(r).length > 0;
			await this.stopLocked(r, by);
			const thread = this.thread(threadId);
			// Its report was held for the wait, and a background result does not wake a stopped thread.
			if (slept && by === "user" && thread.state !== "archived") this.reportStop(r, thread);
			if (thread.state !== "archived" && thread.state !== "stopped") this.updateThread(threadId, { state: "stopped" });
			this.armIdleTimer(r);
			return this.thread(threadId);
		});
	}

	/**
	 * Hand the session file to another program: no child runs for the thread until `reclaim`.
	 * With `waitForTurn`, the current run finishes first; otherwise it is aborted.
	 */
	async release(threadId: string, heldBy: string, waitForTurn: boolean): Promise<Thread> {
		const r = this.runner(threadId);
		this.updateThread(threadId, { heldBy });
		if (waitForTurn) {
			for (let guard = 0; r.run && guard < 100; guard++) await r.run.ended;
		}
		return r.lock.run(async () => {
			// Only a run cut short makes the thread `stopped`; an idle (or waiting, or failed)
			// thread keeps its state, so it looks the same again after `reclaim`.
			const wasRunning = r.run !== undefined || this.thread(threadId).state === "running";
			await this.stopLocked(r, "user", "release");
			await this.stopChild(r);
			const thread = this.thread(threadId);
			if (wasRunning && thread.state !== "stopped") this.updateThread(threadId, { state: "stopped" });
			return this.thread(threadId);
		});
	}

	/**
	 * Give a released thread back; deliver what waited. With `onlyIfHeldBy`, only when that holder
	 * still holds it (a vanished holder's thread, not one opened again meanwhile).
	 */
	async reclaim(threadId: string, onlyIfHeldBy?: string): Promise<{ thread: Thread; delivered: number }> {
		const r = this.runner(threadId);
		return r.lock.run(async () => {
			if (onlyIfHeldBy !== undefined && this.thread(threadId).heldBy !== onlyIfHeldBy)
				return { thread: this.thread(threadId), delivered: 0 };
			const timer = this.holdChecks.get(threadId);
			timer?.clear();
			this.holdChecks.delete(threadId);
			this.updateThread(threadId, { heldBy: undefined });
			const delivered = r.pending.inbox.length;
			await this.drainLocked(r); // also held thread reports of an agent
			return { thread: this.thread(threadId), delivered };
		});
	}

	/**
	 * The holder of a released thread is gone without `thread.reclaim` (its connection closed, or
	 * helmd restarted). Take the thread back once no process uses its session file any more (the
	 * interactive Pi of `helm open` may outlive the CLI), checking again later while one does. Never
	 * two writers: a failed check counts as "in use".
	 */
	holderGone(threadId: string, heldBy: string, attempt = 0): void {
		if (this.closing || this.ctx.store.getThread(threadId)?.heldBy !== heldBy) return;
		const existing = this.holdChecks.get(threadId);
		existing?.clear();
		const delay = HOLD_CHECK_DELAYS_MS[Math.min(attempt, HOLD_CHECK_DELAYS_MS.length - 1)] ?? 60_000;
		const timer = this.clock.setTimeout(() => {
			this.holdChecks.delete(threadId);
			void this.checkHold(threadId, heldBy, attempt).catch((error: unknown) =>
				this.log.error(`${threadId}: could not take the thread back from ${heldBy}`, error),
			);
		}, delay);
		this.holdChecks.set(threadId, timer);
	}

	private async checkHold(threadId: string, heldBy: string, attempt: number): Promise<void> {
		const thread = this.ctx.store.getThread(threadId);
		if (this.closing || !thread || thread.heldBy !== heldBy) return;
		const inUse = await this.options.sessionInUse(thread.sessionFile).catch(() => true);
		if (this.closing || this.ctx.store.getThread(threadId)?.heldBy !== heldBy) return;
		if (inUse) {
			if (attempt === 0) this.log.info(`${threadId}: ${heldBy} is gone, but its session file is still in use; waiting`);
			this.holderGone(threadId, heldBy, attempt + 1);
			return;
		}
		this.log.warn(`${threadId}: ${heldBy} is gone without giving the thread back; taking it back`);
		await this.reclaim(threadId, heldBy);
	}

	/**
	 * Stop the run and the process and refuse further messages (thread.archive, agent delete).
	 * Returns the messages that would be dropped; `forget` drops them, `unretire` undoes this.
	 */
	async retire(threadId: string, by: Actor): Promise<{ dropped: Delivery[] }> {
		if (!this.ctx.store.getThread(threadId)) return { dropped: [] };
		const r = this.runner(threadId);
		// From now on deliveries are refused, also those already waiting for the lock.
		r.retired = true;
		return r.lock.run(async () => {
			try {
				await this.stopLocked(r, by);
				await this.stopChild(r);
			} catch (error) {
				r.retired = false; // not archived after all: accept messages again
				throw error;
			}
			this.clearTimers(r);
			return { dropped: [...r.pending.inbox, ...r.pending.deferred, ...r.pending.inflight] };
		});
	}

	/** The thread is archived (or gone): drop its runner and token. */
	forget(threadId: string): void {
		const r = this.runners.get(threadId);
		if (r) {
			this.clearTimers(r);
			r.retired = true;
			const { reports, reported } = r.pending;
			r.pending = { ...emptyPending(), reports, ...(reported ? { reported } : {}) };
			this.persist(r);
		}
		this.runners.delete(threadId);
		this.ctx.tokens.revoke(threadId);
	}

	/** Archiving failed after `retire`: accept messages again. */
	unretire(threadId: string): void {
		const r = this.runners.get(threadId);
		if (r) r.retired = false;
	}

	/** Stop a thread's run and process but keep its messages (agent archive). */
	async park(threadId: string, by: Actor): Promise<void> {
		const r = this.runners.get(threadId);
		if (!r) return;
		await r.lock.run(async () => {
			// Like a release: waiting messages stay in the inbox for after unarchive.
			await this.stopLocked(r, by, "release");
			await this.stopChild(r);
			const thread = this.ctx.store.getThread(threadId);
			if (thread && thread.state === "running") this.updateThread(threadId, { state: "stopped" });
		});
	}

	/** After unarchive: deliver what waited. */
	resume(threadId: string): void {
		const r = this.runner(threadId);
		this.background(r, "resume", async () => void (await this.drainLocked(r)));
	}

	/**
	 * The agent moved to another profile: stop the thread's run now, if it has one, and its Pi, so no
	 * further call is made on the old profile's login. Messages waiting for the run are kept for the
	 * next one, which starts on the new profile.
	 */
	async switchProfile(threadId: string): Promise<void> {
		const r = this.runners.get(threadId);
		if (!r) return;
		await r.lock.run(async () => {
			if (r.run) {
				await this.stopLocked(r, "helm");
				const thread = this.ctx.store.getThread(threadId);
				if (thread && thread.state === "running") this.updateThread(threadId, { state: "stopped" });
				this.log.info(`${threadId}: run stopped, its agent moved to another profile`);
			}
			await this.stopChild(r);
		});
	}

	/** Model or thinking changed: restart the process before the next run. */
	restartBeforeNextRun(threadId: string): void {
		const r = this.runners.get(threadId);
		if (!r) return;
		if (r.run) {
			r.restartAfterRun = true;
			return;
		}
		// Checked again under the lock: a run may start (or be starting) before this runs.
		this.background(r, "restart", async () => {
			if (r.run) r.restartAfterRun = true;
			else await this.stopChild(r);
		});
	}

	// ------------------------------------------------------------ children

	private async ensureChild(r: ThreadRunner, thread: Thread): Promise<PiChild> {
		const claude = this.claudeProviderOf(thread);
		// A child keeps the provider it started with; once the profile signed in to Claude another way
		// (an account instead of a key, say), the next run starts a new one. A run is never cut short.
		if (r.child && r.child.status === "ready" && (r.run || r.childClaude === claude)) return r.child;
		if (r.child) await this.stopChild(r);
		if (thread.worktreePending) throw new Error("its worktree is not made yet");
		if (!existsSync(thread.cwd)) throw new Error(`working directory ${thread.cwd} does not exist`);
		const config = this.ctx.config();
		const paths = this.ctx.paths;
		// Profile secrets first: a `<PROVIDER>_API_KEY` one is written into the profile's auth.json,
		// which the login check in `piDirEnv` then sees.
		const secretEnv = await materializeProfileSecrets(
			this.ctx,
			secretsRegistryOf(this.ctx),
			this.ctx.store.getAgent(thread.agentId)?.profile,
		);
		const piDir = this.piDirEnv(thread);
		// The login this Pi runs on, for the usage ledger (the agent may move to another profile later).
		const childProfile = this.ctx.store.getAgent(thread.agentId)?.profile ?? MAIN_PROFILE_ID;
		if (thread.profile !== childProfile) this.updateThread(thread.id, { profile: childProfile });
		const env: Record<string, string> = {
			...this.extraChildEnv(thread),
			...secretEnv,
			...piDir.env,
			...(thread.role === "agent" || thread.role === "thread" ? cacheRetentionEnv(config, thread.role) : {}),
			[ENV.role]: thread.role,
			[ENV.home]: paths.home,
			[ENV.socket]: paths.socket,
			[ENV.threadId]: thread.id,
			[ENV.agentId]: thread.agentId,
			[LEGACY_ENV.agentId]: thread.agentId,
			[ENV.token]: this.ctx.tokens.issue(thread.id),
		};
		const piBin = process.env[ENV.piBin];
		const child = this.ctx.piChildFactory({
			sessionFile: thread.sessionFile,
			cwd: thread.cwd,
			model: thread.model,
			thinking: thread.thinking,
			env,
			command: piBin && piBin.length > 0 ? piBin : config.pi.command,
			// Threads leave out `pi.threadExcludeTools`, agents `pi.agentExcludeTools`; Pi keeps the last
			// `--exclude-tools`, so one in `threadArgs`/`agentArgs` replaces it.
			extraArgs: [
				...config.pi.extraArgs,
				...(thread.role === "agent"
					? [...agentExcludeToolArgs(config), ...config.pi.agentArgs]
					: [...threadExcludeToolArgs(config), ...config.pi.threadArgs]),
			],
			extensions: this.options.extensionPath ? [this.options.extensionPath] : [],
			name: `${thread.name} (${thread.id})`,
			startTimeoutMs: this.options.startTimeoutMs,
			dialogHandler: cancelDialog,
		});
		r.child = child;
		// The generated agent directory stays (no GC) while this Pi runs.
		const release = leasePiDir(piDir.dir);
		child.on((event) => {
			if (event.type === "exit") release();
		});
		r.childGeneration = this.codeGeneration;
		r.childClaude = claude;
		r.lastQueue = undefined;
		r.killNote = undefined;
		r.childOff = child.on((event) => {
			try {
				this.onChildEvent(r, child, event);
			} catch (error) {
				this.log.error(`${r.id}: handling ${event.type} failed`, error);
			}
		});
		try {
			await withTimeout(child.start(), this.options.startTimeoutMs + 5000, "Pi did not start in time", this.clock);
		} catch (error) {
			if (r.child === child) {
				r.child = undefined;
				r.childOff?.();
				r.childOff = undefined;
			}
			await settleWithin(
				child.stop({ timeoutMs: this.options.stopTimeoutMs }).catch(() => undefined),
				this.options.stopTimeoutMs + this.options.killWaitMs,
				this.clock,
			);
			throw error;
		}
		this.log.info(`${r.id}: started Pi (pid ${child.pid ?? "?"})`);
		return child;
	}

	/** The provider the thread's profile runs Claude on now. */
	private claudeProviderOf(thread: Thread): string {
		return claudeProvider(
			this.ctx.paths,
			this.ctx.store.getAgent(thread.agentId)?.profile,
			loadProviderMap(this.ctx.paths.configLocal),
		);
	}

	/** `options.childEnv` for agent and threads; nothing when it fails (logged). */
	private extraChildEnv(thread: Thread): Record<string, string> {
		if (!this.options.childEnv || (thread.role !== "agent" && thread.role !== "thread")) return {};
		try {
			return this.options.childEnv(thread);
		} catch (error) {
			this.log.warn(`${thread.id}: extra child environment failed`, errorMessage(error));
			return {};
		}
	}

	/** How a thread's calls are paid for; "other" when the lookup fails. */
	private billingOf(thread: Thread): UsageBilling {
		try {
			return this.options.billing(thread);
		} catch (error) {
			this.log.warn(`${thread.id}: billing lookup failed`, errorMessage(error));
			return "other";
		}
	}

	/**
	 * The Pi agent directory for a thread's Pi process (`PI_CODING_AGENT_DIR`): its agent's profile
	 * and MCP servers (config.json's Helm-wide `pi.mcp`, then the agent's own), a generated
	 * directory when they change anything (`src/store/pi-dirs.ts`), nothing for `main` without
	 * changes. A profile that no longer exists fails the start rather than quietly running on other
	 * credentials.
	 */
	private piDirEnv(thread: Thread): { env: Record<string, string>; dir?: string } {
		const agent = this.ctx.store.getAgent(thread.agentId);
		const profile = agent?.profile;
		if (
			profile !== undefined &&
			profile !== MAIN_PROFILE_ID &&
			!readProfiles(this.ctx.paths).profiles.some((c) => c.id === profile)
		)
			throw new Error(
				`profile ${profile} of agent ${thread.agentId} does not exist; pick another: helm agent set ${thread.agentId} --profile <id>`,
			);
		// No borrowing: a profile without its own credential for the model's provider does not start.
		const missing = missingModelLogin(
			this.ctx.paths,
			profile,
			thread.model.provider,
			loadProviderMap(this.ctx.paths.configLocal),
		);
		if (missing) throw new Error(missing);
		const result = piChildEnv(this.ctx.paths, {
			profileId: profile,
			helm: this.ctx.config().pi.mcp,
			agent: agent?.pi?.mcp,
		});
		for (const warning of result.warnings) this.log.warn(`${thread.id}: MCP servers: ${warning}`);
		return result;
	}

	/** Stop the child process (if any). The run, if one is tracked, must be handled by the caller. */
	private async stopChild(r: ThreadRunner): Promise<void> {
		this.clearIdleTimer(r);
		const child = r.child;
		if (!child) return;
		r.child = undefined;
		r.childOff?.();
		r.childOff = undefined;
		r.restartAfterRun = false;
		const ok = await settleWithin(
			child.stop({ timeoutMs: this.options.stopTimeoutMs }).catch(() => undefined),
			this.options.stopTimeoutMs + this.options.killWaitMs,
			this.clock,
		);
		if (!ok) this.log.warn(`${r.id}: Pi process (pid ${child.pid ?? "?"}) did not exit in time; abandoned`);
	}

	/** Kill a child that misbehaves; its run (if any) ends with `error`. Caller holds the lock. */
	private async killChild(r: ThreadRunner, note: string): Promise<void> {
		const run = r.run;
		await this.stopChild(r);
		if (run && !run.finished) {
			if (run.settled) await this.finishRun(r, run);
			else await this.endRunWithoutSettle(r, run, note);
		}
	}

	private onChildEvent(r: ThreadRunner, child: PiChild, event: PiChildEvent): void {
		if (r.child !== child) return; // a stale child
		this.tellWatchers(r.id, event);
		const run = r.run;
		switch (event.type) {
			case "pi_event":
				if (run) run.lastActivity = this.clock.now();
				if (event.event.type === "compaction_start") r.compacting = true;
				else if (event.event.type === "compaction_end") {
					r.compacting = false;
					if (r.pauseAfterCompaction) {
						r.pauseAfterCompaction = false;
						this.background(r, "stop for restart", () => this.stopForRestartLocked(r));
					}
				}
				if (event.event.type === "tool_execution_start" || event.event.type === "tool_execution_end") {
					// SAFETY: tool_execution_* events carry the tool call's id (Pi docs/rpc.md).
					const id = String((event.event as unknown as { toolCallId?: unknown }).toolCallId ?? "");
					if (event.event.type === "tool_execution_start") r.openTools.add(id);
					else {
						r.openTools.delete(id);
						this.ctx.lifecycle.quietMayHaveChanged();
					}
				}
				if (event.event.type === "queue_update") {
					// SAFETY: a queue_update event carries the complete current queues as string arrays (Pi docs/json.md).
					const q = event.event as unknown as { steering?: string[]; followUp?: string[] };
					r.lastQueue = { steering: q.steering ?? [], followUp: q.followUp ?? [] };
					if (run && run.queued.length > 0) this.saveInflight(r);
				}
				return;
			case "run_start":
				if (run) {
					run.lastActivity = this.clock.now();
					return;
				}
				// A run Pi started on its own (a prompt that raced a settle, or an extension).
				this.beginUntrackedRun(r);
				return;
			case "answer_end":
				if (this.ctx.store.getThread(r.id)?.role === "thread") this.keepAnswer(r, event.text);
				else if (run) this.publishAnswer(r, run, event.text, event.next);
				return;
			case "settled": {
				const current = run ?? this.newRun([]);
				r.run = undefined;
				r.openTools.clear();
				current.settled = event.run;
				current.answers = r.pending.answers?.length ?? 0;
				this.ctx.lifecycle.quietMayHaveChanged();
				this.background(r, "finish run", () => this.finishRun(r, current));
				return;
			}
			case "exit": {
				r.child = undefined;
				r.childOff?.();
				r.childOff = undefined;
				r.compacting = false;
				r.openTools.clear();
				this.clearIdleTimer(r);
				if (!run) {
					if (!event.expected) this.log.warn(`${r.id}: idle Pi process exited (code ${event.code})`);
					return;
				}
				r.run = undefined;
				const note = r.killNote ?? `${crashNote(event.code, event.signal)}${tail(event.stderrTail)}`;
				this.log.warn(`${r.id}: Pi exited during a run: ${note}`);
				this.background(r, "end crashed run", () =>
					run.settled ? this.finishRun(r, run) : this.endRunWithoutSettle(r, run, note),
				);
				return;
			}
			case "dialog": {
				const thread = this.ctx.store.getThread(r.id);
				const title = (event.request as { title?: string }).title ?? event.request.method;
				this.log.info(`${r.id}: cancelled a ${event.request.method} dialog ("${title}")`);
				if (!thread || !run || run.dialogNoticeSent || child.status !== "ready") return;
				run.dialogNoticeSent = true;
				void child
					.prompt(dialogNotice(thread, title), "steer")
					.catch((error: unknown) => this.log.warn(`${r.id}: could not send the dialog notice`, errorMessage(error)));
				return;
			}
			case "error":
				if (event.source !== "model") this.log.warn(`${r.id}: ${event.source} error: ${event.message}`);
				return;
			case "log":
				if (event.message.includes("GUARD")) this.log.warn(`${r.id}: ${event.message}`);
				else this.log.info(`${r.id}: ${event.message}`);
				return;
			case "ui":
				return;
		}
	}

	private beginUntrackedRun(r: ThreadRunner): void {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread) return;
		const run = this.newRun(r.attach.splice(0));
		if (thread.role === "agent") run.digestBefore = this.ctx.store.getDigest(thread.agentId);
		run.reportFiles.push(...r.reportFiles.splice(0));
		r.run = run;
		this.clearIdleTimer(r);
		this.clearIdleCompact(r);
		if (!this.slots.tryAcquire(r.id, thread.agentId)) this.slots.forceHold(r.id, thread.agentId);
		this.slots.cancel(r.id);
		if (thread.queuedSince) this.updateThread(r.id, { queuedSince: undefined });
		if (thread.state !== "running") this.updateThread(r.id, { state: "running", needs: undefined, error: undefined });
		// Paused, or a restart pauses every thread: this run pauses at its first step boundary too.
		if (this.restartPausing || thread.pause || this.handingOver.has(thread.agentId)) {
			const reason = thread.pause?.reason ?? "restart";
			this.background(r, "pause an untracked run", async () => void (await this.pauseThreadLocked(r, reason)));
		}
	}

	// ------------------------------------------------------------ end of a run

	/** A run ended without `agent_settled`: the process died or helm gave up on it. */
	private async endRunWithoutSettle(r: ThreadRunner, run: ActiveRun, note: string): Promise<void> {
		if (run.finished) return;
		run.finished = true;
		if (r.run === run) r.run = undefined;
		// A crashed run ends with `error` (the user is told); a shutdown or a pause keeps the ids for the
		// run that resumes it.
		const paused = run.abortReason === "pause";
		if (!r.run && !this.closing && !paused) this.setRunUserIds(r, undefined);
		const lost = this.unconsumedForCrash(r, run);
		r.pending.deferred.push(...lost);
		r.pending.inflight = [];
		this.persist(r);
		const thread = this.ctx.store.getThread(r.id);
		if (!r.run) this.slots.release(r.id);
		run.resolveEnded();
		if (!thread || thread.state === "archived") return;
		if (paused) {
			if (!r.run) await this.pausedLocked(r);
			return;
		}
		if (this.closing) return; // stays `running`; the next start marks it interrupted
		if (run.abortReason === "stop" || run.abortReason === "release") {
			if (!r.run) this.updateThread(r.id, { state: "stopped" });
			if (run.abortReason === "stop" && run.stoppedBy === "user") this.reportStop(r, thread);
			return;
		}
		if (r.run) return;
		const message = run.abortReason === "timeout" ? this.timeoutMessage() : note;
		const after = this.updateThread(r.id, { state: "error", error: message });
		if (after.role === "thread") {
			const item: ReportItem = {
				threadId: after.id,
				name: after.name,
				state: "error",
				...reportTexts(r.pending.answers ?? []),
				error: message,
				time: new Date(this.clock.now()).toISOString(),
			};
			if (lost.length > 0) item.note = `${lost.length} message(s) queued for it are kept and go with the next one.`;
			this.guardedReport(r, after, item, run.deliveries, true);
			this.answersReported(r);
		}
		if (r.pending.inbox.length > 0) await this.drainLocked(r);
	}

	private unconsumedForCrash(r: ThreadRunner, run: ActiveRun): Delivery[] {
		return this.unconsumed(r, run);
	}

	private timeoutMessage(): string {
		return `The run took longer than ${Math.round(this.options.turnTimeoutMs / 60000)} minutes; helm aborted it.`;
	}

	/** The run settled. Caller holds the lock. Idempotent. */
	private async finishRun(r: ThreadRunner, run: ActiveRun): Promise<void> {
		if (run.finished) return;
		run.finished = true;
		if (r.run === run) r.run = undefined;
		const settled = run.settled;
		try {
			await this.finishRunInner(r, run, settled);
		} finally {
			run.resolveEnded();
		}
	}

	private async finishRunInner(r: ThreadRunner, run: ActiveRun, settled: SettledRun | undefined): Promise<void> {
		const before = this.ctx.store.getThread(r.id);
		if (!before) {
			this.slots.release(r.id);
			return;
		}
		// Usage and the reply are recorded for every run, aborted or not.
		const usage = runUsage(settled, this.billingOf(before));
		const text = settled?.text ?? "";
		const kept = before.role === "thread" ? (r.pending.answers ?? []).slice(0, run.answers ?? 0) : [];
		const answers = [...kept, settled?.tailText ?? text].filter((t) => t.length > 0);
		// A thread's last reply is what its report says: every answer since the last one.
		const reply = kept.length > 0 ? joinAnswers(answers, LAST_REPLY_MAX_CHARS) : truncateText(text);
		if (kept.length > 0) r.pending.reported = answers;
		else if (text) delete r.pending.reported;
		const patch: Partial<Thread> = {
			usage: addUsage(before.usage, usage),
			lastTurnAt: new Date(this.clock.now()).toISOString(),
		};
		if (reply) patch.lastReply = reply;
		let thread = this.ctx.store.updateThread(r.id, patch);
		// Helm's extension stopped the run at a step boundary because the thread is paused.
		if (!run.abortReason && settled?.aborted && thread.pause) run.abortReason = "pause";
		const aborted = settled?.aborted === true || run.abortReason !== undefined;
		this.ctx.publish({
			type: "thread.reply",
			agentId: thread.agentId,
			threadId: thread.id,
			role: thread.role,
			text: reply,
			aborted,
			usage,
		});

		// Messages that Pi queued but never ran (a follow-up that raced the end of the run).
		const stranded = await this.recoverStranded(r, run);
		if (!r.run) r.pending.inflight = [];
		// The run failed on a network error: it resumes once the network is back (up to the limit).
		const networkWait =
			!aborted &&
			!this.closing &&
			settled?.errorMessage !== undefined &&
			isNetworkError(settled.errorMessage) &&
			(r.pending.networkResumes ?? 0) < MAX_NETWORK_RESUMES;
		// The run failed because another Pi process held the credential-store lock: retry it shortly.
		const lockWait =
			!networkWait &&
			!aborted &&
			!this.closing &&
			settled?.errorMessage !== undefined &&
			isCredentialLockError(settled.errorMessage) &&
			r.lockRetries < MAX_LOCK_RETRIES;
		// This run answered its user messages (a shutdown that cut it short keeps them for the next start,
		// and a run that resumes after a network error answers them then).
		const paused = run.abortReason === "pause";
		if (!r.run && !(this.closing && aborted) && !paused && !networkWait && !lockWait) this.setRunUserIds(r, undefined);
		this.persist(r);

		const newRun = r.run !== undefined;
		if (paused) {
			// Paused at a step boundary: no report and no agent reply; the resume continues the turn.
			if (!newRun) {
				this.slots.release(r.id);
				r.pending.inbox.unshift(...stranded);
				if (run.reportFiles.length > 0) r.reportFiles.push(...run.reportFiles.splice(0));
				this.persist(r);
				if (this.ctx.store.getThread(r.id)?.state !== "archived") await this.pausedLocked(r);
			}
			return;
		}
		if (run.abortReason === "interrupt") {
			if (!newRun && !this.slots.isWaiting(r.id)) this.slots.release(r.id);
			// Report files written after interruptLocked handed the others on go to the next report.
			if (run.reportFiles.length > 0) (r.run?.reportFiles ?? r.reportFiles).push(...run.reportFiles.splice(0));
			return; // the interrupting message runs next (or failed and set the state itself)
		}
		if (this.closing && aborted) return; // shutdown cut it short: stays `running` → interrupted on restart
		if (networkWait) {
			// No report and no agent reply for the failed attempt; the resume continues the turn.
			if (!newRun) {
				this.slots.release(r.id);
				r.pending.inbox.unshift(...stranded);
				if (run.reportFiles.length > 0) r.reportFiles.push(...run.reportFiles.splice(0));
				if (thread.state !== "archived") this.waitForNetwork(r, settled?.errorMessage ?? "network error");
				else this.persist(r);
			}
			this.armIdleTimer(r);
			return;
		}
		if (lockWait) {
			// Same as a network wait: no report and no agent reply; the retry continues the turn.
			if (!newRun) {
				this.slots.release(r.id);
				r.pending.inbox.unshift(...stranded);
				if (run.reportFiles.length > 0) r.reportFiles.push(...run.reportFiles.splice(0));
				if (thread.state !== "archived") this.retryAfterLock(r, settled?.errorMessage ?? "");
				else this.persist(r);
			}
			this.armIdleTimer(r);
			return;
		}
		let lockNote = "";
		if (r.lockRetries > 0) {
			if (settled?.errorMessage && isCredentialLockError(settled.errorMessage))
				lockNote = ` (helm retried it ${r.lockRetries} times and stopped there; send it a message to continue)`;
			r.lockRetries = 0;
		}
		if (r.pending.restartWakes) {
			delete r.pending.restartWakes; // a run settled: the restart-wake limit starts over
			this.persist(r);
		}
		let networkNote = "";
		if (r.pending.networkResumes) {
			// Settled without waiting for the network: the network-resume limit starts over.
			if (settled?.errorMessage && isNetworkError(settled.errorMessage))
				networkNote = ` (helm resumed it ${r.pending.networkResumes} times after network errors and stopped there; send it a message to continue)`;
			delete r.pending.networkResumes;
			this.persist(r);
		} else if (!settled?.errorMessage) this.ctx.network.noteSuccess();
		if (settled?.errorMessage && !settled.aborted) this.noteAuthFailure(thread, settled.errorMessage);
		else if (!settled?.errorMessage && !aborted && (settled?.assistantMessages ?? 0) > 0)
			authHealthFor(this.ctx).succeed(this.ctx.store.getAgent(thread.agentId)?.profile, thread.model.provider);

		let state: ThreadState;
		const statePatch: Partial<Thread> = {};
		if (run.abortReason === "stop" || run.abortReason === "release") state = "stopped";
		else if (run.abortReason === "timeout") {
			state = "error";
			statePatch.error = this.timeoutMessage();
		} else if (settled?.errorMessage && !settled.aborted) {
			state = "error";
			statePatch.error = settled.errorMessage + networkNote + lockNote;
		} else if (r.ask) {
			state = "needs_input";
			statePatch.needs = r.ask;
		} else state = "idle";
		r.ask = state === "needs_input" ? r.ask : undefined;
		// Paused while this run went on, and it ended by itself before a step boundary stopped it: a
		// user's pause holds the now idle thread; a restart's has nothing left to pause.
		const pause = this.ctx.store.getThread(r.id)?.pause;
		if (pause && !newRun) {
			if (pause.reason === "user" && state === "idle") {
				state = "paused";
				statePatch.pause = { reason: pause.reason, since: pause.since };
			} else statePatch.pause = undefined;
		}

		if (!newRun) {
			this.slots.release(r.id);
			if (thread.state === "archived") return; // archived meanwhile; nothing more to do
			thread = this.updateThread(r.id, { ...statePatch, state });
		}

		if (thread.role === "thread") {
			if (run.abortReason === "stop") {
				if (run.stoppedBy === "user") this.reportStop(r, thread);
			} else if (run.abortReason !== "release") {
				const waits = state === "idle" || state === "paused" ? this.waitsInBackground(r, stranded) : [];
				if (waits.length > 0 && !run.answersInWait) {
					// It ended its turn to wait on a background command: not finished. The report of the turn
					// that takes the result follows, with this run's files and the answers it finished before
					// its last one (`PendingState.answers`); the last one only says that it waits.
					r.reportFiles.push(...run.reportFiles.splice(0));
					this.log.info(`${r.id}: report held, waiting on ${waits.join("; ")}`);
				} else {
					this.reportThreadRun(r, thread, run, settled, answers, state, statePatch.error, waits);
					this.answersReported(r, kept.length);
				}
			}
		} else if (!aborted) {
			// A failed run with no text still ends the user's wait: the reply carries the error.
			this.publishAgentReply(thread, run, settled?.tailText ?? text, stranded, settled?.errorMessage);
		} else if (run.abortReason === "stop" || run.abortReason === "timeout") {
			// Stopped (or timed out): the user's open messages get an outcome instead of a wait.
			this.publishAgentReply(thread, run, settled?.tailText ?? text, stranded, statePatch.error, true);
		}

		if (r.restartAfterRun && !r.run) await this.stopChild(r);
		if (!r.run) {
			r.pending.inbox.unshift(...stranded);
			// After a stop or release nothing starts by itself; the next message does.
			const stopped = run.abortReason === "stop" || run.abortReason === "release";
			if (!this.closing && !stopped) await this.drainLocked(r);
			this.persist(r);
		}
		this.armIdleTimer(r);
	}

	/** After a run that had messages queued into it: re-send any Pi left in its queue. */
	private async recoverStranded(r: ThreadRunner, run: ActiveRun): Promise<Delivery[]> {
		const child = r.child;
		if (run.queued.length === 0 || !child || child.status !== "ready" || r.run || child.busy) return [];
		try {
			const state = await withTimeout(
				child.getSessionInfo(),
				this.options.commandTimeoutMs,
				"get_state timed out",
				this.clock,
			);
			if (state.isStreaming || state.pendingMessageCount === 0) return [];
			const cleared = await withTimeout(
				child.command<{ steering?: string[]; followUp?: string[] } | undefined>({ type: "clear_queue" }),
				this.options.commandTimeoutMs,
				"clear_queue timed out",
				this.clock,
			);
			const texts = [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])];
			const recovered: Delivery[] = [];
			for (const text of texts) {
				const known = run.queued.find((d) => d.text === text && !recovered.includes(d));
				recovered.push(
					known ?? { text, mode: "queue", source: "system", time: new Date(this.clock.now()).toISOString() },
				);
			}
			run.deliveries = run.deliveries.filter((d) => !recovered.includes(d));
			if (recovered.length > 0) this.log.info(`${r.id}: re-sending ${recovered.length} message(s) Pi left queued`);
			return recovered;
		} catch (error) {
			this.log.warn(`${r.id}: could not check Pi's queue: ${errorMessage(error)}`);
			return [];
		}
	}

	/**
	 * A thread finished an answer and Pi goes on in the same run with a queued message: keep the answer
	 * on disk until a report carries it, so that neither what the thread writes next nor the end of the
	 * run (a stop, a crash, a restart) can lose it.
	 */
	private keepAnswer(r: ThreadRunner, text: string): void {
		if (this.ctx.store.getThread(r.id)?.state === "archived") return;
		const answers = [...(r.pending.answers ?? []), text];
		r.pending.answers = answers;
		r.pending.reported = answers;
		this.persist(r);
		this.ctx.store.updateThread(r.id, { lastReply: joinAnswers(answers, LAST_REPLY_MAX_CHARS) });
	}

	/** A report with the first `count` kept answers is queued for the agent (and saved): forget them. */
	private answersReported(r: ThreadRunner, count = Number.POSITIVE_INFINITY): void {
		if (!r.pending.answers) return;
		const left = r.pending.answers.slice(count);
		if (left.length > 0) r.pending.answers = left;
		else delete r.pending.answers;
		this.persist(r);
	}

	/** The answers of a thread's last report in full, when it had to keep any (`PendingState.reported`). */
	reportedAnswers(threadId: string): string[] | undefined {
		const thread = this.thread(threadId);
		const pending = this.runners.get(threadId)?.pending ?? loadPending(this.ctx.store, thread.agentId, threadId);
		return pending.reported;
	}

	/**
	 * An agent finished an answer and Pi goes on in the same run with a queued message (`next`): publish
	 * the answer now, as if the run had settled here, so that what the agent writes about `next` cannot
	 * replace it. The rest of the run counts as a new turn: it answers only the messages taken up from
	 * here on, also after a crash or restart (`runUserIds`).
	 */
	private publishAnswer(r: ThreadRunner, run: ActiveRun, text: string, next: string): void {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread || thread.state === "archived") return;
		// Pi took `next` off its queue just before this event, so it is among the ones gone from there. Its
		// text differs from the delivery's when Pi expanded it (a skill): then it is the newest one gone.
		const left = this.unconsumed(r, run);
		const gone = r.lastQueue ? run.queued.filter((d) => !left.includes(d)) : run.queued;
		const taken = gone.findLast((d) => d.text === next) ?? gone.at(-1);
		run.queued = left.filter((d) => d !== taken);
		const later = [...(taken ? [taken] : []), ...run.queued];
		this.publishAgentReply(thread, run, text, later, undefined);
		run.deliveries = later;
		run.carriedUserIds = [];
		run.threadTouched = [];
		run.digestBefore = this.ctx.store.getDigest(thread.agentId);
		this.setRunUserIds(r, run);
		this.persist(r);
	}

	private publishAgentReply(
		thread: Thread,
		run: ActiveRun,
		text: string,
		stranded: Delivery[],
		error: string | undefined,
		stopped = false,
	): void {
		const userIds = [
			...run.carriedUserIds,
			...run.deliveries
				.filter((d) => d.source === "user" && d.messageId && !stranded.includes(d))
				.map((d) => d.messageId as string),
		];
		const unique = [...new Set(userIds)];
		const changed = run.digestBefore
			? needsYouChanged(run.digestBefore, this.ctx.store.getDigest(thread.agentId))
			: false;
		const event: Parameters<DaemonContext["publish"]>[0] = {
			type: "agent.reply",
			agentId: thread.agentId,
			threadId: thread.id,
			text: truncateText(text),
			inReplyToUser: unique.length > 0,
			needsYouChanged: changed,
		};
		if (unique.length > 0) event.inReplyTo = unique[unique.length - 1];
		if (unique.length > 1) event.inReplyToAll = unique;
		if (error) event.error = error;
		if (stopped) {
			// Only worth an event when it ends a user's wait; open questions stay as they are.
			if (unique.length === 0) return;
			event.stopped = true;
			this.stampReply(thread, run, this.ctx.publish(event).seq);
			return;
		}
		const consumed = run.deliveries.filter((d) => !stranded.includes(d));
		const facts: TurnFacts = {
			user: consumed
				.filter((d) => d.source === "user" && d.messageId)
				.map((d) => ({ messageId: d.messageId as string, text: d.shownText ?? d.text, time: d.time })),
			text,
			threadTouched: [...new Set(run.threadTouched)],
			reportThreadIds: [...new Set(consumed.flatMap((d) => d.reportThreadIds ?? []))],
			failed: error !== undefined,
		};
		let closed: ReturnType<QuestionBook["settle"]>["closed"] = [];
		try {
			const outcome = this.questions.settle(thread.agentId, facts, this.options.now(), (id) => this.threadBusy(id));
			if (outcome.question) event.question = outcome.question;
			closed = outcome.closed;
		} catch (e) {
			this.log.warn(`${thread.id}: open questions not updated: ${errorMessage(e)}`);
		}
		this.stampReply(thread, run, this.ctx.publish(event).seq);
		for (const c of closed) this.publishQuestionClosed(thread.agentId, thread.id, c.question, c.reason);
	}

	/** The needs-you items this agent turn asked point at the feed reply it ended with. */
	private stampReply(thread: Thread, run: ActiveRun, seq: number): void {
		if (!run.digestBefore) return;
		try {
			digestsOf(this.ctx)?.stampReply(thread.agentId, thread.id, seq, run.digestBefore);
		} catch (e) {
			this.log.warn(`${thread.id}: needs-you items not linked to the reply: ${errorMessage(e)}`);
		}
	}

	/** Whether a thread still works: running, queued, or waiting on an answer. */
	private threadBusy(threadId: string): boolean {
		const t = this.ctx.store.getThread(threadId);
		if (!t || t.state === "archived") return false;
		if (t.state === "running" || t.state === "needs_input" || t.queuedSince || t.background?.length) return true;
		const r = this.runners.get(threadId);
		return !!r && (r.run !== undefined || r.pending.inbox.length > 0);
	}

	private publishQuestionClosed(
		agentId: string,
		threadId: string,
		q: { messageId: string; text: string },
		reason: "answered" | "superseded" | "expired",
	): void {
		this.ctx.publish({ type: "question.closed", agentId, threadId, messageId: q.messageId, reason, text: q.text });
	}

	/** Close open questions past their time (`QUESTION_TTL_MS`). */
	expireQuestions(now: Date = this.options.now(), ttlMs = QUESTION_TTL_MS): void {
		const agents = this.ctx.store.listAgents().filter((c) => c.state !== "archived");
		try {
			for (const c of this.questions.expire(
				agents.map((x) => x.id),
				now,
				ttlMs,
			)) {
				const agent = agents.find((x) => x.id === c.agentId);
				if (agent) this.publishQuestionClosed(agent.id, agent.threadId, c.question, c.reason);
			}
		} catch (e) {
			this.log.warn(`open questions not expired: ${errorMessage(e)}`);
		}
	}

	/**
	 * An agent started or messaged one of its threads (`thread.start`, `thread.send`): during
	 * a run, the run defers its answer to that thread (open questions).
	 */
	noteThreadTouched(agentId: string, threadId: string): void {
		const agent = this.ctx.store.getAgent(agentId);
		const run = agent ? this.runners.get(agent.threadId)?.run : undefined;
		if (run && !run.threadTouched.includes(threadId)) run.threadTouched.push(threadId);
	}

	/** The user messages an agent's current run answers, oldest first; none outside a run or for one no message started. */
	userMessagesOf(agentId: string): string[] {
		const agent = this.ctx.store.getAgent(agentId);
		const run = agent ? this.runners.get(agent.threadId)?.run : undefined;
		if (!run) return [];
		const own = run.deliveries.flatMap((d) => (d.source === "user" && d.messageId ? [d.messageId] : []));
		return [...new Set([...run.carriedUserIds, ...own])];
	}

	/**
	 * `agent.answer`: the agent answers an open question now (its `answer_user` tool). Publishes
	 * `agent.reply` with `question.status` "answered".
	 */
	answerQuestion(
		agentId: string,
		messageId: string | undefined,
		text: string,
	): { messageId: string; question: string } {
		const agent = this.ctx.store.getAgent(agentId);
		if (!agent) throw notFound(`agent ${agentId}`);
		let q: ReturnType<QuestionBook["answer"]>;
		try {
			q = this.questions.answer(agentId, messageId);
		} catch (e) {
			throw invalidState(errorMessage(e));
		}
		this.ctx.publish({
			type: "agent.reply",
			agentId,
			threadId: agent.threadId,
			text: truncateText(text),
			inReplyToUser: false,
			needsYouChanged: false,
			question: {
				messageId: q.messageId,
				status: "answered",
				text: q.text,
				askedAt: q.askedAt,
				threadIds: [...q.threadIds],
				ack: q.ack,
			},
		});
		return { messageId: q.messageId, question: q.text };
	}

	// ------------------------------------------------------------ reports

	private reportThreadRun(
		r: ThreadRunner,
		thread: Thread,
		run: ActiveRun,
		settled: SettledRun | undefined,
		answers: string[],
		state: ThreadState,
		error: string | undefined,
		waits: string[] = [],
	): void {
		const normalized = normalizeText(settled?.text ?? "");
		// A failed run got nothing done, even when it made tool calls before failing.
		const talkOnly = state === "error" || (settled?.assistantMessages ?? 0) <= 1 || normalized === r.lastReportText;
		r.lastReportText = normalized;
		const item: ReportItem = {
			threadId: thread.id,
			name: thread.name,
			state,
			...reportTexts(answers),
			time: new Date(this.clock.now()).toISOString(),
		};
		item.run = formatRunLine(this.ctx.store.getThread(thread.id) ?? thread);
		if (state === "needs_input" && thread.needs) item.needs = thread.needs;
		if (error) item.error = error;
		if (run.reportFiles.length > 0) item.files = [...run.reportFiles];
		if (waits.length > 0) item.waiting = waits;
		const taskNote = waits.length > 0 ? undefined : this.taskReportNote?.(thread.id, state);
		if (taskNote) item.task = taskNote;
		this.guardedReport(r, thread, item, run.deliveries, talkOnly && state !== "needs_input");
	}

	/** The user or a schedule woke an agent: its threads' loop-guard counts start over. */
	private resetThreadStreaks(agentId: string): void {
		for (const runner of this.runners.values()) {
			if (runner.talkStreak === 0) continue;
			if (this.ctx.store.getThread(runner.id)?.agentId === agentId) runner.talkStreak = 0;
		}
	}

	/**
	 * Report loop guard. A report is talk-only when the run did no work (or failed): if the run
	 * was triggered only by the agent, the streak grows; anything else resets it. Past the
	 * limit the report does not wake the agent (it waits, marked, for the next wake-up).
	 */
	private guardedReport(
		r: ThreadRunner,
		thread: Thread,
		item: ReportItem,
		inputs: Delivery[],
		talkOnly: boolean,
	): void {
		const fromAgentOnly = inputs.length > 0 && inputs.every((d) => d.source === "agent");
		r.talkStreak = fromAgentOnly && talkOnly ? r.talkStreak + 1 : 0;
		if (r.talkStreak > this.options.maxTalkOnlyReports) {
			item.quiet = true;
			const extra = `This thread and you have exchanged ${r.talkStreak} messages in a row without it getting any work done, so helm did not wake you for this report. It waits here until something else wakes you.`;
			item.note = item.note ? `${item.note} ${extra}` : extra;
			this.log.warn(
				`${thread.id}: report loop guard: ${r.talkStreak} talk-only reports in a row; not waking the agent`,
			);
		}
		this.addReport(thread.agentId, item);
	}

	private reportStop(r: ThreadRunner, thread: Thread): void {
		if (thread.role !== "thread") return;
		this.addReport(thread.agentId, {
			threadId: thread.id,
			name: thread.name,
			state: "stopped",
			...reportTexts(r.pending.answers ?? []),
			note: "The user stopped this thread.",
			time: new Date(this.clock.now()).toISOString(),
		});
		this.answersReported(r);
	}

	/**
	 * A line for a thread report about the thread's task (set by the tasks module): e.g. that two
	 * tasks wait on it and the agent should mark it done once it accepts the work.
	 */
	taskReportNote: ((threadId: string, state: ThreadState) => string | undefined) | undefined;

	/** Queue a report for an agent; it wakes the agent unless it is busy (then it is batched). */
	addReport(agentId: string, item: ReportItem): void {
		const agent = this.ctx.store.getAgent(agentId);
		if (!agent || !this.ctx.store.getThread(agent.threadId)) return;
		const cr = this.runner(agent.threadId);
		cr.pending.reports.push(item);
		this.persist(cr);
		if (this.closing || item.quiet) return;
		const urgent = urgentReport(item);
		this.background(cr, "deliver reports", async () => {
			if (cr.run) return; // batched: delivered when the agent's run settles
			// Idle: a question or failure goes now; anything else waits in the wake window for more.
			if (!urgent && this.holdWake(cr)) return;
			await this.drainLocked(cr);
		});
	}

	/** thread.report wrote a file: list it in the thread's next report. */
	noteReportFile(threadId: string, path: string): void {
		const r = this.runners.get(threadId);
		if (!r) return;
		(r.run ?? r).reportFiles.push(path);
	}

	/**
	 * artifact.publish: list the artifact in the thread's next report, as a Markdown link
	 * (`[title](helm://artifact/…) (v2)`, see `reportMessage`). A newer version of the same
	 * artifact replaces the entry.
	 */
	noteArtifact(threadId: string, title: string, link: string, version: number): void {
		const r = this.runners.get(threadId);
		if (!r) return;
		const files = (r.run ?? r).reportFiles;
		const mark = `](${link})`;
		for (let i = files.length - 1; i >= 0; i--) if (files[i]?.includes(mark)) files.splice(i, 1);
		files.push(`[${title.replace(/[[\]]/g, "")}](${link}) (v${version})`);
	}

	/** thread.ask: the thread waits on its agent. */
	async ask(threadId: string, question: string): Promise<Thread> {
		const r = this.runner(threadId);
		if (r.run) {
			r.ask = question;
			return this.updateThread(threadId, { needs: question });
		}
		return r.lock.run(async () => {
			if (r.run) {
				r.ask = question;
				return this.updateThread(threadId, { needs: question });
			}
			const thread = this.updateThread(threadId, { state: "needs_input", needs: question });
			this.addReport(thread.agentId, {
				threadId: thread.id,
				name: thread.name,
				state: "needs_input",
				text: "",
				needs: question,
				time: new Date(this.clock.now()).toISOString(),
			});
			return thread;
		});
	}

	// ------------------------------------------------------------ idle stop and watchdog

	private armIdleTimer(r: ThreadRunner): void {
		this.clearIdleTimer(r);
		if (!r.child || r.run || this.closing) return;
		this.armIdleCompact(r);
		// A child on old extension code (`recycle`) stops as soon as it is idle.
		const seconds = r.childGeneration < this.codeGeneration ? 0 : this.ctx.config().limits.idleStopSeconds;
		r.idleTimer = this.clock.setTimeout(
			() => {
				r.idleTimer = undefined;
				this.background(r, "idle stop", async () => {
					if (r.run || !r.child) return;
					this.log.info(`${r.id}: idle for ${seconds}s; stopping its Pi process`);
					await this.stopChild(r);
				});
			},
			Math.max(0, seconds * 1000),
		);
	}

	private clearIdleTimer(r: ThreadRunner): void {
		r.idleTimer?.clear();
		r.idleTimer = undefined;
	}

	/**
	 * An agent's prompt cache lives `pi.cacheRetention.agent` (1 hour by default) and helmd stops
	 * its idle Pi process after minutes, so the timer lives here, not in the child: once the agent
	 * has been idle `compaction.agent.idleCompactMinutes` (default 50) its cache is about to expire,
	 * and `idleCompact` shrinks the session so the next wake writes a small context to the cache.
	 */
	private armIdleCompact(r: ThreadRunner): void {
		if (r.idleCompactTimer || r.idleCompactHandled) return;
		const thread = this.ctx.store.getThread(r.id);
		if (thread?.role !== "agent") return;
		const s = compactionSettings(this.ctx.config(), "agent");
		if (!s.enabled || !(s.idleCompactMinutes > 0)) return;
		r.idleCompactTimer = this.clock.setTimeout(() => {
			r.idleCompactTimer = undefined;
			this.background(r, "idle compaction", () => this.idleCompact(r));
		}, s.idleCompactMinutes * 60_000);
	}

	private clearIdleCompact(r: ThreadRunner): void {
		r.idleCompactTimer?.clear();
		r.idleCompactTimer = undefined;
		r.idleCompactHandled = false;
	}

	/**
	 * Compact an idle agent's session (under its lock, so no run starts meanwhile; a message that
	 * arrives waits for the lock). Starts the child if it was stopped, asks Pi to `compact` (the
	 * extension's `session_before_compact` hook applies the held background summary, or Pi writes
	 * one), and stops the child again when it had to be started. Skips below
	 * `idleCompactMinTokens`, and anything that is not plainly idle.
	 */
	private async idleCompact(r: ThreadRunner): Promise<void> {
		r.idleCompactHandled = true;
		if (this.closing || this.restartPausing || r.run || r.retired || this.runners.get(r.id) !== r) return;
		const thread = this.ctx.store.getThread(r.id);
		if (thread?.role !== "agent" || thread.state === "archived" || thread.heldBy) return;
		const s = compactionSettings(this.ctx.config(), "agent");
		if (!s.enabled || !(s.idleCompactMinutes > 0)) return;
		const startedHere = r.child?.status !== "ready";
		let child: PiChild;
		try {
			child = await this.ensureChild(r, thread);
		} catch (error) {
			this.log.warn(`${r.id}: idle compaction could not start Pi: ${errorMessage(error)}`);
			return;
		}
		try {
			const stats = await child.command<{ contextUsage?: { tokens?: number | null } }>({ type: "get_session_stats" });
			const tokens = stats?.contextUsage?.tokens;
			if (typeof tokens !== "number" || tokens < s.idleCompactMinTokens) {
				this.log.info(
					`${r.id}: idle ${s.idleCompactMinutes} min; context ${tokens ?? "unknown"} tokens is below the floor, not compacting`,
				);
				return;
			}
			this.log.info(
				`${r.id}: idle ${s.idleCompactMinutes} min with ${tokens} tokens of context; compacting before its cache expires`,
			);
			await child.command({ type: "compact" });
		} catch (error) {
			const message = errorMessage(error);
			// Pi prepares its cut (its compaction.keepRecentTokens) before any extension hook and refuses
			// when that keeps the whole session: nothing to save, so not a failure.
			if (isPiCompactionRefusal(message)) this.log.debug(`${r.id}: idle compaction skipped: ${message}`);
			else this.log.warn(`${r.id}: idle compaction failed: ${message}`);
		} finally {
			if (!r.run && !this.closing) {
				if (startedHere) await this.stopChild(r);
				else this.armIdleTimer(r);
			}
		}
	}

	private clearTimers(r: ThreadRunner): void {
		this.clearIdleTimer(r);
		r.idleCompactTimer?.clear();
		r.idleCompactTimer = undefined;
		r.wakeRetryTimer?.clear();
		r.wakeRetryTimer = undefined;
		this.clearWakeWindow(r);
		this.clearNetworkTimer(r);
	}

	/** Turn timeouts and stalled children. */
	private checkRuns(): void {
		if (this.closing) return;
		const now = this.clock.now();
		if (now - this.lastQuestionExpiry >= 60_000) {
			this.lastQuestionExpiry = now;
			this.expireQuestions();
		}
		for (const r of this.runners.values()) {
			const run = r.run;
			const child = r.child;
			if (!run || !child || run.finished) continue;
			if (!run.abortReason && now - run.startedAt > this.options.turnTimeoutMs) {
				this.log.warn(`${r.id}: run exceeded the turn timeout; aborting`);
				run.abortReason = "timeout";
				this.background(r, "turn timeout", async () => {
					if (r.run !== run) return;
					const carried = await this.abortLocked(r, run);
					r.pending.deferred.push(...carried);
					if (run.settled) await this.finishRun(r, run);
					else if (!run.finished) await this.killChild(r, this.timeoutMessage());
				});
				continue;
			}
			if (!run.probing && now - run.lastActivity > this.options.stallCheckMs) {
				run.probing = true;
				void withTimeout(child.getSessionInfo(), this.options.commandTimeoutMs, "no answer", this.clock)
					.then((info) => {
						run.lastActivity = this.clock.now();
						if (info.isStreaming || r.run !== run) {
							run.idleProbes = 0;
							return;
						}
						// Pi says it is idle, but no agent_settled arrived. Pi clears isStreaming just
						// before its extensions' agent_settled handlers run, so look again shortly
						// before giving up on the run.
						run.idleProbes++;
						if (run.idleProbes < 2) {
							run.lastActivity =
								this.clock.now() - this.options.stallCheckMs + Math.min(5000, this.options.stallCheckMs);
							return;
						}
						this.log.warn(`${r.id}: Pi is idle but its run never settled; ending the run`);
						this.background(r, "end lost run", () => this.killChild(r, "Pi lost track of the run."));
					})
					.catch(() => {
						if (r.run !== run || r.child !== child) return;
						this.log.warn(`${r.id}: Pi stopped answering; killing it`);
						r.killNote = `The Pi process stopped answering for ${Math.round(this.options.stallCheckMs / 1000)}s; helm killed it.`;
						const note = r.killNote;
						this.background(r, "kill stalled child", () => this.killChild(r, note));
					})
					.finally(() => {
						run.probing = false;
					});
			}
		}
	}

	// ------------------------------------------------------------ restart recovery

	/**
	 * After helmd started (`daemon.started`): tell agents about threads that were
	 * interrupted, wake interrupted agents, and deliver every message that waited on disk.
	 */
	recover(interrupted: string[], onlyAgent?: string): void {
		// On a home shared with other machines, an agent this machine does not hold (or nobody holds) is
		// left alone: no message goes out, no thread is taken back or resumed, its agent is not told.
		const mine = (agentId: string): boolean =>
			(onlyAgent === undefined || agentId === onlyAgent) && this.runsHere(agentId);
		for (const agent of this.ctx.store.listAgents({ includeArchived: true })) {
			if (!mine(agent.id)) continue;
			for (const threadId of listPending(this.ctx.store, agent.id)) {
				if (!this.ctx.store.getThread(threadId)) continue;
				const r = this.runner(threadId);
				// Messages that were inside a Pi process when helmd stopped go out again.
				if (r.pending.inflight.length > 0) {
					// Except a background result Pi has already: its session file tells.
					const sessionFile = this.ctx.store.getThread(threadId)?.sessionFile;
					r.pending.inflight = r.pending.inflight.filter((d) => !deliveredResult(sessionFile, d));
					r.pending.inbox.unshift(...r.pending.inflight);
					r.pending.inflight = [];
					this.persist(r);
				}
			}
		}
		// A hold from before this start has no live holder connection: take the thread back once its
		// session file is free.
		for (const thread of this.ctx.store.listThreads()) {
			if (thread.heldBy && mine(thread.agentId)) this.holderGone(thread.id, thread.heldBy);
		}
		// Threads the restart paused resume with a note; their agents are not told.
		this.resumeAfterRestart(onlyAgent);
		// Threads that waited for the network keep waiting (their resume note is in the inbox); the
		// new helmd assumes it is online, so they resume now, and wait again if it is not.
		for (const thread of this.ctx.store.listThreads()) {
			if (!thread.waitingForNetwork || !mine(thread.agentId)) continue;
			const r = this.runner(thread.id);
			if (thread.heldBy) this.cancelNetworkWait(r);
			else if (!r.pending.inbox.some((d) => d.network)) this.queueNetworkResume(r);
		}
		for (const threadId of interrupted) {
			const thread = this.ctx.store.getThread(threadId);
			if (!thread || !mine(thread.agentId)) continue;
			if (thread.role === "thread") {
				const r = this.runner(threadId);
				this.addReport(thread.agentId, {
					threadId: thread.id,
					name: thread.name,
					state: "interrupted",
					...reportTexts(r.pending.answers ?? []),
					note: INTERRUPTED_THREAD_NOTE,
					time: new Date(this.clock.now()).toISOString(),
				});
				this.answersReported(r);
			} else {
				const r = this.runner(threadId);
				const wakes = r.pending.restartWakes ?? 0;
				if (wakes >= MAX_RESTART_WAKES) {
					// helmd keeps dying while this agent runs: do not pay for another run on our own.
					const error = `helmd restarted ${wakes + 1} times in a row while this agent's turn was running, so helm did not wake it again. Send it a message to continue.`;
					this.log.warn(`${threadId}: restart-wake limit reached; not waking the agent`);
					this.updateThread(threadId, { state: "error", error });
					r.pending.restartWakes = wakes + 1; // over the limit: drainLocked holds reports and notes
					this.persist(r);
					continue;
				}
				r.pending.restartWakes = wakes + 1;
				r.pending.inbox.push({
					text: INTERRUPTED_AGENT_NOTE,
					mode: "queue",
					source: "system",
					time: new Date(this.clock.now()).toISOString(),
				});
				this.persist(r);
			}
		}
		// An agent whose run could not start (Pi refused the message, or did not start) kept its
		// messages: the cause (a login, the provider map) may be fixed now, so they go out again once.
		// No model ran. Threads are left alone: each failed start reports to their agent.
		for (const thread of this.ctx.store.listThreads()) {
			if (
				thread.role !== "agent" ||
				thread.state !== "error" ||
				!isStartFailure(thread.error) ||
				!this.runsHere(thread.agentId)
			)
				continue;
			const r = this.runner(thread.id);
			if (r.pending.deferred.length === 0) continue;
			r.pending.inbox.unshift(...r.pending.deferred.splice(0));
			this.persist(r);
			this.log.info(`${thread.id}: delivering the messages kept after a failed start again`);
		}
		// Recorded by `thread.start`, but helmd died before its task was in the inbox.
		for (const thread of this.ctx.store.listThreads({ role: "thread" })) {
			if (!thread.worktreePending || thread.state !== "idle" || !thread.task || !mine(thread.agentId)) continue;
			const r = this.runner(thread.id);
			if (r.pending.inbox.length > 0 || r.pending.deferred.length > 0) continue;
			r.pending.inbox.push({ text: thread.task, mode: "queue", source: "agent", time: thread.createdAt });
			this.persist(r);
		}
		// Agents first, then the threads the restart paused, then the rest: a resumed agent turn must not
		// wait for a running slot behind threads whose messages piled up during the restart.
		const rank = (r: ThreadRunner): number =>
			this.ctx.store.getThread(r.id)?.role === "agent" ? 0 : r.pending.inbox.some((d) => d.resume) ? 1 : 2;
		const order = [...this.runners.values()].sort((a, b) => rank(a) - rank(b));
		for (const r of order) {
			const agentId = this.ctx.store.getThread(r.id)?.agentId;
			if (agentId === undefined || !mine(agentId)) continue;
			if (r.pending.inbox.length > 0 || r.pending.reports.length > 0) {
				this.background(r, "recover", async () => {
					// Only reports waiting (held before the restart, or threads it interrupted): they wait out a
					// wake window, so the restart's burst of reports is one turn.
					const onlyReports =
						r.pending.inbox.length === 0 &&
						this.ctx.store.getThread(r.id)?.role === "agent" &&
						!r.pending.reports.some(urgentReport);
					if (onlyReports && this.holdWake(r)) return;
					await this.drainLocked(r);
				});
			}
		}
	}

	// ------------------------------------------------------------ pauses (docs/DESIGN.md "Pause")

	/**
	 * Pause a thread (`thread.pause`, or a restart). A running thread goes on until its next step
	 * boundary: the model step and the tool calls in flight finish, and Helm's extension stops the run
	 * before the next model call (`src/extension/pause-gate`). What is queued in Pi comes back to the
	 * inbox; new messages wait there until the resume. A thread with no run is paused at once (a
	 * restart pauses only running threads). A user's pause is kept over a restart's.
	 */
	async pauseThread(threadId: string, reason: PauseReason): Promise<{ thread: Thread; paused: boolean }> {
		const r = this.runner(threadId);
		return r.lock.run(async () => {
			const paused = await this.pauseThreadLocked(r, reason);
			return { thread: this.thread(threadId), paused };
		});
	}

	/** Caller holds the lock. Returns whether the thread is now paused or pausing (false: it already was, or cannot be). */
	private async pauseThreadLocked(r: ThreadRunner, reason: PauseReason): Promise<boolean> {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread || thread.state === "archived" || thread.heldBy) return false;
		const run = r.run && !r.run.finished ? r.run : undefined;
		if (thread.pause) {
			// Already paused: a user's pause takes over a restart's (it is not resumed by the restart).
			if (reason === "user" && thread.pause.reason === "restart") {
				this.updateThread(r.id, { pause: { ...thread.pause, reason } });
				return true;
			}
			return false;
		}
		if (!run && reason === "restart") return false;
		const pause: ThreadPause = { reason, since: new Date(this.clock.now()).toISOString() };
		if (this.slots.cancel(r.id) || thread.queuedSince) this.updateThread(r.id, { queuedSince: undefined });
		if (!run) {
			this.updateThread(r.id, { state: "paused", pause });
			this.persist(r);
			this.log.info(`${r.id}: paused (${reason})`);
			return true;
		}
		this.updateThread(r.id, { pause });
		// What Pi queued for the run would start more steps: it waits in the inbox for the resume.
		const carried = await this.clearQueueLocked(r, run);
		if (carried.length > 0) r.pending.inbox.unshift(...carried);
		this.persist(r);
		this.log.info(`${r.id}: pausing at its next step boundary (${reason})`);
		return true;
	}

	/**
	 * Resume a paused thread (`thread.resume`, or after a restart): a run the pause stopped continues
	 * with a short note (Pi needs a message to start a run); then what waited goes out. A thread still
	 * on its way to the boundary just goes on.
	 */
	async resumeThread(threadId: string, note?: string): Promise<{ thread: Thread; resumed: boolean }> {
		const r = this.runner(threadId);
		return r.lock.run(async () => {
			const resumed = this.resumeLocked(r, note);
			if (resumed) await this.drainLocked(r);
			return { thread: this.thread(threadId), resumed };
		});
	}

	/** Clear the pause and queue the resume note; the caller drains. Caller holds the lock (or the thread has no run). */
	private resumeLocked(r: ThreadRunner, note?: string): boolean {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread) return false;
		if (!thread.pause) {
			// From a helmd before first-class pauses: a draining restart marked it `interrupted`.
			if (!thread.pausedForRestart) return false;
			this.updateThread(r.id, { pausedForRestart: undefined });
			if (!thread.heldBy) this.queueResumeNote(r, note ?? RESUME_AFTER_RESTART_NOTE, true);
			return true;
		}
		const pause = thread.pause;
		if (thread.state !== "paused") {
			// Still running toward the boundary: it goes on.
			this.updateThread(r.id, { pause: undefined });
			return true;
		}
		const state: ThreadState = thread.needs ? "needs_input" : "idle";
		this.updateThread(r.id, { state, pause: undefined });
		if (pause.midRun && !thread.heldBy) {
			const restart = pause.reason === "restart";
			this.queueResumeNote(r, note ?? (restart ? RESUME_AFTER_RESTART_NOTE : RESUME_AFTER_PAUSE_NOTE), restart);
		}
		this.log.info(`${r.id}: resumed (${pause.reason} pause)`);
		return true;
	}

	/** Put the resume note first in the inbox (then what waited for it). */
	private queueResumeNote(r: ThreadRunner, text: string, restart: boolean): void {
		if (r.pending.inbox.some((d) => d.resume || d.unpause)) return;
		const resume: Delivery = {
			text,
			mode: "queue",
			source: "system",
			time: new Date(this.clock.now()).toISOString(),
			...(restart ? { resume: true as const } : { unpause: true as const }),
		};
		r.pending.inbox.unshift(resume, ...r.pending.deferred.splice(0));
		this.persist(r);
	}

	/** The run stopped at its pause: mark the thread `paused` (mid-run, so the resume continues it). Caller holds the lock. */
	private async pausedLocked(r: ThreadRunner): Promise<void> {
		const thread = this.ctx.store.getThread(r.id);
		if (!thread || thread.state === "archived") return;
		const pause: ThreadPause = {
			...(thread.pause ?? { reason: "restart" as const, since: new Date(this.clock.now()).toISOString() }),
			midRun: true,
		};
		this.updateThread(r.id, { state: "paused", pause });
		this.persist(r);
		this.armIdleTimer(r);
	}

	/**
	 * Past a restart's safety timeout: stop a run that has not reached its boundary (Pi's abort; the
	 * tool-pairing repair closes a tool call it cuts off). A compacting session is left to finish
	 * first. The thread is paused all the same. Caller holds the lock.
	 */
	private async stopForRestartLocked(r: ThreadRunner): Promise<void> {
		const run = r.run;
		if (!run || run.finished || run.abortReason) return;
		const agentId = this.ctx.store.getThread(r.id)?.agentId;
		if (!this.restartPausing && !(agentId && this.handingOver.has(agentId))) return;
		if (r.compacting) {
			r.pauseAfterCompaction = true;
			this.log.info(`${r.id}: compacting; stopping it for the restart once that ends`);
			return;
		}
		this.log.warn(`${r.id}: did not reach a step boundary in time; stopping its run for the restart`);
		if (!this.ctx.store.getThread(r.id)?.pause)
			this.updateThread(r.id, { pause: { reason: "restart", since: new Date(this.clock.now()).toISOString() } });
		run.abortReason = "pause";
		const carried = await this.abortLocked(r, run);
		r.pending.inbox.unshift(...carried);
		this.persist(r);
		if (run.settled) await this.finishRun(r, run);
		else if (!run.finished) await this.endRunWithoutSettle(r, run, "stopped for a restart");
	}

	// ------------------------------------------------------------ restarts

	/**
	 * A restart began (`ctx.lifecycle`): start no new turns (messages and turns waiting for a slot
	 * wait in the inbox on disk) and pause every running thread at its next step boundary.
	 */
	pauseForRestart(): void {
		if (this.closing) return;
		if (!this.restartPausing) {
			this.restartPausing = true;
			for (const r of this.runners.values()) {
				if (this.slots.cancel(r.id) && this.ctx.store.getThread(r.id)?.queuedSince)
					this.updateThread(r.id, { queuedSince: undefined });
			}
		}
		let running = 0;
		for (const r of this.runners.values()) {
			if (!r.run || r.run.finished) continue;
			running++;
			this.background(r, "pause for restart", async () => void (await this.pauseThreadLocked(r, "restart")));
		}
		this.log.info(`restart: pausing ${running} running thread(s); no new turns`);
	}

	/** The restart's safety timeout passed: stop what still runs. */
	stopForRestart(): void {
		if (this.closing || !this.restartPausing) return;
		for (const r of this.runners.values()) {
			if (r.run && !r.run.finished) this.background(r, "stop for restart", () => this.stopForRestartLocked(r));
		}
	}

	/** The restart was cancelled: resume what it paused and start what waited. */
	cancelRestartPause(): void {
		if (!this.restartPausing) return;
		this.restartPausing = false;
		if (this.closing) return;
		for (const r of this.runners.values()) r.pauseAfterCompaction = false;
		for (const thread of this.ctx.store.listThreads()) {
			if (thread.pause?.reason !== "restart" || !this.runsHere(thread.agentId)) continue;
			const r = this.runner(thread.id);
			this.background(r, "resume after a cancelled restart", async () => {
				this.resumeLocked(r, RESUME_AFTER_CANCELLED_RESTART_NOTE);
				await this.drainLocked(r);
			});
		}
		for (const r of this.runners.values()) {
			if (r.pending.inbox.length > 0 || r.pending.reports.length > 0) {
				this.background(r, "start after a cancelled restart", async () => void (await this.drainLocked(r)));
			}
		}
		this.log.info("restart cancelled: threads resume, turns start again");
	}

	/** After helmd started: resume the threads the restart paused (a user's pause stays). */
	private resumeAfterRestart(onlyAgent?: string): void {
		for (const thread of this.ctx.store.listThreads()) {
			if (thread.state === "archived") continue;
			if (onlyAgent !== undefined && thread.agentId !== onlyAgent) continue;
			if (thread.pause?.reason !== "restart" && !thread.pausedForRestart) continue;
			// Handed over (or held by another machine): the machine that takes it resumes it.
			if (!this.runsHere(thread.agentId)) continue;
			const r = this.runner(thread.id);
			this.resumeLocked(r, RESUME_AFTER_RESTART_NOTE);
			// Shown as "resuming" (`status.daemon.resuming`) until its run starts again.
			if (r.pending.inbox.some((d) => d.resume)) this.resuming.add(thread.id);
		}
	}

	// ------------------------------------------------------------ handover (portable agents)

	/**
	 * May this machine start turns of `agentId`? No while it is being handed over, or while the lease
	 * gate says another machine holds it (or this machine handed it over).
	 */
	runsHere(agentId: string): boolean {
		if (this.handingOver.has(agentId)) return false;
		try {
			assertNotViewer(this.ctx, agentId);
			return true;
		} catch {
			return false;
		}
	}

	/** `runsHere` as a refusal for handlers: InvalidState naming why (`what`: "send it messages"). */
	assertRunsHere(agentId: string, what: string): void {
		if (this.handingOver.has(agentId)) {
			throw new HelmError(
				ErrorCode.InvalidState,
				`agent ${agentId} is being handed over to another machine; this machine cannot ${what}`,
				{ reason: "handover", agentId },
			);
		}
		assertNotViewer(this.ctx, agentId, what);
	}

	/** Whether `agentId` is being handed over right now. */
	/** No turn of `agentId`'s threads runs here (a handover request waits for this). */
	isAgentIdle(agentId: string): boolean {
		return this.agentRunning(agentId).length === 0;
	}

	isHandingOver(agentId: string): boolean {
		return this.handingOver.has(agentId);
	}

	/** The agent's threads (archived ones included: their branches travel too). */
	private agentRunners(agentId: string): ThreadRunner[] {
		return this.ctx.store
			.listThreads({ agentId, includeArchived: true })
			.filter((t) => t.state !== "archived" || this.runners.has(t.id))
			.map((t) => this.runner(t.id));
	}

	private agentRunning(agentId: string): ThreadRunner[] {
		return this.agentRunners(agentId).filter((r) => (r.run && !r.run.finished) || r.lock.busy);
	}

	/**
	 * Begin a handover of `agentId`: no turn of its threads starts here any more (messages wait in the
	 * inbox), each running turn pauses at its next step boundary like for a restart (`interrupt`: is
	 * stopped now), one still running after `timeoutMs` is stopped. Then every Pi process of the
	 * agent is stopped, so the sessions are closed before they travel. Returns the threads it paused.
	 */
	async quiesceAgent(agentId: string, options: { interrupt?: boolean; timeoutMs: number }): Promise<string[]> {
		if (this.closing) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
		this.handingOver.add(agentId);
		const paused: string[] = [];
		const runners = this.agentRunners(agentId);
		for (const r of runners) {
			if (this.slots.cancel(r.id) && this.ctx.store.getThread(r.id)?.queuedSince)
				this.updateThread(r.id, { queuedSince: undefined });
		}
		await Promise.all(
			runners.map((r) =>
				r.lock.run(async () => {
					// Not made yet: the machine that takes the agent makes it.
					this.cancelWorktree(r.id);
					if (!r.run || r.run.finished) return;
					paused.push(r.id);
					if (options.interrupt) await this.stopForRestartLocked(r);
					else await this.pauseThreadLocked(r, "restart");
				}),
			),
		);
		if (!(await this.waitAgentIdle(agentId, options.timeoutMs))) {
			for (const r of this.agentRunning(agentId)) {
				this.log.warn(`${r.id}: did not reach a step boundary in time; stopping its run for the handover`);
				await r.lock.run(() => this.stopForRestartLocked(r));
			}
			if (!(await this.waitAgentIdle(agentId, this.options.stopTimeoutMs + this.options.killWaitMs))) {
				const still = this.agentRunning(agentId).map((r) => r.id);
				throw new HelmError(ErrorCode.Unavailable, `threads of ${agentId} did not stop: ${still.join(", ")}`);
			}
		}
		for (const r of this.agentRunners(agentId)) await r.lock.run(() => this.stopChild(r));
		this.log.info(`handover of ${agentId}: ${paused.length} running thread(s) paused, Pi processes stopped`);
		return paused;
	}

	/** Wait until no thread of `agentId` runs or holds its lock; false after `timeoutMs`. Real time. */
	private async waitAgentIdle(agentId: string, timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			if (this.agentRunning(agentId).length === 0) return true;
			if (Date.now() >= deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/**
	 * Take the waiting messages of the agent's threads out of this machine (their pending files are
	 * machine-local and never travel): returns them by thread id and empties them here. Call after
	 * `quiesceAgent`.
	 */
	async takePending(agentId: string): Promise<Record<string, PendingState>> {
		const out: Record<string, PendingState> = {};
		const ids = new Set([
			...this.agentRunners(agentId).map((r) => r.id),
			...listPending(this.ctx.store, agentId).filter((id) => this.ctx.store.getThread(id)),
		]);
		for (const id of ids) {
			const r = this.runner(id);
			await r.lock.run(async () => {
				const p = r.pending;
				// Messages Pi had queued are delivered again, as after a crash.
				if (p.inflight.length > 0) {
					p.inbox.unshift(...p.inflight);
					p.inflight = [];
				}
				const kept = p.runUserIds?.length || p.answers?.length || p.reported?.length;
				if (p.inbox.length > 0 || p.deferred.length > 0 || p.reports.length > 0 || kept) {
					out[id] = structuredClone(p);
				}
				r.pending = emptyPending();
				this.persist(r);
			});
		}
		return out;
	}

	/** Put messages `takePending` took back (a failed handover, or the target's acquire). */
	async restorePending(pending: Record<string, PendingState>): Promise<void> {
		for (const [id, state] of Object.entries(pending)) {
			if (!this.ctx.store.getThread(id)) continue;
			const r = this.runner(id);
			await r.lock.run(async () => {
				r.pending.inbox.push(...state.inbox);
				r.pending.deferred.push(...state.deferred);
				r.pending.reports.push(...state.reports);
				if (state.runUserIds?.length) r.pending.runUserIds = [...(r.pending.runUserIds ?? []), ...state.runUserIds];
				if (state.answers?.length) r.pending.answers = [...state.answers, ...(r.pending.answers ?? [])];
				if (state.reported?.length) r.pending.reported ??= state.reported;
				this.persist(r);
			});
		}
	}

	/**
	 * End a handover. `cancelled`: it failed before the lease moved; the threads it paused resume and
	 * what waited starts. Otherwise the lease gate keeps the agent off this machine from now on.
	 */
	endHandover(agentId: string, options: { cancelled: boolean }): void {
		if (!this.handingOver.delete(agentId) || !options.cancelled || this.closing) return;
		for (const r of this.agentRunners(agentId)) {
			const thread = this.ctx.store.getThread(r.id);
			if (!thread || thread.state === "archived") continue;
			this.background(r, "resume after a cancelled handover", async () => {
				if (this.ctx.store.getThread(r.id)?.pause?.reason === "restart" && !this.restartPausing)
					this.resumeLocked(r, RESUME_AFTER_CANCELLED_RESTART_NOTE);
				if (r.pending.inbox.length > 0 || r.pending.reports.length > 0) await this.drainLocked(r);
			});
		}
		this.log.info(`handover of ${agentId} cancelled: its threads run here again`);
	}

	/**
	 * Begin acquiring `agentId` from another machine (`handover.acquire`): like a handover, no turn of
	 * its threads starts here until `finishAcquire`, while its records are pulled and rewritten.
	 */
	beginAcquire(agentId: string): void {
		if (this.closing) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
		if (this.handingOver.has(agentId)) throw invalidState(`agent ${agentId} is already being handed over`);
		this.handingOver.add(agentId);
	}

	/**
	 * End an acquire. Unless `cancelled`: resume the threads in `resume` (paused for the handover;
	 * a run the release stopped continues with `note(threadId)`), then start what waits in any thread of the
	 * agent. Returns the threads it resumed.
	 */
	async finishAcquire(
		agentId: string,
		options: { resume?: string[]; note?: (threadId: string) => string; cancelled?: boolean },
	): Promise<string[]> {
		this.handingOver.delete(agentId);
		if (options.cancelled || this.closing) return [];
		const resumed: string[] = [];
		for (const id of options.resume ?? []) {
			const thread = this.ctx.store.getThread(id);
			if (!thread || thread.agentId !== agentId || thread.state === "archived") continue;
			const r = this.runner(id);
			if (await r.lock.run(async () => this.resumeLocked(r, options.note?.(id)))) resumed.push(id);
		}
		for (const r of this.agentRunners(agentId)) {
			if (r.pending.inbox.length > 0 || r.pending.reports.length > 0)
				this.background(r, "start after an acquire", async () => void (await this.drainLocked(r)));
		}
		this.log.info(`acquired ${agentId}: ${resumed.length} thread(s) resumed`);
		return resumed;
	}

	/**
	 * This machine claimed the lease of `agentId` (`lease.claim`), which it had left alone (free on a
	 * shared home): do what helmd's start skipped for it. Threads left `running` without a run here
	 * become interrupted (or paused), then the restart recovery runs for the agent (its agent is told,
	 * waiting messages go out).
	 */
	afterClaim(agentId: string): void {
		if (this.closing || !this.runsHere(agentId)) return;
		const { interrupted } = settleLeftoverRuns(
			this.ctx,
			(t) => t.agentId === agentId && this.runners.get(t.id)?.run === undefined,
		);
		this.recover(
			interrupted.map((t) => t.id),
			agentId,
		);
	}

	// ------------------------------------------------------------ network errors

	/**
	 * The thread's run failed on a network error: mark it waiting for the network (`interrupted`,
	 * `waitingForNetwork`), queue the resume note, and ask the connectivity monitor to check. The
	 * resume starts when the network is back (`onNetworkBack`, or at once when the check finds it
	 * online), after the backoff for this attempt. Caller holds the lock.
	 */
	private waitForNetwork(r: ThreadRunner, error: string): void {
		const line = networkErrorLine(error);
		r.pending.networkResumes = (r.pending.networkResumes ?? 0) + 1;
		this.queueNetworkResume(r);
		this.log.warn(
			`${r.id}: run failed on a network error (${line}); resuming it when the network is back (attempt ${r.pending.networkResumes} of ${MAX_NETWORK_RESUMES})`,
		);
		this.updateThread(r.id, {
			state: "interrupted",
			waitingForNetwork: new Date(this.clock.now()).toISOString(),
			networkError: line,
		});
		void this.ctx.network.report(error).then((status) => {
			if (status.state === "online") this.scheduleNetworkResume(r);
		});
	}

	/** Put the network resume note first in the inbox (then what was deferred). */
	private queueNetworkResume(r: ThreadRunner): void {
		if (!r.pending.inbox.some((d) => d.network)) {
			const resume: Delivery = {
				text: RESUME_AFTER_NETWORK_NOTE,
				mode: "queue",
				source: "system",
				time: new Date(this.clock.now()).toISOString(),
				network: true,
			};
			r.pending.inbox.unshift(resume, ...r.pending.deferred.splice(0));
		}
		this.persist(r);
	}

	/** Start the resume after this thread's backoff (no-op when one is already scheduled). */
	private scheduleNetworkResume(r: ThreadRunner): void {
		if (this.closing || r.networkTimer || r.run) return;
		if (!this.ctx.store.getThread(r.id)?.waitingForNetwork) return;
		const delays = this.options.networkResumeDelaysMs;
		const attempt = Math.max(1, r.pending.networkResumes ?? 1);
		const delay = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
		r.networkTimer = this.clock.setTimeout(() => {
			r.networkTimer = undefined;
			this.background(r, "resume after a network error", async () => void (await this.drainLocked(r)));
		}, delay);
	}

	private clearNetworkTimer(r: ThreadRunner): void {
		r.networkTimer?.clear();
		r.networkTimer = undefined;
	}

	// ------------------------------------------------------------ credential-store lock

	/**
	 * The thread's run failed because another Pi process held the credential-store lock (several
	 * refreshing one OAuth token at once). Mark it `interrupted`, queue the retry note and start it
	 * after a jittered delay, so the processes that collided do not collide again. Caller holds the lock.
	 */
	private retryAfterLock(r: ThreadRunner, error: string): void {
		r.lockRetries += 1;
		if (!r.pending.inbox.some((d) => d.lock)) {
			const note: Delivery = {
				text: RESUME_AFTER_LOCK_NOTE,
				mode: "queue",
				source: "system",
				time: new Date(this.clock.now()).toISOString(),
				lock: true,
			};
			r.pending.inbox.unshift(note, ...r.pending.deferred.splice(0));
		}
		this.persist(r);
		const base = this.options.lockRetryDelayMs;
		const delay = Math.round(base + Math.random() * base);
		this.log.warn(
			`${r.id}: run failed on a held credential-store lock (${networkErrorLine(error)}); retrying in ${delay} ms (attempt ${r.lockRetries} of ${MAX_LOCK_RETRIES})`,
		);
		this.updateThread(r.id, { state: "interrupted" });
		r.lockTimer?.clear();
		r.lockTimer = this.clock.setTimeout(() => {
			r.lockTimer = undefined;
			if (this.closing) return;
			this.background(r, "retry after a held credential-store lock", async () => void (await this.drainLocked(r)));
		}, delay);
	}

	/** A stop, release or hold ends a wait for the network: nothing resumes by itself. */
	private cancelNetworkWait(r: ThreadRunner): void {
		this.clearNetworkTimer(r);
		// Nor does a pending credential-lock retry.
		r.lockTimer?.clear();
		r.lockTimer = undefined;
		r.lockRetries = 0;
		const before = r.pending.inbox.length;
		r.pending.inbox = r.pending.inbox.filter((d) => !d.network && !d.lock);
		const thread = this.ctx.store.getThread(r.id);
		if (thread?.waitingForNetwork) this.updateThread(r.id, { waitingForNetwork: undefined, networkError: undefined });
		if (before !== r.pending.inbox.length || r.pending.networkResumes) {
			delete r.pending.networkResumes;
			this.persist(r);
		}
	}

	/**
	 * The user asked to retry now (`network.retry`) and the network answered: resume the threads
	 * waiting for it at once, skipping their resume backoff (`networkResumeDelaysMs`), and start what
	 * was held. `threadId`: only that thread. Returns the ids of the threads whose resume started.
	 */
	retryNetworkNow(threadId?: string): string[] {
		if (this.closing || this.restartPausing || !this.ctx.network.online) return [];
		const resumed: string[] = [];
		for (const thread of this.ctx.store.listThreads()) {
			if (threadId !== undefined && thread.id !== threadId) continue;
			if (!thread.waitingForNetwork || thread.heldBy) continue;
			const r = this.runner(thread.id);
			if (r.run) continue;
			this.clearNetworkTimer(r);
			resumed.push(thread.id);
			this.background(r, "resume after a network error (retry now)", async () => void (await this.drainLocked(r)));
		}
		if (threadId === undefined) {
			// What was held while offline (reports, notes) goes too, as onNetworkBack would start it.
			for (const r of this.runners.values()) {
				if (resumed.includes(r.id) || r.networkTimer || r.run) continue;
				if (r.pending.inbox.length > 0 || r.pending.reports.length > 0) {
					this.background(r, "start after the network came back", async () => void (await this.drainLocked(r)));
				}
			}
		}
		return resumed;
	}

	/** The connectivity monitor says the network is back: resume what waited for it, start what was held. */
	private onNetworkBack(): void {
		if (this.closing || this.restartPausing) return;
		for (const thread of this.ctx.store.listThreads()) {
			if (thread.waitingForNetwork && !thread.heldBy) this.scheduleNetworkResume(this.runner(thread.id));
		}
		for (const r of this.runners.values()) {
			if (r.networkTimer || r.run) continue;
			if (r.pending.inbox.length > 0 || r.pending.reports.length > 0) {
				this.background(r, "start after the network came back", async () => void (await this.drainLocked(r)));
			}
		}
	}

	// ------------------------------------------------------------ shutdown

	/**
	 * Shutdown: refuse new messages, save what waits, stop every child. Children get stdin EOF and
	 * `stopTimeoutMs` to exit before signals; with `force`, at most FORCE_STOP_MS each.
	 */
	async dispose(options: { force?: boolean } = {}): Promise<void> {
		const stopTimeoutMs = options.force
			? Math.min(this.options.stopTimeoutMs, FORCE_STOP_MS)
			: this.options.stopTimeoutMs;
		const killWaitMs = options.force ? Math.min(this.options.killWaitMs, FORCE_STOP_MS) : this.options.killWaitMs;
		this.closing = true;
		this.offNetwork?.();
		this.watchdog?.clear();
		this.watchdog = undefined;
		for (const timer of this.holdChecks.values()) timer.clear();
		this.holdChecks.clear();
		const runners = [...this.runners.values()];
		for (const r of runners) {
			this.clearTimers(r);
			if (r.run) {
				r.run.abortReason ??= "shutdown";
				r.pending.inflight = this.unconsumed(r, r.run);
				this.setRunUserIds(r, r.run);
			}
			this.slots.cancel(r.id);
			this.persist(r);
		}
		const making = [...this.worktreeJobs.values()];
		for (const job of making) job.abort.abort();
		await settleWithin(Promise.all(making.map((job) => job.done)), stopTimeoutMs, this.clock);
		await Promise.all(
			runners.map(async (r) => {
				const child = r.child;
				if (!child) return;
				r.child = undefined;
				const ok = await settleWithin(
					child.stop({ timeoutMs: stopTimeoutMs }).catch(() => undefined),
					stopTimeoutMs + killWaitMs,
					this.clock,
				);
				if (!ok) this.log.warn(`${r.id}: Pi process did not exit during shutdown`);
				r.childOff?.();
				r.childOff = undefined;
			}),
		);
	}
}

function tail(stderr: string): string {
	const text = stderr.trim();
	if (!text) return "";
	return ` Last output: ${text.slice(-300)}`;
}

/** Pi's `compact()` refusals that mean "nothing to do": the session is under Pi's keep, or just compacted. */
export function isPiCompactionRefusal(message: string): boolean {
	return /Nothing to compact|Already compacted/.test(message);
}
