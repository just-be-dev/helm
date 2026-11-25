/**
 * Locations of Helm state (DESIGN.md "State on disk"). `HELM_HOME` defaults to `~/.helm`.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ENV } from "../protocol/env.ts";

export interface HelmPaths {
	home: string;
	config: string;
	globalDigest: string;
	events: string;
	routing: string;
	/** The usage ledger (`src/daemon/usage/`): hourly spend rows read from session files. */
	usage: string;
	runDir: string;
	socket: string;
	pid: string;
	log: string;
	/**
	 * Present while helmd is stopped on purpose (`shutdown`, a signal): clients then do not start it
	 * again on their own when they reconnect. helmd removes it when it starts.
	 */
	stopped: string;
	bridgeDir: string;
	/** Session directory of the bridge (`pi --session-dir`). */
	bridgeSessions: string;
	captainsDir: string;
	worktreesDir: string;
	/** Images of user messages, stored once by content (`<sha256>.<ext>`, DESIGN.md "Images"). */
	attachments: string;
}

export interface CaptainPaths {
	dir: string;
	captainJson: string;
	schedules: string;
	/** Needs-you items that left the open list (`NeedsYouRecord`), newest last. */
	needsYouHistory: string;
	drive: string;
	agentsMd: string;
	crewMd: string;
	notesMd: string;
	digestMd: string;
	digestJson: string;
	skills: string;
	reports: string;
	handoffs: string;
	threadsDir: string;
	sessionsDir: string;
	worktreesDir: string;
}

/** Resolve `HELM_HOME` (absolute), defaulting to `~/.helm`. */
export function resolveHelmHome(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env[ENV.home];
	return resolve(fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), ".helm"));
}

/** macOS limits a Unix socket path to 103 bytes (Linux: 107). */
export const MAX_SOCKET_PATH_BYTES = 103;

export function helmPaths(home: string = resolveHelmHome(), env: NodeJS.ProcessEnv = process.env): HelmPaths {
	const runDir = join(home, "run");
	const socketOverride = env[ENV.socket];
	return {
		home,
		config: join(home, "config.json"),
		globalDigest: join(home, "DIGEST.md"),
		events: join(home, "events.jsonl"),
		routing: join(home, "routing.jsonl"),
		usage: join(home, "usage.jsonl"),
		runDir,
		socket: socketOverride && socketOverride.length > 0 ? resolve(socketOverride) : join(runDir, "helm.sock"),
		pid: join(runDir, "helmd.pid"),
		log: join(runDir, "helmd.log"),
		stopped: join(runDir, "stopped"),
		bridgeDir: join(home, "bridge"),
		bridgeSessions: join(home, "bridge", "sessions"),
		captainsDir: join(home, "captains"),
		worktreesDir: join(home, "worktrees"),
		attachments: join(home, "attachments"),
	};
}

export function captainPaths(paths: HelmPaths, captainId: string): CaptainPaths {
	const dir = join(paths.captainsDir, captainId);
	const drive = join(dir, "drive");
	return {
		dir,
		captainJson: join(dir, "captain.json"),
		schedules: join(dir, "schedules.json"),
		needsYouHistory: join(dir, "needs-you-history.json"),
		drive,
		agentsMd: join(drive, "AGENTS.md"),
		crewMd: join(drive, "CREW.md"),
		notesMd: join(drive, "NOTES.md"),
		digestMd: join(drive, "DIGEST.md"),
		digestJson: join(drive, "digest.json"),
		skills: join(drive, "skills"),
		reports: join(drive, "reports"),
		handoffs: join(drive, "handoffs"),
		threadsDir: join(dir, "threads"),
		sessionsDir: join(dir, "sessions"),
		worktreesDir: join(paths.worktreesDir, captainId),
	};
}

export function threadJsonPath(paths: HelmPaths, captainId: string, threadId: string): string {
	return join(captainPaths(paths, captainId).threadsDir, `${threadId}.json`);
}

/** Session file of a thread: `captains/<slug>/sessions/<thread-id>.jsonl`. */
export function threadSessionPath(paths: HelmPaths, captainId: string, threadId: string): string {
	return join(captainPaths(paths, captainId).sessionsDir, `${threadId}.jsonl`);
}

export function worktreePath(paths: HelmPaths, captainId: string, threadSlug: string): string {
	return join(paths.worktreesDir, captainId, threadSlug);
}
