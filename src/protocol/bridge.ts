/**
 * The bridge host (WP10, DESIGN.md "The Helm app"): helmd runs the bridge as a Pi child for
 * clients without a terminal (the Helm app) and exposes it through the `bridge.*` methods and
 * `bridge.event` notifications. Notifications are a live view of one process and are not written
 * to events.jsonl; the transcript is the bridge's session file (`bridge.read`).
 */

import type { ImageInput, ImageRef } from "./attachments.ts";
import type { ModelRef } from "./model.ts";

/**
 * Custom types of the Helm items the bridge extension puts into its thread. Mirrors `HELM_MESSAGE`
 * in src/extension/shared/messages.ts (a test keeps them equal); helmd may not import extension code.
 */
export const BRIDGE_ITEM_TYPES = ["helm-routed", "helm-reply", "helm-needs-you", "helm-answer", "helm-notice"] as const;

export type BridgeHostStatus = "stopped" | "starting" | "ready" | "error";

/** A dialog the hosted bridge asked (Pi's extension UI `select` / `confirm` / `input` / `editor`). */
export interface BridgeDialog {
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
export type BridgeDialogAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };

/** A `ui.notify` from the hosted bridge: command output (`/captain list`), warnings, errors. */
export interface BridgeNotice {
	id: string;
	level: "info" | "warning" | "error";
	text: string;
	time: string;
}

export interface BridgeHostState {
	status: BridgeHostStatus;
	/** True while the bridge model runs a turn. */
	busy: boolean;
	/** The bridge session file in use (or the one the next start continues). */
	sessionFile?: string;
	model?: ModelRef;
	thinkingLevel?: string;
	/** Process id of the hosted bridge while it runs. */
	pid?: number;
	/** Why the last start failed or the process died (`status` "error"). */
	error?: string;
	/** Dialogs waiting for an answer. */
	dialogs: BridgeDialog[];
	/** The newest notices (at most 50), oldest first. */
	notices: BridgeNotice[];
	/** `ui.setStatus` lines by key (e.g. the router's last decision under `helm-router`). */
	statusLines: Record<string, string>;
	/** Clients subscribed to `bridge.event`. */
	subscribers: number;
}

/** An item of the bridge transcript (`bridge.read`). */
export interface BridgeItem {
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
	/** `helm` and `custom` items: the custom type (`helm-routed`, `helm-reply`, `helm-needs-you`, `helm-notice`). */
	customType?: string;
	/** `helm` items: the item's details (`HelmRoutedDetails`, … in src/extension/shared/messages.ts). */
	details?: unknown;
	/**
	 * User messages: the images they carried (escalated messages the bridge model read). helmd
	 * stores them under `<HELM_HOME>/attachments/` when it reads the transcript.
	 */
	images?: ImageRef[];
}

export type BridgeStateParams = Record<string, never>;
export interface BridgeStateResult {
	state: BridgeHostState;
}

export type BridgeOpenParams = Record<string, never>;
export interface BridgeOpenResult {
	state: BridgeHostState;
}

export interface BridgeSendParams {
	/** May be empty when `images` are given. */
	text: string;
	/** While the bridge model runs a turn: `steer` (default) or `followUp`. */
	behavior?: "steer" | "followUp";
	/**
	 * Images to send with the message (base64, checked against `attachments` in config.json). They
	 * reach the bridge as image content of the user message, so the router forwards them to the
	 * captain it picks, and the bridge model sees them when it takes the message. Pi hands a slash
	 * command only its argument text, so for `/to …` helmd stores the images and appends their file
	 * paths to the text instead (the bridge reads image paths in a message as attachments).
	 */
	images?: ImageInput[];
}
export interface BridgeSendResult {
	/** Pi's disposition: `handled` means the router (or a command) consumed it without a model turn. */
	disposition: "started" | "queued" | "handled";
}

export interface BridgeReadParams {
	/** Only items after this entry id. Unknown id: from the start (`reset` is then true). */
	sinceEntryId?: string;
	/** Keep the last N items. Default 200. */
	limit?: number;
}
export interface BridgeReadResult {
	sessionFile?: string;
	items: BridgeItem[];
	/** The last entry id in the file (pass it as `sinceEntryId` next time). */
	lastEntryId?: string;
	/** `limit` dropped older items. */
	truncated?: boolean;
	/** `sinceEntryId` was not found (a new session, or another file): these items are from the start. */
	reset?: boolean;
}

export type BridgeAbortParams = Record<string, never>;
export interface BridgeAbortResult {
	aborted: boolean;
}

export interface BridgeRespondParams {
	dialogId: string;
	answer: BridgeDialogAnswer;
}
export interface BridgeRespondResult {
	/** False when the dialog was already answered, cancelled, or never existed. */
	ok: boolean;
}

export type BridgeNewParams = Record<string, never>;
export interface BridgeNewResult {
	/** False when the bridge (or a dialog answer) cancelled the switch. */
	switched: boolean;
	sessionFile?: string;
}

export type BridgeStopParams = Record<string, never>;
export interface BridgeStopResult {
	stopped: boolean;
}

export type BridgeSubscribeParams = Record<string, never>;
export interface BridgeSubscribeResult {
	subscriptionId: string;
	state: BridgeHostState;
}

export interface BridgeUnsubscribeParams {
	subscriptionId: string;
}
export interface BridgeUnsubscribeResult {
	unsubscribed: boolean;
}

export type BridgeEvent =
	| { type: "state"; state: BridgeHostState }
	/** The session file grew (or the session changed): read from your cursor. */
	| { type: "changed"; sessionFile?: string }
	/** The assistant message being written, so far. `done`: it ended (the transcript has it). */
	| { type: "stream"; text: string; thinking?: string; done?: boolean }
	| { type: "tool"; name: string; phase: "start" | "end"; isError?: boolean }
	| { type: "notice"; notice: BridgeNotice }
	| { type: "status"; key: string; text?: string }
	| { type: "dialog"; dialog: BridgeDialog }
	| { type: "dialogClosed"; id: string };

/** Server → client notification: `{"jsonrpc":"2.0","method":"bridge.event","params":{subscriptionId, event}}`. */
export interface BridgeEventNotificationParams {
	subscriptionId: string;
	event: BridgeEvent;
}
export const BRIDGE_EVENT_NOTIFICATION = "bridge.event";
