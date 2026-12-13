/**
 * MCP elicitation (docs/DESIGN.md "Elicitation"): a thread's MCP transport asks the user through
 * helmd. `elicitation.open` adds a needs-you item on the thread's agent (`DigestItem.elicitation`);
 * the user's answer goes back to the thread as an `elicitation.answered` event; the thread closes
 * the item with `elicitation.close` when the call returns.
 */

import * as Schema from "effect/Schema";
import { ElicitationMode, NeedsYouOutcome } from "./model.ts";
import { MutableStruct } from "./schema.ts";

export const ElicitationOpenParams = MutableStruct({
	/** The waiting thread; omitted means the caller's own thread (thread role) or agent thread. */
	threadId: Schema.optionalKey(Schema.String),
	/** The MCP server's name (as in mcp.json). */
	server: Schema.String,
	mode: ElicitationMode,
	/** The server's message, shown as the item's text. */
	message: Schema.String,
	/** URL mode: the page the user opens. Required when `mode` is "url". */
	url: Schema.optionalKey(Schema.String),
	/** Form mode: the MCP `requestedSchema` (a flat JSON Schema object). Required when `mode` is "form". */
	requestedSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
	/** When helmd drops the item if still open (ISO 8601). */
	expiresAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ElicitationOpenParams" });
export interface ElicitationOpenParams extends Schema.Schema.Type<typeof ElicitationOpenParams> {}
export const ElicitationOpenResult = MutableStruct({
	/** The needs-you item's id (on the thread's agent). */
	itemId: Schema.String,
}).annotate({ identifier: "ElicitationOpenResult" });
export interface ElicitationOpenResult extends Schema.Schema.Type<typeof ElicitationOpenResult> {}

export const ElicitationCloseParams = MutableStruct({
	itemId: Schema.String,
	/** "resolved" when the call returned, "dropped" on abort or expiry. */
	outcome: NeedsYouOutcome,
}).annotate({ identifier: "ElicitationCloseParams" });
export interface ElicitationCloseParams extends Schema.Schema.Type<typeof ElicitationCloseParams> {}
export const ElicitationCloseResult = MutableStruct({
	/** False when the item was already gone. */
	closed: Schema.Boolean,
}).annotate({ identifier: "ElicitationCloseResult" });
export interface ElicitationCloseResult extends Schema.Schema.Type<typeof ElicitationCloseResult> {}
