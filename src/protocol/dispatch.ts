/**
 * The Orchestrator host (WP10, DESIGN.md "The Helm app"): helmd runs Orchestrator as a Pi child for
 * clients without a terminal (the Helm app) and exposes it through the `dispatch.*` methods and
 * `dispatch.event` notifications. Notifications are a live view of one process and are not written
 * to events.jsonl; the transcript is Orchestrator's session file (`dispatch.read`).
 */

import * as Schema from "effect/Schema";
import { ImageInput, ImageRef } from "./attachments.ts";
import { ModelRef } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/**
 * Custom types of the Helm items the Orchestrator extension puts into its thread. Mirrors `HELM_MESSAGE`
 * in src/extension/shared/messages.ts (a test keeps them equal); helmd may not import extension code.
 */
export const DISPATCH_ITEM_TYPES = [
	"helm-routed",
	"helm-reply",
	"helm-needs-you",
	"helm-answer",
	"helm-notice",
	"helm-handoff",
] as const;

/**
 * Custom message type of a user message the Orchestrator extension held while offline: stored in
 * the session without starting a turn (docs/DESIGN.md "Offline"); `dispatch.read` returns it as a
 * `user` item.
 */
export const DISPATCH_HELD_TYPE = "helm-held";

export const DispatchHostStatus = Schema.Literals(["stopped", "starting", "ready", "error"]).annotate({
	identifier: "DispatchHostStatus",
});
export type DispatchHostStatus = typeof DispatchHostStatus.Type;

/** A dialog the hosted Orchestrator asked (Pi's extension UI `select` / `confirm` / `input` / `editor`). */
export const DispatchDialog = MutableStruct({
	id: Schema.String,
	method: Schema.Literals(["select", "confirm", "input", "editor"]),
	title: Schema.String,
	message: Schema.optionalKey(Schema.String),
	options: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	placeholder: Schema.optionalKey(Schema.String),
	prefill: Schema.optionalKey(Schema.String),
	/** When it was asked (ISO time). */
	time: Schema.String,
}).annotate({ identifier: "DispatchDialog" });
export interface DispatchDialog extends Schema.Schema.Type<typeof DispatchDialog> {}

/** The answer to a dialog: `{ value }` (select, input, editor), `{ confirmed }`, or `{ cancelled: true }`. */
export const DispatchDialogAnswer = Schema.Union([
	MutableStruct({
		value: Schema.String,
	}),
	MutableStruct({
		confirmed: Schema.Boolean,
	}),
	MutableStruct({
		cancelled: Schema.Literal(true),
	}),
]).annotate({ identifier: "DispatchDialogAnswer" });
export type DispatchDialogAnswer = typeof DispatchDialogAnswer.Type;

/**
 * A one-click fix helmd recognised in a notice: a shell command the app runs in its inline
 * terminal when the user clicks the button. `kind` names the recogniser
 * (`src/daemon/dispatch-host/notice-actions.ts`); `mcp-login` is "<server>: needs sign-in" from
 * Pi's MCP status notice, fixed by `pi mcp login <server>`.
 */
export const DispatchNoticeAction = MutableStruct({
	kind: Schema.Literals(["mcp-login"]),
	/** The button's text, e.g. "Sign in to platform". */
	label: Schema.String,
	/** Exactly what runs (shown on the button's tooltip and in the terminal). */
	command: Schema.String,
	/** What it fixes, e.g. the MCP server's name. */
	target: Schema.String,
}).annotate({ identifier: "DispatchNoticeAction" });
export interface DispatchNoticeAction extends Schema.Schema.Type<typeof DispatchNoticeAction> {}

/** A `ui.notify` from the hosted Orchestrator: command output (`/agent list`), warnings, errors. */
export const DispatchNotice = MutableStruct({
	id: Schema.String,
	level: Schema.Literals(["info", "warning", "error"]),
	text: Schema.String,
	time: Schema.String,
	/** One-click fixes helmd recognised in the text (absent when none). */
	actions: Schema.optionalKey(Schema.mutable(Schema.Array(DispatchNoticeAction))),
}).annotate({ identifier: "DispatchNotice" });
export interface DispatchNotice extends Schema.Schema.Type<typeof DispatchNotice> {}

