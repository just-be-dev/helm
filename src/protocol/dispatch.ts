/**
 * The Dispatch host (WP10, DESIGN.md "The Helm app"): helmd runs Dispatch as a Pi child for
 * clients without a terminal (the Helm app) and exposes it through the `dispatch.*` methods and
 * `dispatch.event` notifications. Notifications are a live view of one process and are not written
 * to events.jsonl; the transcript is Dispatch's session file (`dispatch.read`).
 */

import type { ImageInput, ImageRef } from "./attachments.ts";
import type { ModelRef } from "./model.ts";

/**
 * Custom types of the Helm items the Dispatch extension puts into its thread. Mirrors `HELM_MESSAGE`
 * in src/extension/shared/messages.ts (a test keeps them equal); helmd may not import extension code.
 */
export const DISPATCH_ITEM_TYPES = [
	"helm-routed",
	"helm-reply",
	"helm-needs-you",
	"helm-answer",
	"helm-notice",
] as const;

/**
 * Custom message type of a user message the Dispatch extension held while offline: stored in
 * the session without starting a turn (docs/DESIGN.md "Offline"); `dispatch.read` returns it as a
 * `user` item.
 */
export const DISPATCH_HELD_TYPE = "helm-held";

export type DispatchHostStatus = "stopped" | "starting" | "ready" | "error";

/** A dialog the hosted Dispatch asked (Pi's extension UI `select` / `confirm` / `input` / `editor`). */
export interface DispatchDialog {
	id: string;
	method: "select" | "confirm" | "input" | "editor";
	title: string;
	message?: string;
	options?: string[];
	placeholder?: string;
	prefill?: string;
	/** When it was asked (ISO time). */
	time: string;
}

/** The answer to a dialog: `{ value }` (select, input, editor), `{ confirmed }`, or `{ cancelled: true }`. */
export type DispatchDialogAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };

/** A `ui.notify` from the hosted Dispatch: command output (`/captain list`), warnings, errors. */
export interface DispatchNotice {
	id: string;
	level: "info" | "warning" | "error";
	text: string;
	time: string;
}

export interface DispatchHostState {
	status: DispatchHostStatus;
	/** True while the Dispatch model runs a turn. */
	busy: boolean;
	/** The Dispatch session file in use (or the one the next start continues). */
	sessionFile?: string;
	model?: ModelRef;
	thinkingLevel?: string;
	/** Process id of the hosted Dispatch while it runs. */
	pid?: number;
	/** Why the last start failed or the process died (`status` "error"). */
	error?: string;
	/** Dialogs waiting for an answer. */
	dialogs: DispatchDialog[];
	/** The newest notices (at most 50), oldest first. */
	notices: DispatchNotice[];
	/** `ui.setStatus` lines by key (e.g. the router's last decision under `helm-router`). */
	statusLines: Record<string, string>;
	/** Clients subscribed to `dispatch.event`. */
	subscribers: number;
}

/** An item of the Dispatch transcript (`dispatch.read`). */
export interface DispatchItem {
	/** Pi session entry id: the cursor for `sinceEntryId`. */
	entryId: string;
	timestamp: string;
	role: "user" | "assistant" | "tool" | "helm" | "custom" | "summary";
	/** Plain text (for `helm` items, the item's plain-text fallback). */
	text: string;
	/** Assistant messages: names of the tools it called, in order. */
	toolCalls?: string[];
	/** Tool results. */
	toolName?: string;
	isError?: boolean;
	/** Assistant messages that ended in an error or were aborted. */
	stopReason?: string;
	errorMessage?: string;
	/**
	 * Assistant messages: the error was a network error (`isNetworkError`). Dispatch retries the
	 * turn when the network is back; clients show it as a muted note, not as a failure. Consecutive
	 * ones (Pi's retries) are collapsed into the last.
	 */
	network?: true;
	/** `helm` and `custom` items: the custom type (`helm-routed`, `helm-reply`, `helm-needs-you`, `helm-notice`). */
	customType?: string;
	/** `helm` items: the item's details (`HelmRoutedDetails`, … in src/extension/shared/messages.ts). */
	details?: unknown;
	/**
	 * User messages: the images they carried (escalated messages the Dispatch model read). helmd
	 * stores them under `<HELM_HOME>/attachments/` when it reads the transcript.
	 */
	images?: ImageRef[];
}

