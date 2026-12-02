/**
 * Helm events: the lines of `events.jsonl` and the payload of `event` notifications.
 * helmd assigns `seq` (monotonic, starting at 1, never reused) and `time` when it appends.
 */

import type { Artifact, ArtifactVersion, OutputFile } from "./artifacts.ts";
import type { ImageRef } from "./attachments.ts";
import type { PendingRestart } from "./methods.ts";
import type {
	Captain,
	CommandProposal,
	DeliveryMode,
	DeliveryOutcome,
	Digest,
	NeedsYouRecord,
	Schedule,
	Thread,
	ThreadState,
	ThreadUsage,
} from "./model.ts";
import type { NetworkStatus } from "./network.ts";
import type { Task } from "./tasks.ts";

interface EventBase {
	seq: number;
	/** ISO 8601. */
	time: string;
	/** Set on every event about a captain or one of its threads; used by subscription filters. */
	captainId?: string;
	threadId?: string;
}

/** helmd started; `interrupted` lists threads that were running when it last stopped. */
export interface DaemonStartedEvent extends EventBase {
	type: "daemon.started";
	pid: number;
	version: string;
	interrupted: string[];
	/**
	 * Threads a draining restart paused (`Thread.pausedForRestart`): they resume by themselves now,
	 * with a `[helm]` note, and their captains get no report about it. Absent from older helmd.
	 */
	resumed?: string[];
}

/**
 * A restart was asked for, moved on, or was dropped (`daemon.restart`, live reload; `PendingRestart`
 * has the timeline). Published when it is scheduled, when it starts waiting or draining, when what
 * it waits for changes, when it starts pausing threads, and when it is cancelled or happens.
 */
export interface DaemonRestartEvent extends EventBase {
	type: "daemon.restart";
	phase: "scheduled" | "waiting" | "draining" | "pausing" | "cancelled" | "restarting";
	/** The restart as `status.daemon.pendingRestart` shows it; absent once cancelled or restarting. */
	pending?: PendingRestart;
	reason: string;
}

export interface DaemonStoppingEvent extends EventBase {
	type: "daemon.stopping";
	reason: string;
}

export interface CaptainChangedEvent extends EventBase {
	type: "captain.changed";
	captainId: string;
	change: "created" | "updated" | "archived" | "unarchived" | "deleted";
	/** The captain after the change (before it, for `deleted`). */
	captain: Captain;
	/** Set on an `updated` that changed the name or alias: what they were before. */
	renamedFrom?: { name: string; alias?: string };
}

/** A message was delivered to a captain (from the user via Dispatch or CLI, a schedule, or a report). */
export interface CaptainMessageEvent extends EventBase {
	type: "captain.message";
	captainId: string;
	threadId: string;
	messageId: string;
	text: string;
	source: "user" | "schedule" | "report" | "system";
	mode: DeliveryMode;
	delivery: DeliveryOutcome;
	/** Images that went with the message: references only, the bytes are in `<HELM_HOME>/attachments/`. */
	images?: ImageRef[];
}

/**
 * A captain's turn settled with a reply. Dispatch shows it when `inReplyToUser` is true or
 * `needsYouChanged` is true; other captain turns only move the digest.
 */
export interface CaptainReplyEvent extends EventBase {
	type: "captain.reply";
	captainId: string;
	threadId: string;
	/** Final assistant text, truncated to LAST_REPLY_MAX_CHARS. */
	text: string;
	/** The turn answered a message the user sent. */
	inReplyToUser: boolean;
	/** `messageId` of the (latest) user message it answers, when `inReplyToUser`. */
	inReplyTo?: string;
	/** Every user message the run answered, oldest first, when several were queued into one run. */
	inReplyToAll?: string[];
	/** The captain's needs-you list changed during the turn. */
	needsYouChanged: boolean;
	/**
	 * Set when the run ended with an error (a provider error after some text): `text` is what the
	 * captain wrote before it failed, and the thread is now in `error`.
	 */
	error?: string;
}