export const DispatchHostState = MutableStruct({
	status: DispatchHostStatus,
	/** True while the Orchestrator model runs a turn. */
	busy: Schema.Boolean,
	/** The Orchestrator session file in use (or the one the next start continues). */
	sessionFile: Schema.optionalKey(Schema.String),
	model: Schema.optionalKey(ModelRef),
	thinkingLevel: Schema.optionalKey(Schema.String),
	/** Process id of the hosted Orchestrator while it runs. */
	pid: Schema.optionalKey(Schema.Finite),
	/** Why the last start failed or the process died (`status` "error"). */
	error: Schema.optionalKey(Schema.String),
	/** Dialogs waiting for an answer. */
	dialogs: Schema.mutable(Schema.Array(DispatchDialog)),
	/** The newest notices (at most 50), oldest first. */
	notices: Schema.mutable(Schema.Array(DispatchNotice)),
	/** `ui.setStatus` lines by key (e.g. the router's last decision under `helm-router`). */
	statusLines: Schema.Record(Schema.String, Schema.mutableKey(Schema.String)),
	/** Clients subscribed to `dispatch.event`. */
	subscribers: Schema.Finite,
}).annotate({ identifier: "DispatchHostState" });
export interface DispatchHostState extends Schema.Schema.Type<typeof DispatchHostState> {}

/** An item of the Orchestrator transcript (`dispatch.read`). */
export const DispatchItem = MutableStruct({
	/** Pi session entry id: the cursor for `sinceEntryId`. */
	entryId: Schema.String,
	timestamp: Schema.String,
	role: Schema.Literals(["user", "assistant", "tool", "helm", "custom", "summary"]),
	/** Plain text (for `helm` items, the item's plain-text fallback). */
	text: Schema.String,
	/** Assistant messages: names of the tools it called, in order. */
	toolCalls: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Assistant messages: the model's thinking text, when it wrote any (truncated past 8000 characters). */
	thinking: Schema.optionalKey(Schema.String),
	/** Tool results. */
	toolName: Schema.optionalKey(Schema.String),
	isError: Schema.optionalKey(Schema.Boolean),
	/** Assistant messages that ended in an error or were aborted. */
	stopReason: Schema.optionalKey(Schema.String),
	errorMessage: Schema.optionalKey(Schema.String),
	/**
	 * Assistant messages: the error was a network error (`isNetworkError`). Orchestrator retries the
	 * turn when the network is back; clients show it as a muted note, not as a failure. Consecutive
	 * ones (Pi's retries) are collapsed into the last.
	 */
	network: Schema.optionalKey(Schema.Literal(true)),
	/** `helm` and `custom` items: the custom type (`helm-routed`, `helm-reply`, `helm-needs-you`, `helm-notice`). */
	customType: Schema.optionalKey(Schema.String),
	/** `helm` items: the item's details (`HelmRoutedDetails`, … in src/extension/shared/messages.ts). */
	details: Schema.optionalKey(Schema.Unknown),
	/**
	 * User messages: the images they carried (escalated messages the Orchestrator model read). helmd
	 * stores them under `<HELM_HOME>/attachments/` when it reads the transcript.
	 */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
}).annotate({ identifier: "DispatchItem" });
export interface DispatchItem extends Schema.Schema.Type<typeof DispatchItem> {}

export const DispatchStateParams = MutableStruct({}).annotate({ identifier: "DispatchStateParams" });
export type DispatchStateParams = typeof DispatchStateParams.Type;
export const DispatchStateResult = MutableStruct({
	state: DispatchHostState,
}).annotate({ identifier: "DispatchStateResult" });
export interface DispatchStateResult extends Schema.Schema.Type<typeof DispatchStateResult> {}

export const DispatchOpenParams = MutableStruct({}).annotate({ identifier: "DispatchOpenParams" });
export type DispatchOpenParams = typeof DispatchOpenParams.Type;
export const DispatchOpenResult = MutableStruct({
	state: DispatchHostState,
}).annotate({ identifier: "DispatchOpenResult" });
export interface DispatchOpenResult extends Schema.Schema.Type<typeof DispatchOpenResult> {}

/**
 * The feed card a message replies to (the app's Reply): helmd sends it straight to `agentId`, with
 * a short reference to that exchange before the user's text (src/protocol/reply-to.ts).
 */
