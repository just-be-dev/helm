/**
 * What the Dispatch UI knows about Helm, and how helmd events change it. Pure: `applyEvent` takes a
 * snapshot and an event and returns the next snapshot plus whether a full resync is needed (an
 * event for a captain we have not seen, a captain created or removed, helmd restarted). The sync
 * controller (`sync.ts`) owns the I/O.
 *
 * Counts per captain come from `status` and move with `thread.state` events by delta (`prev` →
 * `state`), so the widget is right between resyncs without a thread list. Events with a seq at or
 * below the seq the snapshot was taken at are ignored (the snapshot already includes them).
 */

import type { HelmEvent } from "../../protocol/events.ts";
import type { StatusResult } from "../../protocol/methods.ts";
import type { CaptainDigest, NeedsYouRecord, Thread } from "../../protocol/model.ts";
import { captainThreadId } from "../../store/store.ts";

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
	/** Active captains (archived are not shown). */
	captains: CaptainDigest[];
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
	/** helmd was stopped on purpose (`helm daemon stop`): Dispatch will not start it again. */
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
		captains: [],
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
		captains: status.captains.filter((c) => c.state !== "archived").map((c) => ({ ...c })),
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

function replaceCaptain(snap: UiSnapshot, index: number, captain: CaptainDigest): UiSnapshot {
	const captains = snap.captains.slice();
	captains[index] = captain;
	return { ...snap, captains };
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
	const captainIndex = event.captainId ? next.captains.findIndex((c) => c.captainId === event.captainId) : -1;

	switch (event.type) {
		case "digest.changed": {
			if (captainIndex < 0) return { snapshot: next, resync: true, changed: false };
			// (records of a captain not in the picture come with the resync's `needsYou.history`)
			next = replaceCaptain(next, captainIndex, { ...next.captains[captainIndex]!, digest: event.digest });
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
			if (captainIndex < 0) return { snapshot: next, resync: true, changed: true };
			const c = { ...next.captains[captainIndex]! };
			const delta = (s: string) => (event.state === s ? 1 : 0) - (event.prev === s ? 1 : 0);
			c.running = Math.max(0, c.running + delta("running"));
			c.needsInput = Math.max(0, c.needsInput + delta("needs_input"));
			if (event.threadId === captainThreadId(c.captainId)) {
				c.captainThreadState = event.state;
				if (event.networkWait === "waiting") c.captainWaitingForNetwork = true;
				else if (event.state !== "interrupted") delete c.captainWaitingForNetwork;
			}
			next = replaceCaptain(next, captainIndex, c);
			return { snapshot: next, resync: false, changed: true };
		}
		case "thread.created": {
			if (next.threads && !next.threads.some((t) => t.id === event.threadId)) {
				next = { ...next, threads: [...next.threads, event.thread] };
			}
			return { snapshot: next, resync: captainIndex < 0, changed: true };
		}
		case "thread.archived": {
			if (next.threads) next = { ...next, threads: next.threads.filter((t) => t.id !== event.threadId) };
			// Archiving may or may not come with a thread.state; let status settle the counts.
			return { snapshot: next, resync: true, changed: true };
		}
		case "thread.reply": {
			next = updateThread(next, event.threadId, (t) => ({ ...t, lastReply: event.text, lastTurnAt: event.time }));
			return { snapshot: next, resync: captainIndex < 0, changed: next.threads !== snap.threads };
		}
		case "captain.changed": {
			if (event.change === "updated" && captainIndex >= 0) {
				const c: CaptainDigest = { ...next.captains[captainIndex]!, name: event.captain.name };
				if (event.captain.alias) c.alias = event.captain.alias;
				else delete c.alias;
				next = replaceCaptain(next, captainIndex, c);
				return { snapshot: next, resync: false, changed: true };
			}
			if (event.change === "archived" || event.change === "deleted") {
				next = { ...next, captains: next.captains.filter((c) => c.captainId !== event.captainId) };
				if (next.threads) next = { ...next, threads: next.threads.filter((t) => t.captainId !== event.captainId) };
			}
			return { snapshot: next, resync: true, changed: true };
		}
		case "daemon.started":
			return { snapshot: next, resync: true, changed: false };
		case "captain.reply":
		case "captain.message":
		case "thread.report":
		case "artifact.published":
		case "output.added":
		case "schedule.fired":
		case "daemon.stopping":
		case "settings.changed":
			return { snapshot: next, resync: event.captainId !== undefined && captainIndex < 0, changed: false };
		default:
			// An event type newer than this build: be safe.
			return { snapshot: next, resync: true, changed: false };
	}
}

/** Totals across captains for the header and the footer. */
export interface Totals {
	captains: number;
	running: number;
	/** Needs-you items across captains the user has not answered yet (what the user must act on). */
	needsYou: number;
	/** Needs-you items the user answered that their captain has not resolved yet. */
	answered: number;
	/** Captains with at least one needs-you item. */
	captainsNeedingYou: number;
	/** Threads waiting on their captain (`needs_input`). */
	waiting: number;
	queued: number;
}

export function totals(snap: UiSnapshot): Totals {
	let running = 0;
	let needsYou = 0;
	let answered = 0;
	let captainsNeedingYou = 0;
	let waiting = 0;
	for (const c of snap.captains) {
		running += c.running;
		waiting += c.needsInput;
		const items = c.digest?.needsYou ?? [];
		const done = items.filter((i) => i.answer).length;
		needsYou += items.length - done;
		answered += done;
		if (items.length - done > 0) captainsNeedingYou++;
	}
	return {
		captains: snap.captains.length,
		running,
		needsYou,
		answered,
		captainsNeedingYou,
		waiting,
		queued: snap.queued,
	};
}