export interface ThreadCreatedEvent extends EventBase {
	type: "thread.created";
	captainId: string;
	threadId: string;
	thread: Thread;
}

/**
 * A thread's state changed. Also published with `state` equal to `prev` ("error") when a thread
 * already in `error` failed to start again, so a message that waited for it is not silent.
 */
export interface ThreadStateEvent extends EventBase {
	type: "thread.state";
	captainId: string;
	threadId: string;
	state: ThreadState;
	prev: ThreadState;
	needs?: string;
	error?: string;
	/**
	 * A draining restart paused the thread (`interrupted`, `Thread.pausedForRestart`), or it resumed
	 * after one (`running`).
	 */
	restart?: "paused" | "resumed";
	/**
	 * The run failed on a network error and the thread now waits for the network (`interrupted`,
	 * `Thread.waitingForNetwork`), or its resume after that started (`running`).
	 */
	networkWait?: "waiting" | "resumed";
}

/** Any thread's turn settled (captain or crew). For captains, `captain.reply` follows. */
export interface ThreadReplyEvent extends EventBase {
	type: "thread.reply";
	captainId: string;
	threadId: string;
	role: "captain" | "crew";
	/** Final assistant text, truncated to LAST_REPLY_MAX_CHARS. */
	text: string;
	aborted: boolean;
	/** Usage of this turn only. */
	usage: ThreadUsage;
}

export interface ThreadReportEvent extends EventBase {
	type: "thread.report";
	captainId: string;
	threadId: string;
	title: string;
	path: string;
}

/** A thread published an artifact version (`artifact.publish`). */
export interface ArtifactPublishedEvent extends EventBase {
	type: "artifact.published";
	captainId: string;
	threadId: string;
	artifact: Artifact;
	version: ArtifactVersion;
	link: string;
}

/**
 * helmd finished rendering an HTML artifact version's preview (`ArtifactVersion.preview`): `preview`
 * is the PNG's absolute path, or `failed` is set when it could not render one.
 */
export interface ArtifactPreviewEvent extends EventBase {
	type: "artifact.preview";
	captainId: string;
	artifactId: string;
	version: number;
	preview?: string;
	failed?: boolean;
}

/** A thread declared a file it produced (`output.add`). */
export interface OutputAddedEvent extends EventBase {
	type: "output.added";
	captainId: string;
	threadId: string;
	file: OutputFile;
}

export interface ThreadArchivedEvent extends EventBase {
	type: "thread.archived";
	captainId: string;
	threadId: string;
	thread: Thread;
}

export interface DigestChangedEvent extends EventBase {
	type: "digest.changed";
	captainId: string;
	digest: Digest;
	needsYouChanged: boolean;
	/**
	 * Needs-you items this change took off the open list, as helmd recorded them (see
	 * `NeedsYouRecord`). Absent when none left (and from a helmd before the record existed).
	 */
	resolved?: NeedsYouRecord[];
}

/**
 * Tasks of a captain were created or changed (docs/design/tasks.md). `tasks` holds each changed
 * task as it is now; `ready` the ids this change made ready to start (a last blocker became done).
 * A thread's state changes are `thread.state` events; they do not repeat here.
 */
export interface TaskChangedEvent extends EventBase {
	type: "task.changed";
	captainId: string;
	tasks: Task[];
	ready?: string[];
}

/**
 * A proposed command (`DigestItem.command`, DESIGN.md "Proposed commands") changed: proposed by a
 * thread, started (the user clicked Run), ended (the run's exit status came back), declined by
 * the user, or cancelled (the terminal could not be opened; the item is open again). The record
 * of who proposed what, when, and how it ended.
 */
export interface CommandChangedEvent extends EventBase {
	type: "command.changed";
	captainId: string;
	/** The proposing thread. */
	threadId: string;
	itemId: string;
	phase: "proposed" | "started" | "ended" | "declined" | "cancelled";
	command: CommandProposal;
}

export interface ScheduleFiredEvent extends EventBase {
	type: "schedule.fired";
	captainId: string;
	schedule: Schedule;
}