export const DispatchReplyTo = MutableStruct({
	agentId: Schema.String,
	/** The card's user message (`helm-routed` `messageId`). */
	messageId: Schema.optionalKey(Schema.String),
	/** The Orchestrator entry id of the agent's reply on the card (`helm-reply`). */
	replyId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DispatchReplyTo" });
export interface DispatchReplyTo extends Schema.Schema.Type<typeof DispatchReplyTo> {}

export const DispatchSendParams = MutableStruct({
	/** May be empty when `images` are given. */
	text: Schema.String,
	/** While the Orchestrator model runs a turn: `steer` (default) or `followUp`. */
	behavior: Schema.optionalKey(Schema.Literals(["steer", "followUp"])),
	/**
	 * Images to send with the message (base64, checked against `attachments` in config.json). They
	 * reach Orchestrator as image content of the user message, so the router forwards them to the
	 * agent it picks, and the Orchestrator model sees them when it takes the message. Pi hands a slash
	 * command only its argument text, so for `/to …` helmd stores the images and appends their file
	 * paths to the text instead (Orchestrator reads image paths in a message as attachments).
	 */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageInput))),
	/** Reply to this feed card: no classifier call, and the agent gets a reference to the exchange. */
	replyTo: Schema.optionalKey(DispatchReplyTo),
	/**
	 * The message's id, chosen by the client so it can find the answer: the routed item
	 * (`helm-routed` `messageId`) and the agent's reply (`helm-reply` `inReplyTo`) carry it. Letters,
	 * digits, `-` and `_`, at most 80 (src/protocol/message-id.ts). Default: Dispatch picks one.
	 */
	messageId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DispatchSendParams" });
export interface DispatchSendParams extends Schema.Schema.Type<typeof DispatchSendParams> {}
export const DispatchSendResult = MutableStruct({
	/** Pi's disposition: `handled` means the router (or a command) consumed it without a model turn. */
	disposition: Schema.Literals(["started", "queued", "handled"]),
}).annotate({ identifier: "DispatchSendResult" });
export interface DispatchSendResult extends Schema.Schema.Type<typeof DispatchSendResult> {}

export const DispatchReadParams = MutableStruct({
	/** Only items after this entry id. Unknown id: from the start (`reset` is then true). */
	sinceEntryId: Schema.optionalKey(Schema.String),
	/** Keep the last N items. Default 200. */
	limit: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "DispatchReadParams" });
export interface DispatchReadParams extends Schema.Schema.Type<typeof DispatchReadParams> {}
export const DispatchReadResult = MutableStruct({
	sessionFile: Schema.optionalKey(Schema.String),
	items: Schema.mutable(Schema.Array(DispatchItem)),
	/** The last entry id in the file (pass it as `sinceEntryId` next time). */
	lastEntryId: Schema.optionalKey(Schema.String),
	/** `limit` dropped older items. */
	truncated: Schema.optionalKey(Schema.Boolean),
	/** `sinceEntryId` was not found (a new session, or another file): these items are from the start. */
	reset: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DispatchReadResult" });
export interface DispatchReadResult extends Schema.Schema.Type<typeof DispatchReadResult> {}

export const DispatchAbortParams = MutableStruct({}).annotate({ identifier: "DispatchAbortParams" });
export type DispatchAbortParams = typeof DispatchAbortParams.Type;
export const DispatchAbortResult = MutableStruct({
	aborted: Schema.Boolean,
}).annotate({ identifier: "DispatchAbortResult" });
export interface DispatchAbortResult extends Schema.Schema.Type<typeof DispatchAbortResult> {}

export const DispatchRespondParams = MutableStruct({
	dialogId: Schema.String,
	answer: DispatchDialogAnswer,
}).annotate({ identifier: "DispatchRespondParams" });
export interface DispatchRespondParams extends Schema.Schema.Type<typeof DispatchRespondParams> {}
export const DispatchRespondResult = MutableStruct({
	/** False when the dialog was already answered, cancelled, or never existed. */
	ok: Schema.Boolean,
}).annotate({ identifier: "DispatchRespondResult" });
export interface DispatchRespondResult extends Schema.Schema.Type<typeof DispatchRespondResult> {}

export const DispatchNewParams = MutableStruct({}).annotate({ identifier: "DispatchNewParams" });
export type DispatchNewParams = typeof DispatchNewParams.Type;
export const DispatchNewResult = MutableStruct({
	/** False when Orchestrator (or a dialog answer) cancelled the switch. */
	switched: Schema.Boolean,
	sessionFile: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DispatchNewResult" });
export interface DispatchNewResult extends Schema.Schema.Type<typeof DispatchNewResult> {}

export const DispatchStopParams = MutableStruct({}).annotate({ identifier: "DispatchStopParams" });
export type DispatchStopParams = typeof DispatchStopParams.Type;
export const DispatchStopResult = MutableStruct({
	stopped: Schema.Boolean,
}).annotate({ identifier: "DispatchStopResult" });
export interface DispatchStopResult extends Schema.Schema.Type<typeof DispatchStopResult> {}

/**
 * Where the user last caught up with the Orchestrator feed (`dispatch/seen.json`, this machine only,
 * like the session it marks). The app moves it while the feed is in front of the user; its "Since
 * you left" divider sits after `until`.
 */
export const DispatchSeen = MutableStruct({
	/** The time of the newest feed entry the user had in front of them (ISO). */
	until: Schema.String,
	/** When that was (ISO): the moment they last looked. */
	at: Schema.String,
}).annotate({ identifier: "DispatchSeen" });
export interface DispatchSeen extends Schema.Schema.Type<typeof DispatchSeen> {}

/** Read the mark; with `until`, move it there first (never back: an older `until` changes nothing). */
export const DispatchSeenParams = MutableStruct({
	until: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DispatchSeenParams" });
export interface DispatchSeenParams extends Schema.Schema.Type<typeof DispatchSeenParams> {}
export const DispatchSeenResult = MutableStruct({
	/** None until the user first looked. */
	seen: Schema.optionalKey(DispatchSeen),
}).annotate({ identifier: "DispatchSeenResult" });
export interface DispatchSeenResult extends Schema.Schema.Type<typeof DispatchSeenResult> {}

export const DispatchSubscribeParams = MutableStruct({}).annotate({ identifier: "DispatchSubscribeParams" });
export type DispatchSubscribeParams = typeof DispatchSubscribeParams.Type;
export const DispatchSubscribeResult = MutableStruct({
	subscriptionId: Schema.String,
	state: DispatchHostState,
}).annotate({ identifier: "DispatchSubscribeResult" });
export interface DispatchSubscribeResult extends Schema.Schema.Type<typeof DispatchSubscribeResult> {}

export const DispatchUnsubscribeParams = MutableStruct({
	subscriptionId: Schema.String,
}).annotate({ identifier: "DispatchUnsubscribeParams" });
export interface DispatchUnsubscribeParams extends Schema.Schema.Type<typeof DispatchUnsubscribeParams> {}
export const DispatchUnsubscribeResult = MutableStruct({
	unsubscribed: Schema.Boolean,
}).annotate({ identifier: "DispatchUnsubscribeResult" });
export interface DispatchUnsubscribeResult extends Schema.Schema.Type<typeof DispatchUnsubscribeResult> {}

export const DispatchEvent = Schema.Union([
	MutableStruct({
		type: Schema.Literal("state"),
		state: DispatchHostState,
	}),
	MutableStruct({
		type: Schema.Literal("changed"),
		sessionFile: Schema.optionalKey(Schema.String),
	}),
	MutableStruct({
		type: Schema.Literal("stream"),
		text: Schema.String,
		thinking: Schema.optionalKey(Schema.String),
		done: Schema.optionalKey(Schema.Boolean),
	}),
	MutableStruct({
		type: Schema.Literal("tool"),
		name: Schema.String,
		phase: Schema.Literals(["start", "end"]),
		isError: Schema.optionalKey(Schema.Boolean),
	}),
	MutableStruct({
		type: Schema.Literal("notice"),
		notice: DispatchNotice,
	}),
	MutableStruct({
		type: Schema.Literal("status"),
		key: Schema.String,
		text: Schema.optionalKey(Schema.String),
	}),
	MutableStruct({
		type: Schema.Literal("dialog"),
		dialog: DispatchDialog,
	}),
	MutableStruct({
		type: Schema.Literal("dialogClosed"),
		id: Schema.String,
	}),
]).annotate({ identifier: "DispatchEvent" });
export type DispatchEvent = typeof DispatchEvent.Type;

/** Server → client notification: `{"jsonrpc":"2.0","method":"dispatch.event","params":{subscriptionId, event}}`. */
export const DispatchEventNotificationParams = MutableStruct({
	subscriptionId: Schema.String,
	event: DispatchEvent,
}).annotate({ identifier: "DispatchEventNotificationParams" });
export interface DispatchEventNotificationParams extends Schema.Schema.Type<typeof DispatchEventNotificationParams> {}
export const DISPATCH_EVENT_NOTIFICATION = "dispatch.event";
/** The notification's name before the rename; helmd sends it to clients that subscribed with `bridge.subscribe`. */
export const LEGACY_DISPATCH_EVENT_NOTIFICATION = "bridge.event";
