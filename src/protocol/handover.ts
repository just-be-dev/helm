/**
 * Handover (portable agents design §2, P0-11 release / P0-14 acquire): moving an agent from this
 * machine to another. `handover.release` pauses (or stops) the agent's running turns, `wip:`
 * commits and pushes every thread branch to its project's remote, writes the agent's waiting
 * messages into the state repo (`agents/<id>/handover.json`), syncs the state repo, and releases
 * the lease with `handoverTo` set. The target machine acquires it next.
 */

import * as Schema from "effect/Schema";
import { LeaseView } from "./lease.ts";
import { MutableStruct } from "./schema.ts";

export const HandoverReleaseParams = MutableStruct({
	agentId: Schema.String,
	/** Machine id of the target. Refused when the agent's profile policy does not allow it there. */
	to: Schema.String,
	/**
	 * Stop running turns now (Pi's abort) instead of letting each reach its next step boundary.
	 * Either way the threads are paused (`pause.reason: "restart"`, mid-run) and resume on the target.
	 */
	interrupt: Schema.optionalKey(Schema.Boolean),
	/** How long running turns get to reach a step boundary before they are stopped. Default 90 s. */
	timeoutMs: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "HandoverReleaseParams" });
export interface HandoverReleaseParams extends Schema.Schema.Type<typeof HandoverReleaseParams> {}

/** One thread branch and what the release did with it. */
export const HandoverBranch = MutableStruct({
	threadId: Schema.String,
	branch: Schema.String,
	/** Normalized project remote (`github.com/a/b`); absent when the project has none. */
	remote: Schema.optionalKey(Schema.String),
	/** The branch tip after the release. */
	commit: Schema.optionalKey(Schema.String),
	/** A `wip:` commit was made of uncommitted changes. */
	wip: Schema.Boolean,
	pushed: Schema.Boolean,
	/** Why it was not pushed (no remote, no worktree), for the user. */
	warning: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "HandoverBranch" });
export interface HandoverBranch extends Schema.Schema.Type<typeof HandoverBranch> {}

export const HandoverReleaseResult = MutableStruct({
	agentId: Schema.String,
	/** This machine's id. */
	from: Schema.String,
	to: Schema.String,
	lease: LeaseView,
	/** Threads whose running turn was paused or stopped for the release. */
	paused: Schema.mutable(Schema.Array(Schema.String)),
	branches: Schema.mutable(Schema.Array(HandoverBranch)),
	/** Waiting messages written into `handover.json` for the target. */
	pendingMessages: Schema.Finite,
	/** The state repo sync: commits pushed and pulled. */
	state: MutableStruct({ pushed: Schema.Finite, pulled: Schema.Finite }),
	warnings: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "HandoverReleaseResult" });
export interface HandoverReleaseResult extends Schema.Schema.Type<typeof HandoverReleaseResult> {}
