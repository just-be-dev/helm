/**
 * What the Orchestrator UI knows about Helm, and how helmd events change it. Pure: `applyEvent` takes a
 * snapshot and an event and returns the next snapshot plus whether a full resync is needed (an
 * event for an agent we have not seen, an agent created or removed, helmd restarted). The sync
 * controller (`sync.ts`) owns the I/O.
 *
 * Counts per agent come from `status` and move with `thread.state` events by delta (`prev` →
 * `state`), so the widget is right between resyncs without a thread list. Events with a seq at or
 * below the seq the snapshot was taken at are ignored (the snapshot already includes them).
 */

import type { HelmEvent } from "../../protocol/events.ts";
import type { StatusResult } from "../../protocol/methods.ts";
import type { AgentDigest, NeedsYouRecord, Thread } from "../../protocol/model.ts";
import { agentThreadId } from "../../store/store.ts";

/**
 * - `connecting`: never had a picture yet, trying.
 * - `live`: connected and subscribed; the picture is current.
 * - `reconnecting`: the socket dropped; the picture is from `syncedAt` (stale).
 * - `offline`: could not reach helmd at all (no picture, or we gave up for now and keep retrying).
 */
export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

export interface UiSnapshot {
	connection: ConnectionState;
	/** When the picture was last known to be current (ms since epoch). Undefined: never. */
	syncedAt?: number;
	/** Last connection error, for the offline line. */
	error?: string;
	/** Seq the picture was taken at (`status.headSeq`); older events are already in it. */
	baseSeq: number;
	/** Newest event seq applied. */
	lastSeq: number;
	/** Active agents (archived are not shown). */
	agents: AgentDigest[];
	/** Turns waiting for a slot under `limits.maxRunningThreads` (`status.counts.waiting`). */
	queued: number;
	/** Non-archived threads from the last `thread.list`, kept current by events. Undefined: not loaded. */
	threads?: Thread[];
	/** `config.digest.widgetLines`. */
	widgetLines: number;
	/**
	 * How needs-you items ended (`needsYou.history`, then each `digest.changed`'s `resolved`), so
	 * cards shown earlier say "resolved". Undefined: not loaded (a helmd before the record).
	 */
	needsHistory?: NeedsYouRecord[];
	/** helmd was stopped on purpose (`helm daemon stop`): Orchestrator will not start it again. */
	stoppedOnPurpose?: boolean;
}

export const DEFAULT_WIDGET_LINES = 6;
/** Records kept between resyncs (each resync replaces them with helmd's bounded list). */
const NEEDS_HISTORY_KEPT = 2000;

export function initialSnapshot(): UiSnapshot {
	return {
		connection: "connecting",
		baseSeq: 0,
		lastSeq: 0,
		agents: [],
		queued: 0,
		widgetLines: DEFAULT_WIDGET_LINES,
	};
}

/** The picture after a successful sync (`status`, optionally `thread.list`). */
export function fromStatus(
	prev: UiSnapshot,
	status: StatusResult,
	threads: Thread[] | undefined,
	nowMs: number,
	widgetLines?: number,
	needsHistory?: NeedsYouRecord[],
): UiSnapshot {
	const next: UiSnapshot = {
		connection: "live",
		syncedAt: nowMs,
		baseSeq: status.headSeq,
		lastSeq: Math.max(status.headSeq, prev.lastSeq),
		agents: status.agents.filter((c) => c.state !== "archived").map((c) => ({ ...c })),
		queued: status.counts.waiting,
		widgetLines: widgetLines ?? prev.widgetLines,
	};
	const list = threads ?? prev.threads;
	if (list) next.threads = list.filter((t) => t.state !== "archived");
	const history = needsHistory ?? prev.needsHistory;
	if (history) next.needsHistory = history;
	return next;
}

export function withConnection(prev: UiSnapshot, connection: ConnectionState, error?: string): UiSnapshot {
	const next: UiSnapshot = { ...prev, connection };
	if (error !== undefined) next.error = error;
	else delete next.error;
	return next;
}

export interface ApplyResult {
	snapshot: UiSnapshot;
	/** The event could not be applied fully; fetch `status` again. */
	resync: boolean;
	/** Whether anything visible may have changed. */
	changed: boolean;
}

function replaceAgent(snap: UiSnapshot, index: number, agent: AgentDigest): UiSnapshot {
	const agents = snap.agents.slice();
	agents[index] = agent;
	return { ...snap, agents };
}

function updateThread(snap: UiSnapshot, threadId: string, patch: (t: Thread) => Thread): UiSnapshot {
	if (!snap.threads) return snap;
	const index = snap.threads.findIndex((t) => t.id === threadId);
	if (index < 0) return snap;
	const threads = snap.threads.slice();
	threads[index] = patch(threads[index]!);
	return { ...snap, threads };
}

