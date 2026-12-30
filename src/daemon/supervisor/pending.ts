/**
 * Messages that are not yet inside a Pi process survive a helmd restart: each thread's waiting
 * deliveries (no slot yet, held by `helm open`, carried over after a stop or crash) and a
 * agent's batched thread reports are written to `agents/<slug>/pending/<thread-id>.json`.
 *
 * The directory is the supervisor's own; the store does not read it.
 */

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ImageRef } from "../../protocol/attachments.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { HelmStore } from "../../store/store.ts";
import type { ReportItem } from "./messages.ts";

/** Who a message comes from. `agent` is an agent writing to its threads. */
export type DeliverySource = "user" | "agent" | "report" | "schedule" | "system";

export interface Delivery {
	text: string;
	mode: DeliveryMode;
	source: DeliverySource;
	/** Correlation id of a user message (agent.send). */
	messageId?: string;
	/** A user message: what the user wrote, when `text` wraps it (a new agent's setup note). */
	shownText?: string;
	/** A report delivery: the threads it reports on (open questions). */
	reportThreadIds?: string[];
	/** Images that go with the text (references into the attachment store; DESIGN.md "Images"). */
	images?: ImageRef[];
	time: string;
	/** helm's note that resumes a thread helmd's restart paused: the run it starts is marked `resumedAfterRestart`. */
	resume?: true;
	/** helm's note that resumes a thread the user paused mid-run (`thread.resume`). */
	unpause?: true;
	/** helm's note that resumes a thread whose run stopped on a network error (docs/DESIGN.md "Offline"). */
	network?: true;
	/** helm's note that retries a run that stopped on a held credential-store lock. */
	lock?: true;
	/** Background commands whose results the text carries, by id: kept on disk until Pi has the message. */
	background?: string[];
	/** helm's note that retries a run that stopped on a login problem, after the user signed in again. */
	login?: true;
	/**
	 * A standing notice (`Supervisor.setNotice`), by key: at most one unread per key, replaced by a newer
	 * one, and never a reason to start a run (`drainLocked` puts it aside when nothing else waits).
	 */
	notice?: string;
	/** A note that asks to close this work: dropped instead of sent once the work is closed (`Supervisor.noteForNextRun`). */
	closes?: WorkRef;
}

/** Work a note asks an agent to close: a task and its thread (they share an id). */
export interface WorkRef {
	taskId?: string;
	threadId?: string;
}

export interface PendingState {
	/** Waiting to start a run (slot, hold, or recovery after restart). */
	inbox: Delivery[];
	/** Carried over (after a stop or crash); delivered with the next run, never start one alone. */
	deferred: Delivery[];
	/** Agent threads only: thread reports not yet delivered. */
	reports: ReportItem[];
	/**
	 * Queued into the running Pi process (follow-up or steer) and not yet seen consumed. Only
	 * read back after helmd stopped without finishing the run; then they are delivered again.
	 */
	inflight: Delivery[];
	/**
	 * Agent threads only: how many helmd starts in a row woke this agent with the restart note
	 * while no run of it settled in between (the restart-wake limit).
	 */
	restartWakes?: number;
	/**
	 * How many times in a row helm resumed this thread after its run failed on a network error,
	 * with no run settling cleanly in between (the network-resume limit, `MAX_NETWORK_RESUMES`).
	 */
	networkResumes?: number;
	/**
	 * User message ids the thread's current run answers (saved while a run is tracked). After helmd
	 * stopped mid-run, the first run after the restart answers them, so its reply reaches Orchestrator.
	 */
	runUserIds?: string[];
	/**
	 * Threads only: answers the thread finished before Pi took up another message in the same run, and
	 * that no report has carried yet, oldest first and uncut. The next report starts with them.
	 */
	answers?: string[];
	/**
	 * Threads only: every answer of the last report, uncut, when there were such answers; `thread.read`
	 * gives them as the full last reply. Gone once a run without any settles.
	 */
	reported?: string[];
}

export function emptyPending(): PendingState {
	return { inbox: [], deferred: [], reports: [], inflight: [] };
}

export function pendingDir(store: HelmStore, agentId: string): string {
	return join(store.agentPaths(agentId).dir, "pending");
}

function pendingPath(store: HelmStore, agentId: string, threadId: string): string {
	return join(pendingDir(store, agentId), `${threadId}.json`);
}

export function savePending(store: HelmStore, agentId: string, threadId: string, state: PendingState): void {
	const path = pendingPath(store, agentId, threadId);
	if (
		state.inbox.length === 0 &&
		state.deferred.length === 0 &&
		state.reports.length === 0 &&
		state.inflight.length === 0 &&
		!state.restartWakes &&
		!state.networkResumes &&
		!state.runUserIds?.length &&
		!state.answers?.length &&
		!state.reported?.length
	) {
		rmSync(path, { force: true });
		return;
	}
	writeJsonAtomic(path, state);
}

export function loadPending(store: HelmStore, agentId: string, threadId: string): PendingState {
	try {
		const raw = readJson<Partial<PendingState>>(pendingPath(store, agentId, threadId));
		if (!raw) return emptyPending();
		const state: PendingState = {
			inbox: Array.isArray(raw.inbox) ? raw.inbox : [],
			deferred: Array.isArray(raw.deferred) ? raw.deferred : [],
			reports: Array.isArray(raw.reports) ? raw.reports : [],
			inflight: Array.isArray(raw.inflight) ? raw.inflight : [],
		};
		if (typeof raw.restartWakes === "number" && raw.restartWakes > 0) state.restartWakes = raw.restartWakes;
		if (typeof raw.networkResumes === "number" && raw.networkResumes > 0) state.networkResumes = raw.networkResumes;
		if (Array.isArray(raw.runUserIds)) {
			const ids = raw.runUserIds.filter((id): id is string => typeof id === "string");
			if (ids.length > 0) state.runUserIds = ids;
		}
		for (const key of ["answers", "reported"] as const) {
			const list = raw[key];
			if (!Array.isArray(list)) continue;
			const texts = list.filter((t): t is string => typeof t === "string");
			if (texts.length > 0) state[key] = texts;
		}
		return state;
	} catch {
		return emptyPending();
	}
}

/** Thread ids with a pending file under an agent. */
export function listPending(store: HelmStore, agentId: string): string[] {
	try {
		return readdirSync(pendingDir(store, agentId))
			.filter((f) => f.endsWith(".json") && !f.startsWith("."))
			.map((f) => f.slice(0, -".json".length));
	} catch {
		return [];
	}
}
