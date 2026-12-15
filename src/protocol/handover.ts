/**
 * Handover (portable agents design §2, P0-11 release / P0-14 acquire): moving an agent from this
 * machine to another. `handover.release` pauses (or stops) the agent's running turns, `wip:`
 * commits and pushes every thread branch to its project's remote, writes the agent's waiting
 * messages into the state repo (`agents/<id>/handover.json`), syncs the state repo, and releases
 * the lease with `handoverTo` set. The target machine acquires it next: `handover.acquire` checks
 * policy and readiness, pulls, takes the lease, maps the project and recreates worktrees from the
 * pushed branches, rewrites paths (and the sessions' header cwd), restores the waiting messages,
 * and resumes the paused threads.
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

export const HandoverAcquireParams = MutableStruct({
	agentId: Schema.String,
	/** Take the lease over from a holder whose heartbeat expired (no release from it). */
	force: Schema.optionalKey(Schema.Boolean),
	/**
	 * Another machine holds a live lease: the request to hand the agent over goes to it (a
	 * `handover-request` mail), it releases once the agent is idle, and this machine acquires. How long
	 * this call waits for that. Default 60 s; the request stays open after (this machine still acquires
	 * when the release lands).
	 */
	waitMs: Schema.optionalKey(Schema.Finite),
	/** With a request: should the holder not release, take the lease over once it expires (waits until then). */
	takeOver: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "HandoverAcquireParams" });
export interface HandoverAcquireParams extends Schema.Schema.Type<typeof HandoverAcquireParams> {}

/** Where the agent's project is on this machine after an acquire (`resolveProject`). */
export const HandoverProject = MutableStruct({
	/** `ok`: found; `missing`: map or clone it; `no-remote`: works only on the old machine; `none`: no project. */
	status: Schema.Literals(["ok", "missing", "no-remote", "none"]),
	/** The local checkout (`ok`, or `no-remote` when the old path exists here). */
	dir: Schema.optionalKey(Schema.String),
	/** Normalized git remote (`github.com/a/b`). */
	remote: Schema.optionalKey(Schema.String),
	/** `missing`: what to clone, and where Helm suggests. */
	cloneUrl: Schema.optionalKey(Schema.String),
	suggestedDir: Schema.optionalKey(Schema.String),
	/** For the user: what to map, clone or add. */
	message: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "HandoverProject" });
export interface HandoverProject extends Schema.Schema.Type<typeof HandoverProject> {}

/** One thread of the acquired agent and what the acquire did with it. */
export const HandoverAcquireThread = MutableStruct({
	threadId: Schema.String,
	/** `ready`: can run here; `resumed`: was paused for the handover and continues here; `blocked`: its worktree or project is not here, it stays paused. */
	status: Schema.Literals(["ready", "resumed", "blocked"]),
	/** Its working directory on this machine. */
	cwd: Schema.String,
	branch: Schema.optionalKey(Schema.String),
	/** The worktree was recreated from the pushed branch. */
	worktreeCreated: Schema.optionalKey(Schema.Boolean),
	/** Why it is blocked, for the user. */
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "HandoverAcquireThread" });
export interface HandoverAcquireThread extends Schema.Schema.Type<typeof HandoverAcquireThread> {}

export const HandoverAcquireResult = MutableStruct({
	agentId: Schema.String,
	/** The machine the agent came from (the previous lease holder), when known. */
	from: Schema.optionalKey(Schema.String),
	/** This machine's id. */
	to: Schema.String,
	lease: LeaseView,
	/** A takeover of an expired lease (`force`): the machine it was taken from. */
	tookOverFrom: Schema.optionalKey(Schema.String),
	project: HandoverProject,
	threads: Schema.mutable(Schema.Array(HandoverAcquireThread)),
	/** Threads resumed with a `[helm]` note that they moved machines. */
	resumed: Schema.mutable(Schema.Array(Schema.String)),
	/** Waiting messages restored from `handover.json`. */
	pendingMessages: Schema.Finite,
	/** The state repo syncs (before and after): commits pushed and pulled. */
	state: MutableStruct({ pushed: Schema.Finite, pulled: Schema.Finite }),
	warnings: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "HandoverAcquireResult" });
export interface HandoverAcquireResult extends Schema.Schema.Type<typeof HandoverAcquireResult> {}
