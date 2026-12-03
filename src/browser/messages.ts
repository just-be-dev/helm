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
import type { DeliveryOutcome, Deployment, DigestItem, ThreadState } from "../protocol/model.ts";
import { MutableStruct } from "../protocol/schema.ts";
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
export const CaptainParams = MutableStruct({
	captainId: Schema.String,
	/** Conversation items to return. Default 30. */
	limit: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "BrowserCaptainParams" });
export const SendParams = MutableStruct({
	captainId: Schema.String,
	text: Schema.String,
	/** Correlation id, so a retried send is not delivered twice. */
	messageId: Schema.optionalKey(Schema.String),
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageInput))),
}).annotate({ identifier: "BrowserSendParams" });
export interface SendParams extends Schema.Schema.Type<typeof SendParams> {}

/** A captain as the panel lists it. */
export interface CaptainSummary {
	id: string;
	name: string;
	alias?: string;
	headline: string;
	projectDir?: string;
	deployments: Deployment[];
	needsYou: number;
	state: ThreadState;
	threadId: string;
}

/** One line of the conversation the panel shows: the user's messages and the captain's replies. */
export interface ConversationItem {
	entryId: string;
	timestamp: string;
	role: "user" | "captain";
	text: string;
}

/** Results by method. */
export interface BrowserMethods {
	/** The host and helmd it talks to. */
	hello: { params: undefined; result: { version: string; helmHome: string; connected: boolean } };
	captains: { params: undefined; result: { captains: CaptainSummary[] } };
	/** Match a tab URL to captains (looks up a localhost port's dev server). */
	match: { params: { url: string }; result: MatchResult & { serverCwd?: string; serverCommand?: string } };
	/** A captain's summary, needs-you items and recent conversation. */
	captain: {
		params: { captainId: string; limit?: number };
		result: { captain: CaptainSummary; needsYou: DigestItem[]; conversation: ConversationItem[] };
	};
	/** `captain.send` as the user (`fromUser`), like a message typed in Dispatch. */
	send: { params: SendParams; result: { messageId: string; delivery: DeliveryOutcome; duplicate?: boolean } };
	/** Start pushing helmd events (captain messages, replies, digest and state changes). */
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
export const FORWARDED_EVENTS = [
	"captain.message",
	"captain.reply",
	"captain.changed",
	"digest.changed",
	"thread.state",
] as const satisfies ReadonlyArray<HelmEvent["type"]>;
