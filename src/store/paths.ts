/**
 * Locations of Helm state (DESIGN.md "State on disk"). `HELM_HOME` defaults to `~/.helm`.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ENV } from "../protocol/env.ts";
import { AGENT_JSON, AGENTS_DIR, THREADS_MD } from "./migrate-agents.ts";

export interface HelmPaths {
	home: string;
	config: string;
	/** Machine-specific settings (secret providers); never synced. */
	configLocal: string;
	globalDigest: string;
	events: string;
	routing: string;
	/** The usage ledger (`src/daemon/usage/`): hourly spend rows read from session files. */
	usage: string;
	/** What helmd recorded of each Claude login's extra usage (`src/daemon/usage/extra.ts`). */
	extraUsage: string;
	/** This machine's identity (`src/store/machine.ts`); local, never synced. */
	machine: string;
	/** The history index (`src/daemon/history/`): a derived SQLite FTS5 cache of the session files. */
	history: string;
	/** One line per `history.search` / `history.read` call, to see how agents use them. */
	historyLog: string;
	/** Cached `pi --list-models` ("provider/id" lines) for the provider map's id fallback; local, derived. */
	piModelsCache: string;
	/** The last subscription limits and the waits after a refusal (`src/daemon/usage/gate.ts`). */
	usageLimits: string;
	runDir: string;
	socket: string;
	pid: string;
	log: string;
	/**
	 * Present while helmd is stopped on purpose (`shutdown`, a signal): clients then do not start it
	 * again on their own when they reconnect. helmd removes it when it starts.
	 */
	stopped: string;
	/** A scheduled helmd restart (`helm daemon restart --at`), kept so it survives a helmd crash. */
	restartSchedule: string;
	/** Orchestrator's working directory (`dispatchDirName`: `dispatch/`, or `bridge/` in a Helm home from before the rename). */
	dispatchDir: string;
	/** Session directory of Orchestrator (`pi --session-dir`). */
	dispatchSessions: string;
	/** `agents/` (`agents/` before the agents rename, `migrate-agents.ts`). */
	agentsDir: string;
	/** Directories of deleted agents (`<id>-<time>/`). */
	deletedDir: string;
	worktreesDir: string;
	/** Session files of helmd's activity-summary calls (`models.activity`), kept a day for the usage ledger. */
	activitySessions: string;
	/** Images of user messages, stored once by content (`<sha256>.<ext>`, DESIGN.md "Images"). */
	attachments: string;
}

export interface AgentPaths {
	dir: string;
	agentJson: string;
	schedules: string;
	/** The highest task and thread number ever given out (`HelmStore.allocateIds`). */
	idsJson: string;
	/** Needs-you items that left the open list (`NeedsYouRecord`), newest last. */
	needsYouHistory: string;
	drive: string;
	agentsMd: string;
	threadsMd: string;
	notesMd: string;
	digestMd: string;
	digestJson: string;
	/** The agent's recent-work summary as Markdown, for the agent to read (written by helmd). */
	recentMd: string;
	/** helmd's work log and recent-work summary (`src/daemon/work/`). */
	workDir: string;
	workLog: string;
	workSummary: string;
	/** Session files of the summary calls, kept a week so the usage ledger counts them. */
	workSessions: string;
	skills: string;
	reports: string;
	handoffs: string;
	/** Published artifacts: `<id>/artifact.json` and `v<n>.<ext>` (DESIGN.md "Artifacts"). */
	artifacts: string;
	/** The agent's output-file index (`OutputFile[]`, newest last), written by helmd. */
	outputsJson: string;
	/** The agent's avatar (`AgentAvatar`), written by helmd; missing means seed 0. */
	avatarJson: string;
	threadsDir: string;
	/** One `<task-id>.json` per task (docs/design/tasks.md). */
	tasksDir: string;
	sessionsDir: string;
	worktreesDir: string;
}

/** Resolve `HELM_HOME` (absolute), defaulting to `~/.helm`. */
export function resolveHelmHome(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env[ENV.home];
	return resolve(fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), ".helm"));
}

/** Orchestrator's directory in `HELM_HOME`. */
export const DISPATCH_DIR = "dispatch";
/** Its name before Orchestrator was renamed (it was "the bridge"). */
export const LEGACY_DISPATCH_DIR = "bridge";

/**
 * The directory Orchestrator lives in: `dispatch/`, except in a Helm home from before the rename,
 * which has `bridge/` and no `dispatch/`: that one stays in use as it is, so Orchestrator continues
 * the same session (Pi records its working directory in the session, the usage ledger keys its
 * rows by path, and a Orchestrator still running on old code keeps writing there). Nothing is moved.
 */
export function dispatchDirName(home: string): string {
	if (existsSync(join(home, DISPATCH_DIR))) return DISPATCH_DIR;
	return existsSync(join(home, LEGACY_DISPATCH_DIR)) ? LEGACY_DISPATCH_DIR : DISPATCH_DIR;
}

/** macOS limits a Unix socket path to 103 bytes (Linux: 107). */
export const MAX_SOCKET_PATH_BYTES = 103;

/** FNV-1a, 64 bits, as 16 hex digits: the same hash as `blood/unix_socket.blood`. */
export function fnv1a64(text: string): string {
	let h = 0xcbf29ce484222325n;
	for (const b of Buffer.from(text)) {
		h ^= BigInt(b);
		h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
	}
	return h.toString(16).padStart(16, "0");
}

