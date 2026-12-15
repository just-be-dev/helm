/**
 * Agent leases (portable agents design §2, P0-10): one machine at a time runs an agent. The lease
 * lives in the state repo as `leases/<agentId>.json` on the agent's own lease branch
 * (`refs/heads/leases/<agentId>`); taking or moving it is a `git push` that fast-forwards that
 * branch, so a rejected push means another machine moved first (compare-and-swap, no server).
 *
 * The epoch is a fencing token: every acquire (including a forced takeover) bumps it, and a holder
 * whose heartbeat or release finds a different holder or epoch has lost the lease (it is "stale"
 * and stops acting for the agent). Without the lease a machine is a **viewer** of that agent: it
 * runs nothing of it, and helmd forwards `agent.send` there to the holder (`src/daemon/mail/`).
 *
 * Without a state remote (`helm state init --remote …`) there is nothing to share: every agent is
 * held here (`mode: "local"`) and the lease methods change nothing.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** The lease file (`leases/<agentId>.json`), as stored on the lease branch. */
export const Lease = MutableStruct({
	agentId: Schema.String,
	/** Machine id (`machine.json`) of the holder; after a release, of the last holder. */
	holder: Schema.String,
	/** Fencing token: bumped on every acquire, kept by heartbeats and the release. */
	epoch: Schema.Finite,
	/** ISO time the holder took the lease. */
	since: Schema.String,
	/** ISO time of the holder's last heartbeat. A lease whose heartbeat is older than the TTL has expired. */
	heartbeat: Schema.String,
	/** ISO time the holder released it; a released lease is free for any machine to take. */
	released: Schema.optionalKey(Schema.String),
	/**
	 * A released lease handed over (`handover.release`): the machine it went to. Until another machine
	 * takes the lease, the releasing machine (`holder`) does not run the agent; any machine may acquire it.
	 */
	handoverTo: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Lease" });
export interface Lease extends Schema.Schema.Type<typeof Lease> {}

/**
 * This machine's role for one agent. `holder`: it runs here. `viewer`: another machine holds an
 * unreleased lease (expired or not); this machine reads but does not run it. `free`: no lease or a
 * released one; nobody is fenced out (today's single-machine behaviour), `lease.acquire` claims it.
 */
export const LEASE_ROLES = ["holder", "viewer", "free"] as const;
export const LeaseRole = Schema.Literals(LEASE_ROLES).annotate({ identifier: "LeaseRole" });
export type LeaseRole = typeof LeaseRole.Type;

/** `shared`: the state repo has a remote and leases live there. `local`: no remote, every agent is held here. */
export const LEASE_MODES = ["local", "shared"] as const;
export const LeaseMode = Schema.Literals(LEASE_MODES).annotate({ identifier: "LeaseMode" });
export type LeaseMode = typeof LeaseMode.Type;

export const LeaseView = MutableStruct({
	agentId: Schema.String,
	role: LeaseRole,
	/** The lease as last fetched; absent when the agent never had one (or in `local` mode). */
	lease: Schema.optionalKey(Lease),
	/** True when the lease is held (not released) and its heartbeat is older than the TTL: force takeover allowed. */
	expired: Schema.optionalKey(Schema.Boolean),
	/** ISO time a held lease expires without another heartbeat. */
	expiresAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "LeaseView" });
export interface LeaseView extends Schema.Schema.Type<typeof LeaseView> {}

export const LeaseStatusParams = MutableStruct({
	/** One agent; all agents (known here or with a lease) when omitted. An agent connection sees only its own. */
	agentId: Schema.optionalKey(Schema.String),
	/** Fetch the lease branches first (default true); false answers from the last fetch. */
	fetch: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "LeaseStatusParams" });
export interface LeaseStatusParams extends Schema.Schema.Type<typeof LeaseStatusParams> {}

export const LeaseStatusResult = MutableStruct({
	/** This machine's id. */
	machine: Schema.String,
	mode: LeaseMode,
	leases: Schema.mutable(Schema.Array(LeaseView)),
	/** Set when the fetch failed (offline): `leases` are as of the last successful fetch. */
	fetchError: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "LeaseStatusResult" });
export interface LeaseStatusResult extends Schema.Schema.Type<typeof LeaseStatusResult> {}

export const LeaseAcquireParams = MutableStruct({
	agentId: Schema.String,
	/** Take over a lease another machine holds; allowed only once its heartbeat has expired. */
	force: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "LeaseAcquireParams" });
export interface LeaseAcquireParams extends Schema.Schema.Type<typeof LeaseAcquireParams> {}

export const LeaseAcquireResult = MutableStruct({
	lease: LeaseView,
	/** The machine the lease was taken over from (a forced takeover of an expired lease). */
	tookOverFrom: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "LeaseAcquireResult" });
export interface LeaseAcquireResult extends Schema.Schema.Type<typeof LeaseAcquireResult> {}

export const LeaseClaimParams = MutableStruct({
	/** The agents to claim (ids). */
	agentIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Every agent on this machine (archived ones too). */
	all: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "LeaseClaimParams" });
export interface LeaseClaimParams extends Schema.Schema.Type<typeof LeaseClaimParams> {}

export const LEASE_CLAIM_OUTCOMES = ["claimed", "held", "refused"] as const;
export const LeaseClaimOutcome = Schema.Literals(LEASE_CLAIM_OUTCOMES).annotate({ identifier: "LeaseClaimOutcome" });
export type LeaseClaimOutcome = typeof LeaseClaimOutcome.Type;

export const LeaseClaim = MutableStruct({
	agentId: Schema.String,
	/** `claimed`: taken now; `held`: this machine held it already; `refused`: see `error`. */
	outcome: LeaseClaimOutcome,
	/** This machine's view after the claim (absent when refused before any fetch). */
	lease: Schema.optionalKey(LeaseView),
	/** Why it was refused (another machine holds it, a handover is pending, the remote is unreachable). */
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "LeaseClaim" });
export interface LeaseClaim extends Schema.Schema.Type<typeof LeaseClaim> {}

export const LeaseClaimResult = MutableStruct({
	/** This machine's id. */
	machine: Schema.String,
	mode: LeaseMode,
	claims: Schema.mutable(Schema.Array(LeaseClaim)),
}).annotate({ identifier: "LeaseClaimResult" });
export interface LeaseClaimResult extends Schema.Schema.Type<typeof LeaseClaimResult> {}

export const LeaseReleaseParams = MutableStruct({ agentId: Schema.String }).annotate({
	identifier: "LeaseReleaseParams",
});
export interface LeaseReleaseParams extends Schema.Schema.Type<typeof LeaseReleaseParams> {}

export const LeaseReleaseResult = MutableStruct({ lease: LeaseView }).annotate({ identifier: "LeaseReleaseResult" });
export interface LeaseReleaseResult extends Schema.Schema.Type<typeof LeaseReleaseResult> {}

export const LeaseHeartbeatParams = MutableStruct({
	/** One agent; every lease this machine holds when omitted. */
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "LeaseHeartbeatParams" });
export interface LeaseHeartbeatParams extends Schema.Schema.Type<typeof LeaseHeartbeatParams> {}

export const LeaseHeartbeatResult = MutableStruct({
	/** The leases renewed. */
	leases: Schema.mutable(Schema.Array(LeaseView)),
	/** Agents whose lease this machine had lost (another holder or epoch): it is a viewer of them now. */
	lost: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "LeaseHeartbeatResult" });
export interface LeaseHeartbeatResult extends Schema.Schema.Type<typeof LeaseHeartbeatResult> {}
