/**
 * Split messages: one user message with separate parts for several captains (DESIGN.md "Split
 * messages"). Dispatch splits a message by its sentence-start `@mentions`, or has the Dispatch
 * model split it (`helm_route_split`); each captain gets its own part, framed with the whole
 * message for context. helmd frames a part again when `/reroute` moves it (`routing.correct`
 * with `part`), so the framing lives here, in the contract both sides share.
 *
 * Every part is sent under the message's one id: helmd's dedup key is (captain, message id), and
 * the parts of one message go to different captains (two parts for one captain are merged before
 * sending). A reply's `inReplyTo` is that shared id, which ties each reply to the message.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** Which part of a split message a send or a routing record is (1-based `index`). */
export const SplitPartInfo = MutableStruct({
	index: Schema.Finite,
	count: Schema.Finite,
}).annotate({ identifier: "SplitPartInfo" });
export interface SplitPartInfo extends Schema.Schema.Type<typeof SplitPartInfo> {}

export const FrameSplitInput = MutableStruct({
	/** What this captain is asked to do: the shared preamble (if any) and its segment, mention removed. */
	part: Schema.String,
	/** The whole message as the user wrote it. */
	message: Schema.String,
	/** Names of the captains that got the other parts (this captain excluded). */
	others: Schema.Array(Schema.String),
}).annotate({ identifier: "FrameSplitInput" });
export interface FrameSplitInput extends Schema.Schema.Type<typeof FrameSplitInput> {}

function list(names: readonly string[]): string {
	if (names.length <= 1) return names.join("");
	return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The text a captain receives for its part of a split message. */
export function frameSplitPart(input: FrameSplitInput): string {
	const others = [...new Set(input.others)];
	const head =
		others.length > 0
			? `You were addressed in a message that also went to ${list(others)}. Do only your part; ${others.length === 1 ? "that captain handles the rest" : "those captains handle the rest"}.`
			: "You were addressed in a message that had parts for several captains. Do only your part.";
	return `${head}\n\nYour part:\n${input.part.trim()}\n\nFull message, for context:\n${input.message.trim()}`;
}
