/**
 * Merge on pick (docs/DESIGN.md "Merge on pick"): a needs-you item whose option merges a branch.
 * The agent offers it with an explicit `MergeOffer`; helmd checks it, keeps it on the item as
 * `DigestItem.merge`, and merges exactly `commit` when the user picks `option`. No merge is ever
 * inferred from an option's label.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** Longest merge commit message. */
export const MERGE_MESSAGE_MAX = 5000;

/** What an agent passes to offer a merge (`digest.needsYou` `merge`, the `needs_you` tool). */
export const MergeOffer = MutableStruct({
	/** Label of the item's option that merges. */
	option: Schema.String,
	/** A checkout of the repository. Default: the agent's project directory. */
	project: Schema.optionalKey(Schema.String),
	/** The local branch to merge. */
	branch: Schema.String,
	/** The reviewed commit: must be the branch's head when it is offered. */
	commit: Schema.String,
	/** The local branch that gets it. Default `main`. */
	into: Schema.optionalKey(Schema.String),
	/** Whether to push `into` to origin. Default true. */
	push: Schema.optionalKey(Schema.Boolean),
	/** The merge commit's message. */
	message: Schema.String,
}).annotate({ identifier: "MergeOffer" });
export interface MergeOffer extends Schema.Schema.Type<typeof MergeOffer> {}

/** `merging`: the user picked it and helmd is at it. `failed`: it stopped (`note`); the agent was told. */
export const MergeState = Schema.Literals(["merging", "failed"]).annotate({ identifier: "MergeState" });
export type MergeState = typeof MergeState.Type;

/** The checked offer on a needs-you item (`DigestItem.merge`), set by helmd. */
export const DigestMerge = MutableStruct({
	option: Schema.String,
	/** Top of the checkout. */
	project: Schema.String,
	branch: Schema.String,
	/** Full commit id: what the user's pick merges. */
	commit: Schema.String,
	into: Schema.String,
	push: Schema.Boolean,
	message: Schema.String,
	/** The agent's thread that works on `branch`: its task is done once merged. */
	threadId: Schema.optionalKey(Schema.String),
	/** Absent while the offer waits for the user. */
	state: Schema.optionalKey(MergeState),
	/** For people: why it stopped, or why the user is asked again (the branch moved). */
	note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestMerge" });
export interface DigestMerge extends Schema.Schema.Type<typeof DigestMerge> {}

/** `moved`: the branch had other commits than the user saw; nothing merged and the item asks again. */
export const MergePhase = Schema.Literals(["merged", "failed", "moved"]).annotate({ identifier: "MergePhase" });
export type MergePhase = typeof MergePhase.Type;
