/**
 * The messages between the browser extension and its native host (DESIGN.md "Browser
 * extension"). Each is one Chrome native-messaging frame (`framing.ts`).
 *
 * The extension sends requests `{ id, method, params }`; the host answers each with
 * `{ id, result }` or `{ id, error: { code, message } }`, and pushes `{ push: "event", event }`
 * (helmd events, after `subscribe`) and `{ push: "status", … }` (the helmd connection) at any time.
 * The extension imports only the types (`import type`), so these schemas stay out of its bundle.
 */

import * as Schema from "effect/Schema";
import { ImageInput } from "../protocol/attachments.ts";
import type { HelmEvent } from "../protocol/events.ts";
import { MutableStruct } from "../protocol/schema.ts";
import type { ComposeResult } from "./compose.ts";
import type { CaptainHint } from "./context-block.ts";
import type { MatchResult } from "./match.ts";

/** The native messaging host's name (`allowed_origins` is pinned to the extension's id). */
export const NATIVE_HOST_NAME = "dev.helm.browser";

/** The extension's id, fixed by the `key` in `browser/manifest.json`. */
export const EXTENSION_ID = "kekaopemlgfhfhmdakkmhfgiaeimkebj";

export const BrowserRequest = MutableStruct({
	id: Schema.Finite,
	method: Schema.String,
	params: Schema.optionalKey(Schema.Unknown),
}).annotate({ identifier: "BrowserRequest" });
export interface BrowserRequest extends Schema.Schema.Type<typeof BrowserRequest> {}

export const MatchParams = MutableStruct({ url: Schema.String }).annotate({ identifier: "BrowserMatchParams" });
export const ConversationParams = MutableStruct({
	/** Conversation items to return. Default 40. */
	limit: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "BrowserConversationParams" });
export const SendParams = MutableStruct({
	/** The whole message: what the user typed and the `[browser]` block (`context-block.ts`). */
	text: Schema.String,
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageInput))),
}).annotate({ identifier: "BrowserSendParams" });
export interface SendParams extends Schema.Schema.Type<typeof SendParams> {}
export const MentionsParams = MutableStruct({
	/** The composer's text (what the user typed, no `[browser]` block). */
	text: Schema.String,
	/** The cursor, a UTF-16 offset into `text`. Default: the end. */
	cursor: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "BrowserMentionsParams" });

/**
 * One line of the conversation the panel shows, from the Dispatch transcript: the messages sent from
 * the browser, where the router sent them, and the replies (the captain's, or Dispatch's own).
 */
export interface ConversationItem {
	entryId: string;
	timestamp: string;
	/** `user`: a message sent from the browser; `captain`: a captain's reply; `dispatch`: Dispatch's own reply. */
	role: "user" | "captain" | "dispatch";
	/** The whole message for `user` items (the panel folds the `[browser]` block). */
	text: string;
	/** `user` items: the captains the message went to (names), once routed. */
	to?: string[];
	/** `user` items: Dispatch's message id, which a captain's `captain.reply` names in `inReplyTo`. */
	messageId?: string;
	/** `captain` items: the captain's id and name. */
	captainId?: string;
	from?: string;
}

/** Results by method. */
export interface BrowserMethods {
	/** The host and helmd it talks to. */
	hello: { params: undefined; result: { version: string; helmHome: string; connected: boolean } };
	/**
	 * Match a tab URL to captains (looks up a localhost port's dev server). `hints` are the
	 * candidates as the `[browser]` block names them, best first; a hint, never a choice.
	 */
	match: {
		params: { url: string };
		result: MatchResult & { hints: CaptainHint[]; serverCwd?: string; serverCommand?: string };
	};
	/** The browser's exchanges in the Dispatch transcript, oldest first. */
	conversation: { params: { limit?: number }; result: { items: ConversationItem[] } };
	/** `dispatch.send`: the message reaches Dispatch as the user's, like one typed in the Helm app. */
	send: { params: SendParams; result: { disposition: "started" | "queued" | "handled" } };
	/**
	 * The composer's `@` completion at the cursor (captains from helmd, Dispatch's own matching) and
	 * where the text is addressed (`compose.ts`).
	 */
	mentions: { params: { text: string; cursor?: number }; result: ComposeResult };
	/** Start pushing helmd events (captain replies, so the panel shows them live). */
	subscribe: { params: undefined; result: { subscribed: true } };
}
export type BrowserMethod = keyof BrowserMethods;

export type BrowserResponse =
	| { id: number; result: unknown }
	| { id: number; error: { code: number; message: string; data?: unknown } };

export type BrowserPush =
	| { push: "event"; event: HelmEvent }
	| { push: "status"; status: "connected" | "disconnected"; message?: string };

/** The helmd event types the host forwards after `subscribe`. */
export const FORWARDED_EVENTS = ["captain.reply"] as const satisfies ReadonlyArray<HelmEvent["type"]>;