export type DispatchStateParams = Record<string, never>;
export interface DispatchStateResult {
	state: DispatchHostState;
}

export type DispatchOpenParams = Record<string, never>;
export interface DispatchOpenResult {
	state: DispatchHostState;
}

export interface DispatchSendParams {
	/** May be empty when `images` are given. */
	text: string;
	/** While the Dispatch model runs a turn: `steer` (default) or `followUp`. */
	behavior?: "steer" | "followUp";
	/**
	 * Images to send with the message (base64, checked against `attachments` in config.json). They
	 * reach Dispatch as image content of the user message, so the router forwards them to the
	 * captain it picks, and the Dispatch model sees them when it takes the message. Pi hands a slash
	 * command only its argument text, so for `/to …` helmd stores the images and appends their file
	 * paths to the text instead (Dispatch reads image paths in a message as attachments).
	 */
	images?: ImageInput[];
}
export interface DispatchSendResult {
	/** Pi's disposition: `handled` means the router (or a command) consumed it without a model turn. */
	disposition: "started" | "queued" | "handled";
}

export interface DispatchReadParams {
	/** Only items after this entry id. Unknown id: from the start (`reset` is then true). */
	sinceEntryId?: string;
	/** Keep the last N items. Default 200. */
	limit?: number;
}
export interface DispatchReadResult {
	sessionFile?: string;
	items: DispatchItem[];
	/** The last entry id in the file (pass it as `sinceEntryId` next time). */
	lastEntryId?: string;
	/** `limit` dropped older items. */
	truncated?: boolean;
	/** `sinceEntryId` was not found (a new session, or another file): these items are from the start. */
	reset?: boolean;
}

export type DispatchAbortParams = Record<string, never>;
export interface DispatchAbortResult {
	aborted: boolean;
}

export interface DispatchRespondParams {
	dialogId: string;
	answer: DispatchDialogAnswer;
}
export interface DispatchRespondResult {
	/** False when the dialog was already answered, cancelled, or never existed. */
	ok: boolean;
}

export type DispatchNewParams = Record<string, never>;
export interface DispatchNewResult {
	/** False when Dispatch (or a dialog answer) cancelled the switch. */
	switched: boolean;
	sessionFile?: string;
}

export type DispatchStopParams = Record<string, never>;
export interface DispatchStopResult {
	stopped: boolean;
}

export type DispatchSubscribeParams = Record<string, never>;
export interface DispatchSubscribeResult {
	subscriptionId: string;
	state: DispatchHostState;
}

export interface DispatchUnsubscribeParams {
	subscriptionId: string;
}
export interface DispatchUnsubscribeResult {
	unsubscribed: boolean;
}

export type DispatchEvent =
	| { type: "state"; state: DispatchHostState }
	/** The session file grew (or the session changed): read from your cursor. */
	| { type: "changed"; sessionFile?: string }
	/** The assistant message being written, so far. `done`: it ended (the transcript has it). */
	| { type: "stream"; text: string; thinking?: string; done?: boolean }
	| { type: "tool"; name: string; phase: "start" | "end"; isError?: boolean }
	| { type: "notice"; notice: DispatchNotice }
	| { type: "status"; key: string; text?: string }
	| { type: "dialog"; dialog: DispatchDialog }
	| { type: "dialogClosed"; id: string };

/** Server → client notification: `{"jsonrpc":"2.0","method":"dispatch.event","params":{subscriptionId, event}}`. */
export interface DispatchEventNotificationParams {
	subscriptionId: string;
	event: DispatchEvent;
}
export const DISPATCH_EVENT_NOTIFICATION = "dispatch.event";
/** The notification's name before the rename; helmd sends it to clients that subscribed with `bridge.subscribe`. */
export const LEGACY_DISPATCH_EVENT_NOTIFICATION = "bridge.event";
