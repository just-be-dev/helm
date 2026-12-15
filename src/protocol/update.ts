/**
 * Auto-update (docs/DESIGN.md "Auto-update"): helmd keeps the checkout it runs from current with
 * `origin`. `update.status` reports the last check, `update.run` checks now (and pulls unless
 * `pull: false`), `update.set` changes `autoUpdate` in config.json.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/**
 * How the last check ended:
 * - `up_to_date`: the branch equals origin's;
 * - `updated`: it was fast-forwarded (live reload applies the commits);
 * - `behind`: origin has new commits, not pulled (`update.run { pull: false }`);
 * - `skipped`: not pulled, and that is fine (ahead, diverged, dirty, another branch, a git operation);
 * - `error`: the fetch or the merge failed.
 */
export const UpdateOutcome = Schema.Literals(["up_to_date", "updated", "behind", "skipped", "error"]).annotate({
	identifier: "UpdateOutcome",
});
export type UpdateOutcome = typeof UpdateOutcome.Type;

export const UpdateStatus = MutableStruct({
	/** `checkout`: helmd runs from a git checkout and follows origin; `release`: not built yet (phase 2). */
	mode: Schema.Literals(["checkout", "release"]),
	enabled: Schema.Boolean,
	intervalMinutes: Schema.Finite,
	/** The checkout helmd follows (checkout mode). */
	checkout: Schema.optionalKey(Schema.String),
	/** The branch it follows (`dev.branch`). */
	branch: Schema.optionalKey(Schema.String),
	/** A check is running now. */
	running: Schema.Boolean,
	/** When the last check finished (ISO 8601). */
	checkedAt: Schema.optionalKey(Schema.String),
	outcome: Schema.optionalKey(UpdateOutcome),
	/** One line for people: "Up to date", "Skipped: local main is 4 ahead of origin". */
	text: Schema.String,
	/** Commits HEAD has that origin's branch has not, and the other way round. */
	ahead: Schema.optionalKey(Schema.Finite),
	behind: Schema.optionalKey(Schema.Finite),
	/** HEAD after the check. */
	head: Schema.optionalKey(Schema.String),
	/** What git said, for `error`. */
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "UpdateStatus" });
export interface UpdateStatus extends Schema.Schema.Type<typeof UpdateStatus> {}

export const UpdateStatusParams = MutableStruct({}).annotate({ identifier: "UpdateStatusParams" });
export type UpdateStatusParams = typeof UpdateStatusParams.Type;

export const UpdateRunParams = MutableStruct({
	/** Fast-forward when the checkout is strictly behind. Default true; false only fetches and reports. */
	pull: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "UpdateRunParams" });
export interface UpdateRunParams extends Schema.Schema.Type<typeof UpdateRunParams> {}

export const UpdateSetParams = MutableStruct({
	enabled: Schema.optionalKey(Schema.Boolean),
	intervalMinutes: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "UpdateSetParams" });
export interface UpdateSetParams extends Schema.Schema.Type<typeof UpdateSetParams> {}
