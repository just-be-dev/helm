/**
 * Orchestrator's session on disk, shared by the `helm` launcher (terminal Orchestrator) and helmd's Orchestrator
 * host (WP10): which session file `--continue` picks, and the model and thinking level last passed
 * to Orchestrator (`dispatch/launch.json`), so both pass `--model`/`--thinking` only for a new session or
 * a changed config value.
 */

import { randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, readJson, writeJsonAtomic } from "./fs.ts";
import type { DispatchSeen } from "../protocol/dispatch.ts";
import type { HelmPaths } from "./paths.ts";

/** The model and thinking level the launcher (or the Orchestrator host) last passed to Orchestrator. */
export interface DispatchLaunchState {
	model?: string;
	thinking?: string;
}

export function dispatchLaunchStatePath(paths: HelmPaths): string {
	return join(paths.dispatchDir, "launch.json");
}

export function readDispatchLaunchState(paths: HelmPaths): DispatchLaunchState {
	const raw = readJson<unknown>(dispatchLaunchStatePath(paths));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const r = raw as Record<string, unknown>;
	const state: DispatchLaunchState = {};
	if (typeof r.model === "string") state.model = r.model;
	if (typeof r.thinking === "string") state.thinking = r.thinking;
	return state;
}

export function writeDispatchLaunchState(paths: HelmPaths, state: DispatchLaunchState): void {
	ensureDir(paths.dispatchDir);
	writeJsonAtomic(dispatchLaunchStatePath(paths), state);
}

/** Whether the Orchestrator session directory holds a session `--continue` would resume. */
export function hasDispatchSession(paths: HelmPaths): boolean {
	return newestDispatchSession(paths) !== undefined;
}

/** The session file `pi --continue` resumes: the most recently modified `*.jsonl` in the Orchestrator session directory. */
export function newestDispatchSession(paths: HelmPaths): string | undefined {
	let names: string[];
	try {
		names = readdirSync(paths.dispatchSessions).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return undefined;
	}
	let best: { path: string; mtime: number } | undefined;
	for (const name of names) {
		const path = join(paths.dispatchSessions, name);
		try {
			const mtime = statSync(path).mtimeMs;
			if (!best || mtime > best.mtime) best = { path, mtime };
		} catch {
			// removed meanwhile
		}
	}
	return best?.path;
}

/** A path for a new Orchestrator session in Pi's naming (`<time>_<uuid>.jsonl`); Pi creates it on the first message. */
export function newDispatchSessionPath(paths: HelmPaths, now = new Date()): string {
	const stamp = now.toISOString().replace(/[:.]/gu, "-");
	return join(paths.dispatchSessions, `${stamp}_${randomUUID()}.jsonl`);
}

/** Where the user last caught up with the Orchestrator feed (`DispatchSeen`), per machine like the session. */
export function dispatchSeenPath(paths: HelmPaths): string {
	return join(paths.dispatchDir, "seen.json");
}

export function readDispatchSeen(paths: HelmPaths): DispatchSeen | undefined {
	const raw = readJson<unknown>(dispatchSeenPath(paths));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.until !== "string" || typeof r.at !== "string") return undefined;
	return { until: r.until, at: r.at };
}

/**
 * The user is looking at the feed now (`now`), with entries up to `until` (an ISO time) in front of
 * them: `at` becomes `now`, and `until` moves there unless the stored one is later (it never goes
 * back). An unreadable `until` changes nothing. Returns the mark as it stands.
 */
export function markDispatchSeen(paths: HelmPaths, until: string, now = new Date()): DispatchSeen | undefined {
	const old = readDispatchSeen(paths);
	const ms = Date.parse(until);
	if (Number.isNaN(ms)) return old;
	const later = !old || ms > Date.parse(old.until);
	const seen = { until: later ? new Date(ms).toISOString() : (old?.until ?? until), at: now.toISOString() };
	ensureDir(paths.dispatchDir);
	writeJsonAtomic(dispatchSeenPath(paths), seen);
	return seen;
}