/** Apply one helmd event. Never throws on unexpected shapes; asks for a resync instead. */
export function applyEvent(snap: UiSnapshot, event: HelmEvent): ApplyResult {
	if (typeof event?.seq !== "number") return { snapshot: snap, resync: true, changed: false };
	if (event.seq <= snap.baseSeq) return { snapshot: snap, resync: false, changed: false };
	let next: UiSnapshot = { ...snap, lastSeq: Math.max(snap.lastSeq, event.seq) };
	const agentIndex = event.agentId ? next.agents.findIndex((c) => c.agentId === event.agentId) : -1;

	switch (event.type) {
		case "digest.changed": {
			if (agentIndex < 0) return { snapshot: next, resync: true, changed: false };
			// (records of an agent not in the picture come with the resync's `needsYou.history`)
			next = replaceAgent(next, agentIndex, { ...next.agents[agentIndex]!, digest: event.digest });
			if (Array.isArray(event.resolved) && event.resolved.length > 0)
				next = { ...next, needsHistory: [...(next.needsHistory ?? []), ...event.resolved].slice(-NEEDS_HISTORY_KEPT) };
			return { snapshot: next, resync: false, changed: true };
		}
		case "thread.state": {
			next = updateThread(next, event.threadId, (t) => {
				const updated: Thread = { ...t, state: event.state, updatedAt: event.time };
				if (event.needs !== undefined) updated.needs = event.needs;
				else if (event.state !== "needs_input") delete updated.needs;
				if (event.error !== undefined) updated.error = event.error;
				else if (event.state !== "error") delete updated.error;
				if (event.networkWait === "waiting") updated.waitingForNetwork = event.time;
				else if (event.state !== "interrupted") {
					delete updated.waitingForNetwork;
					delete updated.networkError;
				}
				return updated;
			});
			if (event.state === "archived" && next.threads) {
				next = { ...next, threads: next.threads.filter((t) => t.id !== event.threadId) };
			}
			if (agentIndex < 0) return { snapshot: next, resync: true, changed: true };
			const c = { ...next.agents[agentIndex]! };
			const delta = (s: string) => (event.state === s ? 1 : 0) - (event.prev === s ? 1 : 0);
			c.running = Math.max(0, c.running + delta("running"));
			c.needsInput = Math.max(0, c.needsInput + delta("needs_input"));
			if (event.threadId === agentThreadId(c.agentId)) {
				c.agentThreadState = event.state;
				if (event.networkWait === "waiting") c.agentWaitingForNetwork = true;
				else if (event.state !== "interrupted") delete c.agentWaitingForNetwork;
			}
			next = replaceAgent(next, agentIndex, c);
			return { snapshot: next, resync: false, changed: true };
		}
		case "thread.created": {
			if (next.threads && !next.threads.some((t) => t.id === event.threadId)) {
				next = { ...next, threads: [...next.threads, event.thread] };
			}
			return { snapshot: next, resync: agentIndex < 0, changed: true };
		}
		case "thread.archived": {
			if (next.threads) next = { ...next, threads: next.threads.filter((t) => t.id !== event.threadId) };
			// Archiving may or may not come with a thread.state; let status settle the counts.
			return { snapshot: next, resync: true, changed: true };
		}
		case "thread.reply": {
			next = updateThread(next, event.threadId, (t) => ({ ...t, lastReply: event.text, lastTurnAt: event.time }));
			return { snapshot: next, resync: agentIndex < 0, changed: next.threads !== snap.threads };
		}
		case "agent.changed": {
			if (event.change === "updated" && agentIndex >= 0) {
				const c: AgentDigest = { ...next.agents[agentIndex]!, name: event.agent.name };
				if (event.agent.alias) c.alias = event.agent.alias;
				else delete c.alias;
				next = replaceAgent(next, agentIndex, c);
				return { snapshot: next, resync: false, changed: true };
			}
			if (event.change === "archived" || event.change === "deleted") {
				next = { ...next, agents: next.agents.filter((c) => c.agentId !== event.agentId) };
				if (next.threads) next = { ...next, threads: next.threads.filter((t) => t.agentId !== event.agentId) };
			}
			return { snapshot: next, resync: true, changed: true };
		}
		case "daemon.started":
			return { snapshot: next, resync: true, changed: false };
		case "agent.reply":
		case "agent.message":
		case "thread.report":
		case "thread.progress":
		case "artifact.published":
		case "output.added":
		case "schedule.fired":
		case "daemon.stopping":
		case "settings.changed":
			return { snapshot: next, resync: event.agentId !== undefined && agentIndex < 0, changed: false };
		default:
			// An event type newer than this build: be safe.
			return { snapshot: next, resync: true, changed: false };
	}
}

/** Totals across agents for the header and the footer. */
export interface Totals {
	agents: number;
	running: number;
	/** Needs-you items across agents the user has not answered yet (what the user must act on). */
	needsYou: number;
	/** Needs-you items the user answered that their agent has not resolved yet. */
	answered: number;
	/** Agents with at least one needs-you item. */
	agentsNeedingYou: number;
	/** Threads waiting on their agent (`needs_input`). */
	waiting: number;
	queued: number;
}

export function totals(snap: UiSnapshot): Totals {
	let running = 0;
	let needsYou = 0;
	let answered = 0;
	let agentsNeedingYou = 0;
	let waiting = 0;
	for (const c of snap.agents) {
		running += c.running;
		waiting += c.needsInput;
		// Parked items are set aside: they are not counted.
		const items = (c.digest?.needsYou ?? []).filter((i) => !i.parkedAt || i.answer);
		const done = items.filter((i) => i.answer).length;
		needsYou += items.length - done;
		answered += done;
		if (items.length - done > 0) agentsNeedingYou++;
	}
	return {
		agents: snap.agents.length,
		running,
		needsYou,
		answered,
		agentsNeedingYou,
		waiting,
		queued: snap.queued,
	};
}
