/**
 * Handoffs (DESIGN.md "Handoffs"): one agent passes what it knows to another. helmd writes the
 * write-up into the receiving agent's Drive (`handoffs/<time>-<from>-<slug>.md`), delivers it to
 * that agent as a `[helm] Handoff from …` message (queued while it is busy), and publishes
 * `agent.handoff`. Agents hand off with `agent.handoff` (their `agent_handoff` tool); the user's
 * clients ask the source agent to do it with `agent.handoffRequest` (Orchestrator's `helm_handoff`,
 * `helm handoff`).
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** Longest handoff title, in characters. */
export const HANDOFF_TITLE_MAX_CHARS = 200;
/** Longest handoff body, in characters. */
export const HANDOFF_BODY_MAX_CHARS = 100_000;
/** Bodies longer than this are cut in the delivered message, which then points at the file. */
export const HANDOFF_INLINE_MAX_CHARS = 6000;
/** Longest `about` of a handoff request. */
export const HANDOFF_ABOUT_MAX_CHARS = 4000;

/** One handoff, as written and delivered. */
export const Handoff = MutableStruct({
	/** The file name without `.md` (`20260501-143005-assistant-gatehouse-vs-x`). */
	id: Schema.String,
	fromAgentId: Schema.String,
	fromName: Schema.String,
	toAgentId: Schema.String,
	toName: Schema.String,
	title: Schema.String,
	/** Absolute path of the file in the receiving agent's Drive. */
	path: Schema.String,
	/** ISO 8601. */
	time: Schema.String,
	/** The source agent's own thread id: its conversation, for `history_search` / `history_read`. */
	sourceThreadId: Schema.String,
	/** Further sources the sender named (files, artifact links, history refs). */
	refs: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** The message that delivered it (`agent.message`). */
	messageId: Schema.String,
}).annotate({ identifier: "Handoff" });
export interface Handoff extends Schema.Schema.Type<typeof Handoff> {}
