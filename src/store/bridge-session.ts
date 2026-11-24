/**
 * The bridge's session on disk, shared by the `helm` launcher (terminal bridge) and helmd's bridge
 * host (WP10): which session file `--continue` picks, and the model and thinking level last passed
 * to the bridge (`bridge/launch.json`), so both pass `--model`/`--thinking` only for a new session or
 * a changed config value.
 */

import { randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, readJson, writeJsonAtomic } from "./fs.ts";
import type { HelmPaths } from "./paths.ts";

/** The model and thinking level the launcher (or the bridge host) last passed to the bridge. */
export interface BridgeLaunchState {
	model?: string;
	thinking?: string;
}

export function bridgeLaunchStatePath(paths: HelmPaths): string {
	return join(paths.bridgeDir, "launch.json");
}

export function readBridgeLaunchState(paths: HelmPaths): BridgeLaunchState {
	const raw = readJson<unknown>(bridgeLaunchStatePath(paths));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const r = raw as Record<string, unknown>;
	const state: BridgeLaunchState = {};
	if (typeof r.model === "string") state.model = r.model;
	if (typeof r.thinking === "string") state.thinking = r.thinking;
	return state;
}

export function writeBridgeLaunchState(paths: HelmPaths, state: BridgeLaunchState): void {
	ensureDir(paths.bridgeDir);
	writeJsonAtomic(bridgeLaunchStatePath(paths), state);
}

/** Whether the bridge session directory holds a session `--continue` would resume. */
export function hasBridgeSession(paths: HelmPaths): boolean {
	return newestBridgeSession(paths) !== undefined;
}

/** The session file `pi --continue` resumes: the most recently modified `*.jsonl` in the bridge session directory. */
export function newestBridgeSession(paths: HelmPaths): string | undefined {
	let names: string[];
	try {
		names = readdirSync(paths.bridgeSessions).filter((name) => name.endsWith(".jsonl"));
	} catch {
		return undefined;
	}
	let best: { path: string; mtime: number } | undefined;
	for (const name of names) {
		const path = join(paths.bridgeSessions, name);
		try {
			const mtime = statSync(path).mtimeMs;
			if (!best || mtime > best.mtime) best = { path, mtime };
		} catch {
			// removed meanwhile
		}
	}
	return best?.path;
}

/** A path for a new bridge session in Pi's naming (`<time>_<uuid>.jsonl`); Pi creates it on the first message. */
export function newBridgeSessionPath(paths: HelmPaths, now = new Date()): string {
	const stamp = now.toISOString().replace(/[:.]/gu, "-");
	return join(paths.bridgeSessions, `${stamp}_${randomUUID()}.jsonl`);
}
