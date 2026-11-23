/**
 * Messages that are not yet inside a Pi process survive a helmd restart: each thread's waiting
 * deliveries (no slot yet, held by `helm open`, carried over after a stop or crash) and a
 * captain's batched crew reports are written to `captains/<slug>/pending/<thread-id>.json`.
 *
 * The directory is the supervisor's own; the store does not read it.
 */

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DeliveryMode } from "../../protocol/model.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { HelmStore } from "../../store/store.ts";
import type { ReportItem } from "./messages.ts";

/** Who a message comes from. `captain` is a captain writing to its crew. */
export type DeliverySource = "user" | "captain" | "report" | "schedule" | "system";

export interface Delivery {
	text: string;
	mode: DeliveryMode;
	source: DeliverySource;
	/** Correlation id of a user message (captain.send). */
	messageId?: string;
	time: string;
}

export interface PendingState {
	/** Waiting to start a run (slot, hold, or recovery after restart). */
	inbox: Delivery[];
	/** Carried over (after a stop or crash); delivered with the next run, never start one alone. */
	deferred: Delivery[];
	/** Captain threads only: crew reports not yet delivered. */
	reports: ReportItem[];
	/**
	 * Queued into the running Pi process (follow-up or steer) and not yet seen consumed. Only
	 * read back after helmd stopped without finishing the run; then they are delivered again.
	 */
	inflight: Delivery[];
}

export function emptyPending(): PendingState {
	return { inbox: [], deferred: [], reports: [], inflight: [] };
}

export function pendingDir(store: HelmStore, captainId: string): string {
	return join(store.captainPaths(captainId).dir, "pending");
}

function pendingPath(store: HelmStore, captainId: string, threadId: string): string {
	return join(pendingDir(store, captainId), `${threadId}.json`);
}

export function savePending(store: HelmStore, captainId: string, threadId: string, state: PendingState): void {
	const path = pendingPath(store, captainId, threadId);
	if (
		state.inbox.length === 0 &&
		state.deferred.length === 0 &&
		state.reports.length === 0 &&
		state.inflight.length === 0
	) {
		rmSync(path, { force: true });
		return;
	}
	writeJsonAtomic(path, state);
}

export function loadPending(store: HelmStore, captainId: string, threadId: string): PendingState {
	try {
		const raw = readJson<Partial<PendingState>>(pendingPath(store, captainId, threadId));
		if (!raw) return emptyPending();
		return {
			inbox: Array.isArray(raw.inbox) ? raw.inbox : [],
			deferred: Array.isArray(raw.deferred) ? raw.deferred : [],
			reports: Array.isArray(raw.reports) ? raw.reports : [],
			inflight: Array.isArray(raw.inflight) ? raw.inflight : [],
		};
	} catch {
		return emptyPending();
	}
}

/** Thread ids with a pending file under a captain. */
export function listPending(store: HelmStore, captainId: string): string[] {
	try {
		return readdirSync(pendingDir(store, captainId))
			.filter((f) => f.endsWith(".json") && !f.startsWith("."))
			.map((f) => f.slice(0, -".json".length));
	} catch {
		return [];
	}
}