/** Where sockets go whose own place is too long: `/tmp/helm-<uid>`. */
export function shortSocketDir(): string {
	return `/tmp/helm-${process.getuid?.() ?? 0}`;
}

/**
 * The socket `name` in `dir`: `dir/name` when it fits a Unix socket path, else
 * `/tmp/helm-<uid>/<hash of dir/name>.sock`, so a long `HELM_HOME` still gets a socket ("path must
 * be shorter than SUN_LEN" otherwise). Keep in step with `blood/unix_socket.blood`, which the app
 * uses to find helmd's socket and the command hosts' sockets.
 */
export function socketPath(dir: string, name: string): string {
	const full = join(dir, name);
	if (Buffer.byteLength(full) <= MAX_SOCKET_PATH_BYTES) return full;
	return join(shortSocketDir(), `${fnv1a64(full)}.sock`);
}

/**
 * Makes the directory of a socket from {@link socketPath} before it is bound: `/tmp/helm-<uid>` is
 * created private (0700); one held by another user, or a symlink, is refused.
 */
export function ensureSocketDir(socket: string): void {
	const dir = dirname(socket);
	if (dir !== shortSocketDir()) return;
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const st = lstatSync(dir);
	const uid = process.getuid?.();
	if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
		throw new Error(`${dir} is not a directory of this user's; cannot put helmd's socket there`);
	}
	if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

export function helmPaths(home: string = resolveHelmHome(), env: NodeJS.ProcessEnv = process.env): HelmPaths {
	const runDir = join(home, "run");
	const dispatchDir = join(home, dispatchDirName(home));
	const socketOverride = env[ENV.socket];
	return {
		home,
		config: join(home, "config.json"),
		configLocal: join(home, "config.local.json"),
		globalDigest: join(home, "DIGEST.md"),
		events: join(home, "events.jsonl"),
		routing: join(home, "routing.jsonl"),
		usage: join(home, "usage.jsonl"),
		extraUsage: join(home, "extra-usage.json"),
		machine: join(home, "machine.json"),
		history: join(home, "history.db"),
		historyLog: join(home, "history-calls.jsonl"),
		piModelsCache: join(runDir, "pi-models.json"),
		usageLimits: join(runDir, "usage-limits.json"),
		runDir,
		socket: socketOverride && socketOverride.length > 0 ? resolve(socketOverride) : socketPath(runDir, "helm.sock"),
		pid: join(runDir, "helmd.pid"),
		log: join(runDir, "helmd.log"),
		stopped: join(runDir, "stopped"),
		restartSchedule: join(runDir, "restart.json"),
		dispatchDir,
		dispatchSessions: join(dispatchDir, "sessions"),
		agentsDir: join(home, AGENTS_DIR),
		deletedDir: join(home, "deleted"),
		worktreesDir: join(home, "worktrees"),
		attachments: join(home, "attachments"),
		activitySessions: join(home, "activity", "sessions"),
	};
}

export function agentPaths(paths: HelmPaths, agentId: string): AgentPaths {
	const dir = join(paths.agentsDir, agentId);
	const drive = join(dir, "drive");
	return {
		dir,
		agentJson: join(dir, AGENT_JSON),
		schedules: join(dir, "schedules.json"),
		idsJson: join(dir, "ids.json"),
		needsYouHistory: join(dir, "needs-you-history.json"),
		drive,
		agentsMd: join(drive, "AGENTS.md"),
		threadsMd: join(drive, THREADS_MD),
		notesMd: join(drive, "NOTES.md"),
		digestMd: join(drive, "DIGEST.md"),
		digestJson: join(drive, "digest.json"),
		recentMd: join(drive, "RECENT.md"),
		workDir: join(dir, "work"),
		workLog: join(dir, "work", "log.jsonl"),
		workSummary: join(dir, "work", "summary.json"),
		workSessions: join(dir, "work", "sessions"),
		skills: join(drive, "skills"),
		reports: join(drive, "reports"),
		artifacts: join(drive, "artifacts"),
		outputsJson: join(dir, "outputs.json"),
		avatarJson: join(dir, "avatar.json"),
		handoffs: join(drive, "handoffs"),
		threadsDir: join(dir, "threads"),
		tasksDir: join(dir, "tasks"),
		sessionsDir: join(dir, "sessions"),
		worktreesDir: join(paths.worktreesDir, agentId),
	};
}

export function threadJsonPath(paths: HelmPaths, agentId: string, threadId: string): string {
	return join(agentPaths(paths, agentId).threadsDir, `${threadId}.json`);
}

export function taskJsonPath(paths: HelmPaths, agentId: string, taskId: string): string {
	return join(agentPaths(paths, agentId).tasksDir, `${taskId}.json`);
}

/** Session file of a thread: `agents/<slug>/sessions/<thread-id>.jsonl`. */
export function threadSessionPath(paths: HelmPaths, agentId: string, threadId: string): string {
	return join(agentPaths(paths, agentId).sessionsDir, `${threadId}.jsonl`);
}

export function worktreePath(paths: HelmPaths, agentId: string, threadSlug: string): string {
	return join(paths.worktreesDir, agentId, threadSlug);
}