/**
 * Stored classifier credentials changed (`settings.setCredentials`). Names the fields only, never
 * values. Dispatch drops its cached classifier choice so the change applies to the next message.
 */
export interface SettingsChangedEvent extends EventBase {
	type: "settings.changed";
	fields: string[];
}

/** What a change to Helm's checkout touches (live reload, `dev.reload`). */
export interface ReloadParts {
	/** Code helmd runs (its import graph from src/daemon/main.ts): helmd restarts when idle. */
	daemon: boolean;
	/** Code the Pi extension runs: Pi processes reload or restart on it. */
	extension: boolean;
	/** app/: the Helm app is rebuilt and installed. */
	app: boolean;
	/** package.json or package-lock.json: dependencies are installed first. */
	deps: boolean;
}

/**
 * Live reload (docs/guide.md "Live reload"): helmd noticed new commits on the followed branch of
 * the checkout it runs from, and says how far applying them got.
 *
 * - `ready`: the new code is on disk (dependencies installed when they changed). Pi processes
 *   whose extension code changed reload now (the terminal Dispatch with `/reload` when idle).
 * - `deps_failed`: installing dependencies failed; nothing else is applied.
 * - `app_building`, `app_installed`, `app_failed`: the Helm app's rebuild. A failed build leaves
 *   the installed app as it was.
 * - `restart_pending`: helmd restarts once nothing runs (`waitingFor` says what still does).
 * - `restarting`: helmd restarts now; clients reconnect.
 */
export interface DevReloadEvent extends EventBase {
	type: "dev.reload";
	phase: "ready" | "deps_failed" | "app_building" | "app_installed" | "app_failed" | "restart_pending" | "restarting";
	/** Commits: what helmd ran before, and the new head of the branch. */
	from: string;
	to: string;
	parts: ReloadParts;
	/** One line for people. */
	text: string;
	error?: string;
	waitingFor?: string[];
}

/** A captain's recent-work summary was rewritten (`work.recent` has it). */
export interface WorkChangedEvent extends EventBase {
	type: "work.changed";
	captainId: string;
	updatedAt: string;
	entries: number;
}

/** helmd's connectivity monitor saw the network go away or come back (docs/DESIGN.md "Offline"). */
export interface NetworkChangedEvent extends EventBase {
	type: "network.changed";
	network: NetworkStatus;
	/** When it came back: since when it was offline (ISO 8601). */
	offlineSince?: string;
}

export type HelmEvent =
	| DaemonStartedEvent
	| DaemonStoppingEvent
	| DaemonRestartEvent
	| CaptainChangedEvent
	| CaptainMessageEvent
	| CaptainReplyEvent
	| ThreadCreatedEvent
	| ThreadStateEvent
	| ThreadReplyEvent
	| ThreadReportEvent
	| ThreadArchivedEvent
	| DigestChangedEvent
	| TaskChangedEvent
	| ScheduleFiredEvent
	| SettingsChangedEvent
	| DevReloadEvent
	| WorkChangedEvent
	| NetworkChangedEvent
	| ArtifactPublishedEvent
	| ArtifactPreviewEvent
	| OutputAddedEvent
	| CommandChangedEvent;

export type HelmEventType = HelmEvent["type"];

export const HELM_EVENT_TYPES: readonly HelmEventType[] = [
	"daemon.started",
	"daemon.stopping",
	"daemon.restart",
	"captain.changed",
	"captain.message",
	"captain.reply",
	"thread.created",
	"thread.state",
	"thread.reply",
	"thread.report",
	"thread.archived",
	"digest.changed",
	"task.changed",
	"schedule.fired",
	"settings.changed",
	"dev.reload",
	"work.changed",
	"network.changed",
	"artifact.published",
	"artifact.preview",
	"output.added",
	"command.changed",
];

/** Distributes Omit over the union so each member keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event before helmd assigns `seq` and `time` (what publishers pass to the event log). */
export type HelmEventInput = DistributiveOmit<HelmEvent, "seq" | "time"> & { time?: string };

export type EventOfType<T extends HelmEventType> = Extract<HelmEvent, { type: T }>;
