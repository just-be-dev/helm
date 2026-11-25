/**
 * Helm events: the lines of `events.jsonl` and the payload of `event` notifications.
 * helmd assigns `seq` (monotonic, starting at 1, never reused) and `time` when it appends.
 */

import type {
	Captain,
	DeliveryMode,
	DeliveryOutcome,
	Digest,
	Schedule,
	Thread,
	ThreadState,
	ThreadUsage,
} from "./model.ts";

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
}

/** A message was delivered to a captain (from the user via the bridge or CLI, a schedule, or a report). */
export interface CaptainMessageEvent extends EventBase {
	type: "captain.message";
	captainId: string;
	threadId: string;
	messageId: string;
	text: string;
	source: "user" | "schedule" | "report" | "system";
	mode: DeliveryMode;
	delivery: DeliveryOutcome;
}

/**
 * A captain's turn settled with a reply. The bridge shows it when `inReplyToUser` is true or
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
}

export interface ScheduleFiredEvent extends EventBase {
	type: "schedule.fired";
	captainId: string;
	schedule: Schedule;
}

/**
 * Stored classifier credentials changed (`settings.setCredentials`). Names the fields only, never
 * values. The bridge drops its cached classifier choice so the change applies to the next message.
 */
export interface SettingsChangedEvent extends EventBase {
	type: "settings.changed";
	fields: string[];
}

export type HelmEvent =
	| DaemonStartedEvent
	| DaemonStoppingEvent
	| CaptainChangedEvent
	| CaptainMessageEvent
	| CaptainReplyEvent
	| ThreadCreatedEvent
	| ThreadStateEvent
	| ThreadReplyEvent
	| ThreadReportEvent
	| ThreadArchivedEvent
	| DigestChangedEvent
	| ScheduleFiredEvent
	| SettingsChangedEvent;

export type HelmEventType = HelmEvent["type"];

export const HELM_EVENT_TYPES: readonly HelmEventType[] = [
	"daemon.started",
	"daemon.stopping",
	"captain.changed",
	"captain.message",
	"captain.reply",
	"thread.created",
	"thread.state",
	"thread.reply",
	"thread.report",
	"thread.archived",
	"digest.changed",
	"schedule.fired",
	"settings.changed",
];

/** Distributes Omit over the union so each member keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event before helmd assigns `seq` and `time` (what publishers pass to the event log). */
export type HelmEventInput = DistributiveOmit<HelmEvent, "seq" | "time"> & { time?: string };

export type EventOfType<T extends HelmEventType> = Extract<HelmEvent, { type: T }>;
