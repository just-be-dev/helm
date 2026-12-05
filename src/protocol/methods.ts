/**
 * Every helmd method with its params, result, and the roles allowed to call it.
 *
 * Conventions:
 * - For a `captain` or `crew` connection, an omitted `captainId` / `threadId` means "my own"
 *   (taken from `hello`). `dispatch` and `cli` connections must pass them.
 * - A `captain` connection may only change its own captain and act on its own crew threads; a
 *   `crew` connection only on its own thread. Handlers enforce this scoping; the server enforces
 *   the role table in `METHOD_ROLES`. Exception: captains may READ every captain through
 *   `captain.list`, `captain.get`, and `digest.get` (the `captain_list`/`captain_digest` tools);
 *   crew may read its own captain with `captain.get` and `digest.get`.
 * - `events.subscribe` from a captain or crew connection is limited to its own captain's events
 *   (plus events without a captainId).
 * - Routing log ownership: Dispatch (WP3) writes every routing decision with `routing.log`;
 *   `captain.send` never writes routing.jsonl (its `route` is only echoed for display). An
 *   escalation that later routes appends a second decision with the same `messageId`.
 *   `routing.log` and `routing.recent` are implemented by the helmd skeleton; `routing.correct`
 *   (which also resends) by the supervisor (WP2).
 * - Results are always objects so fields can be added later.
 */

import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import {
	ActivityGetParams,
	ActivityGetResult,
	ActivitySubscribeParams,
	ActivitySubscribeResult,
	ActivityUnsubscribeParams,
	ActivityUnsubscribeResult,
} from "./activity.ts";
import {
	ArtifactCancelDecisionsParams,
	ArtifactCancelDecisionsResult,
	ArtifactCommentsParams,
	ArtifactCommentsResult,
	ArtifactDecideParams,
	ArtifactDecideResult,
	ArtifactDecisionsParams,
	ArtifactDecisionsResult,
	ArtifactDeleteCommentParams,
	ArtifactDeleteCommentResult,
	ArtifactFollowUpParams,
	ArtifactFollowUpResult,
	ArtifactGetParams,
	ArtifactGetResult,
	ArtifactListParams,
	ArtifactListResult,
	ArtifactPublishParams,
	ArtifactPublishResult,
	ArtifactReopenDecisionsParams,
	ArtifactReopenDecisionsResult,
	ArtifactReplyParams,
	ArtifactReplyResult,
	ArtifactResolveProposalParams,
	ArtifactResolveProposalResult,
	ArtifactSaveCommentParams,
	ArtifactSaveCommentResult,
	ArtifactSendCommentsParams,
	ArtifactSendCommentsResult,
	OutputAddParams,
	OutputAddResult,
	OutputListParams,
	OutputListResult,
} from "./artifacts.ts";
import { ImageAttachment, ImageRef } from "./attachments.ts";
import { HelmConfig, PendingRestart } from "./config.ts";
import { AllowedCrewModel, CrewModelChoice } from "./crew-models.ts";
import {
	DispatchAbortParams,
	DispatchAbortResult,
	DispatchNewParams,
	DispatchNewResult,
	DispatchOpenParams,
	DispatchOpenResult,
	DispatchReadParams,
	DispatchReadResult,
	DispatchRespondParams,
	DispatchRespondResult,
	DispatchSendParams,
	DispatchSendResult,
	DispatchStateParams,
	DispatchStateResult,
	DispatchStopParams,
	DispatchStopResult,
	DispatchSubscribeParams,
	DispatchSubscribeResult,
	DispatchUnsubscribeParams,
	DispatchUnsubscribeResult,
} from "./dispatch.ts";
import { HelmEvent, HelmEventType } from "./events.ts";
import {
	HistoryReadParams,
	HistoryReadResult,
	HistoryRebuildParams,
	HistoryRebuildResult,
	HistorySearchParams,
	HistorySearchResult,
	HistoryStatsParams,
	HistoryStatsResult,
} from "./history.ts";
import {
	Captain,
	CaptainDigest,
	CaptainLimits,
	CommandProposal,
	CommandShell,
	CrewKind,
	CrewModelPolicy,
	DeliveryMode,
	DeliveryOutcome,
	Deployment,
	DeploymentInput,
	Digest,
	DigestInput,
	DigestItem,
	DigestItemInput,
	HelmRole,
	LegacyHelmRole,
	ModelRef,
	NeedsYouRecord,
	RoutingCorrectionRecord,
	RoutingDecisionRecord,
	RoutingRecord,
	RoutingSuggestionRecord,
	Schedule,
	ScheduleSpec,
	ThinkingLevel,
	Thread,
	ThreadState,
	ThreadUsage,
	TranscriptItem,
} from "./model.ts";
import { NetworkStatus } from "./network.ts";
import {
	ProfileChoiceBy,
	ProfileCreateParams,
	ProfileCreateResult,
	ProfileDeleteParams,
	ProfileDeleteResult,
	ProfileListParams,
	ProfileListResult,
	ProfileLoginParams,
	ProfileLoginResult,
	ProfileSetCredentialsParams,
	ProfileSetCredentialsResult,
	ProfileSetDefaultParams,
	ProfileSetDefaultResult,
	ProfileUpdateParams,
	ProfileUpdateResult,
} from "./profiles.ts";
import { type DecodableSchema, MutableStruct } from "./schema.ts";
import {
	SettingsGetParams,
	SettingsGetResult,
	SettingsSetCredentialsParams,
	SettingsSetCredentialsResult,
	SettingsSetProjectsRootParams,
} from "./settings.ts";
import {
	TaskGetParams,
	TaskGetResult,
	TaskListParams,
	TaskListResult,
	TaskPlanParams,
	TaskPlanResult,
	TaskUpdateParams,
	TaskUpdateResult,
} from "./tasks.ts";
import { ModelsListParams, ModelsListResult } from "./models.ts";
import { UsageLimitsParams, UsageLimitsResult, UsageSummaryParams, UsageSummaryResult } from "./usage.ts";
import { WorkRecentParams, WorkRecentResult, WorkSummarizeParams, WorkSummarizeResult } from "./work.ts";

export { PendingRestart };

/** Bump when a change would break an older client. `hello` rejects a mismatch. */
export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------- hello / status / config

export const HelloParams = MutableStruct({
	/** Also accepted: a legacy name from `LEGACY_ROLE_ALIASES` (`bridge`), as the role it stands for. */
	role: Schema.Union([HelmRole, LegacyHelmRole]),
	protocolVersion: Schema.Finite,
	/** Required for `captain` and `crew`: the thread the child runs. */
	threadId: Schema.optionalKey(Schema.String),
	/** Required for `captain` and `crew`: `HELM_TOKEN` from the child's environment. */
	token: Schema.optionalKey(Schema.String),
	/** Free-form client description for logs, e.g. { name: "helm-extension", version, pid }. */
	client: Schema.optionalKey(
		MutableStruct({
			name: Schema.String,
			version: Schema.optionalKey(Schema.String),
			pid: Schema.optionalKey(Schema.Finite),
		}),
	),
}).annotate({ identifier: "HelloParams" });
export interface HelloParams extends Schema.Schema.Type<typeof HelloParams> {}

export const DaemonInfo = MutableStruct({
	pid: Schema.Finite,
	version: Schema.String,
	startedAt: Schema.String,
	home: Schema.String,
	socket: Schema.String,
	/** A restart waiting for helmd to be idle (`daemon.restart { whenIdle }`, live reload). */
	pendingRestart: Schema.optionalKey(PendingRestart),
	/** Live reload: the checkout and commit helmd follows, when it is on (docs/guide.md "Live reload"). */
	liveReload: Schema.optionalKey(
		MutableStruct({
			checkout: Schema.String,
			branch: Schema.String,
			commit: Schema.optionalKey(Schema.String),
		}),
	),
	/** The network as helmd's connectivity monitor sees it (docs/DESIGN.md "Offline"). Absent from older helmd. */
	network: Schema.optionalKey(NetworkStatus),
}).annotate({ identifier: "DaemonInfo" });
export interface DaemonInfo extends Schema.Schema.Type<typeof DaemonInfo> {}

export const HelloResult = MutableStruct({
	protocolVersion: Schema.Finite,
	daemon: DaemonInfo,
	connectionId: Schema.String,
	role: HelmRole,
	/** For `captain` and `crew` connections: who this child is. */
	self: Schema.optionalKey(
		MutableStruct({
			thread: Thread,
			captain: Captain,
			drivePath: Schema.String,
		}),
	),
}).annotate({ identifier: "HelloResult" });
export interface HelloResult extends Schema.Schema.Type<typeof HelloResult> {}

export const DaemonRestartParams = MutableStruct({
	/** Wait until no thread turn runs (and nothing has for `dev.quietSeconds`). Default false: restart now, interrupting running turns. */
	whenIdle: Schema.optionalKey(Schema.Boolean),
	/**
	 * Drain: start no new turns (messages wait on disk and are delivered after the restart), let
	 * running turns finish for `graceMinutes`, then pause the rest at a tool boundary; they resume
	 * on the new helmd. Wins over `whenIdle`.
	 */
	drain: Schema.optionalKey(Schema.Boolean),
	/** ISO 8601: begin the restart then instead of now (with `drain`, or `whenIdle`; neither means `drain`). Survives a helmd crash. */
	at: Schema.optionalKey(Schema.String),
	/** Drain grace period; default `daemon.restartGraceMinutes`. */
	graceMinutes: Schema.optionalKey(Schema.Finite),
	/** Cancel a pending restart instead. */
	cancel: Schema.optionalKey(Schema.Boolean),
	reason: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DaemonRestartParams" });
export interface DaemonRestartParams extends Schema.Schema.Type<typeof DaemonRestartParams> {}
export const DaemonRestartResult = MutableStruct({
	/** helmd restarts now (it answers first). */
	restarting: Schema.Boolean,
	/** A restart waits (scheduled, for idle, or draining: `pendingRestart` in `status.daemon`). */
	pending: Schema.optionalKey(PendingRestart),
	/** `cancel`: whether a pending restart was cancelled. */
	cancelled: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DaemonRestartResult" });
export interface DaemonRestartResult extends Schema.Schema.Type<typeof DaemonRestartResult> {}

export const StatusParams = MutableStruct({
	/** Include archived captains in `captains`. Default false. */
	includeArchived: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "StatusParams" });
export interface StatusParams extends Schema.Schema.Type<typeof StatusParams> {}

export const StatusResult = MutableStruct({
	daemon: MutableStruct({
		...DaemonInfo.fields,
		uptimeSeconds: Schema.Finite,
	}),
	/** Seq of the newest event in the log (0 when empty). */
	headSeq: Schema.Finite,
	/** Seq of the oldest event still in the log (see `EventsSubscribeResult.oldestSeq`). */
	oldestSeq: Schema.optionalKey(Schema.Finite),
	counts: MutableStruct({
		captains: Schema.Finite,
		threads: Schema.Finite,
		running: Schema.Finite,
		needsInput: Schema.Finite,
		/** Turns waiting for a slot under `limits.maxRunningThreads`. */
		waiting: Schema.Finite,
		/** Live Pi child processes. */
		processes: Schema.Finite,
	}),
	/** Usage summed over all threads (archived included), for cost guardrails and `helm status`. */
	usage: ThreadUsage,
	/** Per captain roll-up, needs-you first (same order as the global DIGEST.md). */
	captains: Schema.mutable(Schema.Array(CaptainDigest)),
}).annotate({ identifier: "StatusResult" });
export interface StatusResult extends Schema.Schema.Type<typeof StatusResult> {}

/**
 * `network.report`: a client's model call failed with what looks like a network error
 * (`isNetworkError`). helmd checks the network now (instead of on its own backoff) and returns
 * what it found; while offline it keeps checking and publishes `network.changed` when it is back.
 */
export const NetworkReportParams = MutableStruct({
	/** The error text, one line. */
	error: Schema.String,
}).annotate({ identifier: "NetworkReportParams" });
export interface NetworkReportParams extends Schema.Schema.Type<typeof NetworkReportParams> {}
export const NetworkReportResult = MutableStruct({
	network: NetworkStatus,
}).annotate({ identifier: "NetworkReportResult" });
export interface NetworkReportResult extends Schema.Schema.Type<typeof NetworkReportResult> {}

/**
 * `network.retry`: the user asked Helm to try the network again now (the app's retry button,
 * `helm network retry`). helmd checks at once instead of waiting for its backoff; when the network
 * answers it resumes the threads waiting for it (`waitingForNetwork`) without their resume backoff.
 * When it does not, nothing changes and `network` says so.
 */
export const NetworkRetryParams = MutableStruct({
	/** Resume only this thread (it must be waiting for the network); omitted: every waiting thread. */
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NetworkRetryParams" });
export interface NetworkRetryParams extends Schema.Schema.Type<typeof NetworkRetryParams> {}
export const NetworkRetryResult = MutableStruct({
	/** What the check found. */
	network: NetworkStatus,
	/** Threads whose resume started now (empty when still offline). */
	resumed: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "NetworkRetryResult" });
export interface NetworkRetryResult extends Schema.Schema.Type<typeof NetworkRetryResult> {}

export const ConfigGetParams = MutableStruct({}).annotate({ identifier: "ConfigGetParams" });
export type ConfigGetParams = typeof ConfigGetParams.Type;
export const ConfigGetResult = MutableStruct({
	config: HelmConfig,
	/** Absolute path of config.json (may not exist). */
	path: Schema.String,
	warnings: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ConfigGetResult" });
export interface ConfigGetResult extends Schema.Schema.Type<typeof ConfigGetResult> {}

export const ShutdownParams = MutableStruct({
	/**
	 * Do not wait for orderly child stops beyond a short deadline: each Pi child gets about 1 s
	 * after stdin closes (instead of 5 s) before it is signalled. Default false. Either way
	 * running turns are cut short and marked `interrupted` on the next start.
	 */
	force: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ShutdownParams" });
export interface ShutdownParams extends Schema.Schema.Type<typeof ShutdownParams> {}
export const ShutdownResult = MutableStruct({
	ok: Schema.Literal(true),
}).annotate({ identifier: "ShutdownResult" });
export interface ShutdownResult extends Schema.Schema.Type<typeof ShutdownResult> {}

// ---------------------------------------------------------------- captains

export const CaptainCreateParams = MutableStruct({
	name: Schema.String,
	purpose: Schema.String,
	/** Slug; derived from `name` when omitted. */
	id: Schema.optionalKey(Schema.String),
	alias: Schema.optionalKey(Schema.String),
	projectDir: Schema.optionalKey(Schema.String),
	model: Schema.optionalKey(ModelRef),
	thinking: Schema.optionalKey(ThinkingLevel),
	crewModels: Schema.optionalKey(MutableStruct(Struct.map(CrewModelPolicy.fields, Schema.optionalKey))),
	limits: Schema.optionalKey(CaptainLimits),
	/**
	 * Profile id (`profile.list`). Default: the default profile. `profileChoice` says how the
	 * caller chose it (Dispatch's classifier); helmd records it on the captain.
	 */
	profile: Schema.optionalKey(Schema.String),
	profileChoice: Schema.optionalKey(
		MutableStruct({
			by: ProfileChoiceBy,
			reason: Schema.String,
		}),
	),
	/**
	 * First user message to the captain. It is delivered as the user's message (source "user",
	 * so the captain's answer is a `captain.reply` with `inReplyToUser`), after a `[helm]` setup
	 * note built from `purpose`. Default: only the setup note, as a system message.
	 */
	firstMessage: Schema.optionalKey(Schema.String),
	/** Correlation id of `firstMessage`; generated when omitted. Ignored without `firstMessage`. */
	messageId: Schema.optionalKey(Schema.String),
	/** Images that go with `firstMessage` (as in `captain.send`). Refused without `firstMessage`. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
}).annotate({ identifier: "CaptainCreateParams" });
export interface CaptainCreateParams extends Schema.Schema.Type<typeof CaptainCreateParams> {}
export const CaptainCreateResult = MutableStruct({
	captain: Captain,
	/** Set when helmd created the missing project directory (`captain.projectDir` is the absolute path). */
	projectDirCreated: Schema.optionalKey(Schema.Boolean),
	thread: Thread,
	/** Set when `firstMessage` was given: its id (echoed in `captain.message` and `captain.reply`). */
	messageId: Schema.optionalKey(Schema.String),
	/** What happened to the first message (absent when it could not be delivered; helmd logs why). */
	delivery: Schema.optionalKey(DeliveryOutcome),
	/** The stored images of the first message, when it had any. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
}).annotate({ identifier: "CaptainCreateResult" });
export interface CaptainCreateResult extends Schema.Schema.Type<typeof CaptainCreateResult> {}

export const CaptainListParams = MutableStruct({
	includeArchived: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CaptainListParams" });
export interface CaptainListParams extends Schema.Schema.Type<typeof CaptainListParams> {}

/** A captain with what Dispatch and router need about it. */
export const CaptainInfo = MutableStruct({
	captain: Captain,
	/** The captain's own thread. */
	thread: Thread,
	digest: Digest,
	crew: MutableStruct({
		total: Schema.Finite,
		running: Schema.Finite,
		needsInput: Schema.Finite,
	}),
}).annotate({ identifier: "CaptainInfo" });
export interface CaptainInfo extends Schema.Schema.Type<typeof CaptainInfo> {}
export const CaptainListResult = MutableStruct({
	captains: Schema.mutable(Schema.Array(CaptainInfo)),
}).annotate({ identifier: "CaptainListResult" });
export interface CaptainListResult extends Schema.Schema.Type<typeof CaptainListResult> {}

export const CaptainGetParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CaptainGetParams" });
export interface CaptainGetParams extends Schema.Schema.Type<typeof CaptainGetParams> {}
export const CaptainGetResult = MutableStruct({
	...CaptainInfo.fields,
	/** Crew threads, archived excluded. */
	crewThreads: Schema.mutable(Schema.Array(Thread)),
	drivePath: Schema.String,
	/** The models its crew may run on: its allowlist with the kind models (absent from older helmd). */
	crewChoices: Schema.optionalKey(Schema.mutable(Schema.Array(AllowedCrewModel))),
}).annotate({ identifier: "CaptainGetResult" });
export interface CaptainGetResult extends Schema.Schema.Type<typeof CaptainGetResult> {}

export const CaptainUpdateParams = MutableStruct({
	captainId: Schema.String,
	/** `null` clears an optional field. */
	patch: MutableStruct({
		name: Schema.optionalKey(Schema.String),
		alias: Schema.optionalKey(Schema.NullOr(Schema.String)),
		purpose: Schema.optionalKey(Schema.String),
		projectDir: Schema.optionalKey(Schema.NullOr(Schema.String)),
		model: Schema.optionalKey(ModelRef),
		thinking: Schema.optionalKey(ThinkingLevel),
		crewModels: Schema.optionalKey(MutableStruct(Struct.map(CrewModelPolicy.fields, Schema.optionalKey))),
		/** Replace the captain's crew model allowlist; `null` returns to config's `models.crewAllowed`. */
		crewAllowed: Schema.optionalKey(Schema.NullOr(Schema.mutable(Schema.Array(CrewModelChoice)))),
		/** Add (or replace, by model) entries of the allowlist (the captain's own, else a copy of the global one). */
		crewAllowedAdd: Schema.optionalKey(Schema.mutable(Schema.Array(CrewModelChoice))),
		/** Remove these models from the allowlist (the kind models stay allowed). */
		crewAllowedRemove: Schema.optionalKey(Schema.mutable(Schema.Array(ModelRef))),
		limits: Schema.optionalKey(Schema.NullOr(CaptainLimits)),
		/** Profile id. Its threads restart on it before their next run. */
		profile: Schema.optionalKey(Schema.String),
	}),
}).annotate({ identifier: "CaptainUpdateParams" });
export interface CaptainUpdateParams extends Schema.Schema.Type<typeof CaptainUpdateParams> {}
export const CaptainUpdateResult = MutableStruct({
	captain: Captain,
	/** Set when helmd created the missing project directory. */
	projectDirCreated: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CaptainUpdateResult" });
export interface CaptainUpdateResult extends Schema.Schema.Type<typeof CaptainUpdateResult> {}

/**
 * Rename a captain (user only): a new display name, and optionally a new alias. The id stays, so
 * its Drive, threads, worktrees, branches and logs are untouched; the old name and alias stay
 * as hidden handles (`Captain.formerAliases`). Publishes `captain.changed` (`updated`, with
 * `renamedFrom`).
 */
export const CaptainRenameParams = MutableStruct({
	captainId: Schema.String,
	/** The new display name (unique among captains, case-insensitive). */
	name: Schema.String,
	/** The new alias; `null` or `""` removes it; omitted keeps the current one. */
	alias: Schema.optionalKey(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "CaptainRenameParams" });
export interface CaptainRenameParams extends Schema.Schema.Type<typeof CaptainRenameParams> {}
export const CaptainRenameResult = MutableStruct({
	captain: Captain,
	/** False when the name and alias were already these (nothing changed, no event). */
	changed: Schema.Boolean,
}).annotate({ identifier: "CaptainRenameResult" });
export interface CaptainRenameResult extends Schema.Schema.Type<typeof CaptainRenameResult> {}

export const CaptainArchiveParams = MutableStruct({
	captainId: Schema.String,
}).annotate({ identifier: "CaptainArchiveParams" });
export interface CaptainArchiveParams extends Schema.Schema.Type<typeof CaptainArchiveParams> {}
export const CaptainArchiveResult = MutableStruct({
	captain: Captain,
}).annotate({ identifier: "CaptainArchiveResult" });
export interface CaptainArchiveResult extends Schema.Schema.Type<typeof CaptainArchiveResult> {}

export const CaptainUnarchiveParams = MutableStruct({
	captainId: Schema.String,
}).annotate({ identifier: "CaptainUnarchiveParams" });
export interface CaptainUnarchiveParams extends Schema.Schema.Type<typeof CaptainUnarchiveParams> {}
export const CaptainUnarchiveResult = MutableStruct({
	captain: Captain,
}).annotate({ identifier: "CaptainUnarchiveResult" });
export interface CaptainUnarchiveResult extends Schema.Schema.Type<typeof CaptainUnarchiveResult> {}

export const CaptainDeleteParams = MutableStruct({
	captainId: Schema.String,
	/** Also remove the crew worktrees. Default false. */
	removeWorktrees: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CaptainDeleteParams" });
export interface CaptainDeleteParams extends Schema.Schema.Type<typeof CaptainDeleteParams> {}
export const CaptainDeleteResult = MutableStruct({
	deleted: Schema.Literal(true),
	/**
	 * With `removeWorktrees`: worktrees that were kept because git refused to remove them
	 * (uncommitted or untracked work; removal never uses --force). Omitted when none.
	 */
	keptWorktrees: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "CaptainDeleteResult" });
export interface CaptainDeleteResult extends Schema.Schema.Type<typeof CaptainDeleteResult> {}

/** Routing metadata Dispatch attaches to a routed user message. */
export const RouteInfo = MutableStruct({
	step: RoutingDecisionRecord.fields.step,
	/** Classifier label, e.g. "clef". */
	classifier: Schema.optionalKey(Schema.String),
	probability: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "RouteInfo" });
export interface RouteInfo extends Schema.Schema.Type<typeof RouteInfo> {}

export const CaptainSendParams = MutableStruct({
	captainId: Schema.String,
	text: Schema.String,
	/** Default `queue`. */
	mode: Schema.optionalKey(DeliveryMode),
	/**
	 * True when the text is the user's message (the reply then appears in Dispatch as an answer,
	 * `captain.reply.inReplyToUser`). Default true for `dispatch` and `cli`.
	 */
	fromUser: Schema.optionalKey(Schema.Boolean),
	/**
	 * Correlation id; generated when omitted. Echoed in `captain.message` and `captain.reply`.
	 * helmd delivers a given id at most once per captain (see `CaptainSendResult.duplicate`).
	 */
	messageId: Schema.optionalKey(Schema.String),
	route: Schema.optionalKey(RouteInfo),
	/**
	 * Images that go with the text (DESIGN.md "Images"): inline (`{ mimeType, data }`, base64) or
	 * stored before (`{ id, mimeType }`). helmd checks them against `attachments` in config.json,
	 * stores them once under `<HELM_HOME>/attachments/`, and delivers them to the captain's Pi as
	 * image content of the user message. With images, `text` may be empty.
	 */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
}).annotate({ identifier: "CaptainSendParams" });
export interface CaptainSendParams extends Schema.Schema.Type<typeof CaptainSendParams> {}
export const CaptainSendResult = MutableStruct({
	captainId: Schema.String,
	threadId: Schema.String,
	messageId: Schema.String,
	delivery: DeliveryOutcome,
	/**
	 * True when helmd had already accepted this `messageId` for this captain (a retry, or the same
	 * request twice at once): nothing was delivered again, and `delivery` is the original outcome
	 * (`waiting` when the original send failed in Pi but the message was kept). Remembered across
	 * helmd restarts for the most recent 2000 ids.
	 */
	duplicate: Schema.optionalKey(Schema.Boolean),
	/** The stored images of the message, when it had any (also in `captain.message`). */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
}).annotate({ identifier: "CaptainSendResult" });
export interface CaptainSendResult extends Schema.Schema.Type<typeof CaptainSendResult> {}

// ---------------------------------------------------------------- threads

export const ThreadStartParams = MutableStruct({
	/** Implied for a captain connection. */
	captainId: Schema.optionalKey(Schema.String),
	/** Required unless `taskId` is given (then the task's title). */
	name: Schema.optionalKey(Schema.String),
	/** The brief. Required unless `taskId` is given (then the task's brief). */
	task: Schema.optionalKey(Schema.String),
	/** Picks the model from the captain's crew policy. Default `coding` (or the task's kind). Ignored when `model` is set. */
	kind: Schema.optionalKey(CrewKind),
	model: Schema.optionalKey(ModelRef),
	thinking: Schema.optionalKey(ThinkingLevel),
	/**
	 * Work in a new git worktree on its own branch. Default true when the working directory (`cwd`,
	 * else the captain's projectDir) is inside a git repository, any repository. `false` uses the
	 * directory itself (the user's checkout).
	 */
	worktree: Schema.optionalKey(Schema.Boolean),
	/** A branch or commit of that repository (not starting with "-"). Default: its current branch. */
	baseBranch: Schema.optionalKey(Schema.String),
	/**
	 * Working directory. Inside a git repository (with a worktree): the same place in the
	 * thread's worktree of that repository. Otherwise used as given. Default: the captain's
	 * projectDir (or its place in the worktree; a scratch directory when the captain has no project).
	 */
	cwd: Schema.optionalKey(Schema.String),
	/**
	 * Start this task (docs/design/tasks.md): the thread gets the task's id, and `name`/`task`
	 * default to its title and brief (a "Depends on" section about its blockers is appended). A
	 * blocked task is refused unless `force`; a task that already has a thread is refused.
	 * Without it, a task is created for the new thread on the fly.
	 */
	taskId: Schema.optionalKey(Schema.String),
	/** Start the task even though some of its blockers are not done. */
	force: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadStartParams" });
export interface ThreadStartParams extends Schema.Schema.Type<typeof ThreadStartParams> {}
export const ThreadStartResult = MutableStruct({
	thread: Thread,
	delivery: DeliveryOutcome,
}).annotate({ identifier: "ThreadStartResult" });
export interface ThreadStartResult extends Schema.Schema.Type<typeof ThreadStartResult> {}

export const ThreadListParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	role: Schema.optionalKey(Schema.Literals(["captain", "crew"])),
	states: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadState))),
	/** Default false. */
	includeArchived: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadListParams" });
export interface ThreadListParams extends Schema.Schema.Type<typeof ThreadListParams> {}
export const ThreadListResult = MutableStruct({
	threads: Schema.mutable(Schema.Array(Thread)),
}).annotate({ identifier: "ThreadListResult" });
export interface ThreadListResult extends Schema.Schema.Type<typeof ThreadListResult> {}

export const ThreadGetParams = MutableStruct({
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ThreadGetParams" });
export interface ThreadGetParams extends Schema.Schema.Type<typeof ThreadGetParams> {}
export const ThreadGetResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadGetResult" });
export interface ThreadGetResult extends Schema.Schema.Type<typeof ThreadGetResult> {}

export const ThreadReadParams = MutableStruct({
	threadId: Schema.String,
	/** Include transcript items. Default false (state and last reply only). */
	transcript: Schema.optionalKey(Schema.Boolean),
	/** Pi session entry id: only items after it. */
	sinceEntryId: Schema.optionalKey(Schema.String),
	/** Pi session entry id: only items before it (paging back through older history). */
	beforeEntryId: Schema.optionalKey(Schema.String),
	/** Keep the last N items. Default 50. */
	limit: Schema.optionalKey(Schema.Finite),
	/** Also return the last reply in full, read from the session file (`Thread.lastReply` is cut). */
	fullReply: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadReadParams" });
export interface ThreadReadParams extends Schema.Schema.Type<typeof ThreadReadParams> {}
export const ThreadReadResult = MutableStruct({
	thread: Thread,
	/** With `fullReply`: the text of the thread's last assistant message that has text, uncut. */
	lastReplyFull: Schema.optionalKey(Schema.String),
	/** `truncated`: `limit` dropped older items after `sinceEntryId`. */
	transcript: Schema.optionalKey(
		MutableStruct({
			items: Schema.mutable(Schema.Array(TranscriptItem)),
			lastEntryId: Schema.optionalKey(Schema.String),
			truncated: Schema.optionalKey(Schema.Boolean),
		}),
	),
}).annotate({ identifier: "ThreadReadResult" });
export interface ThreadReadResult extends Schema.Schema.Type<typeof ThreadReadResult> {}

export const ThreadSendParams = MutableStruct({
	threadId: Schema.String,
	text: Schema.String,
	/**
	 * Crew only: run on this model (and/or `thinking`) from the next run on, e.g. to retry a task a
	 * cheaper model got stuck on. Checked against the captain's crew model allowlist.
	 */
	model: Schema.optionalKey(Schema.Union([ModelRef, Schema.String])),
	thinking: Schema.optionalKey(ThinkingLevel),
	/** Default `queue`. */
	mode: Schema.optionalKey(DeliveryMode),
}).annotate({ identifier: "ThreadSendParams" });
export interface ThreadSendParams extends Schema.Schema.Type<typeof ThreadSendParams> {}
export const ThreadSendResult = MutableStruct({
	threadId: Schema.String,
	delivery: DeliveryOutcome,
}).annotate({ identifier: "ThreadSendResult" });
export interface ThreadSendResult extends Schema.Schema.Type<typeof ThreadSendResult> {}

export const ThreadStopParams = MutableStruct({
	threadId: Schema.String,
}).annotate({ identifier: "ThreadStopParams" });
export interface ThreadStopParams extends Schema.Schema.Type<typeof ThreadStopParams> {}
export const ThreadStopResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadStopResult" });
export interface ThreadStopResult extends Schema.Schema.Type<typeof ThreadStopResult> {}

export const ThreadArchiveParams = MutableStruct({
	threadId: Schema.String,
	/** Default false: the worktree is kept. */
	removeWorktree: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadArchiveParams" });
export interface ThreadArchiveParams extends Schema.Schema.Type<typeof ThreadArchiveParams> {}
export const ThreadArchiveResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadArchiveResult" });
export interface ThreadArchiveResult extends Schema.Schema.Type<typeof ThreadArchiveResult> {}

/**
 * Crew worktrees (WP9). `worktree.list` describes the git worktree of every crew thread that has
 * one, also of archived threads; `worktree.remove` removes a finished one. Finished: the thread
 * is archived, or it is not running and its branch is merged and its worktree has no changes (it
 * is then archived as part of the removal). The worktree is removed without `--force`, so git
 * refuses one with modified or untracked files; the branch is deleted only when it is merged
 * into the thread's base branch.
 */
export const WorktreeListParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	/** Also list worktrees whose directory no longer exists. Default false. */
	includeRemoved: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "WorktreeListParams" });
export interface WorktreeListParams extends Schema.Schema.Type<typeof WorktreeListParams> {}
export const CrewWorktree = MutableStruct({
	threadId: Schema.String,
	captainId: Schema.String,
	threadName: Schema.String,
	threadState: ThreadState,
	path: Schema.String,
	branch: Schema.String,
	baseBranch: Schema.String,
	repo: Schema.String,
	/** The worktree directory exists. */
	exists: Schema.Boolean,
	/** The branch still exists. */
	branchExists: Schema.Boolean,
	/** Modified, staged or untracked files (ignored files do not count). Absent when unknown. */
	dirty: Schema.optionalKey(Schema.Boolean),
	/** Every commit of the branch is in the base branch. Absent when unknown. */
	merged: Schema.optionalKey(Schema.Boolean),
	/** `worktree.remove` would remove it. */
	removable: Schema.Boolean,
	/** Why not, or what removal will also do. */
	note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CrewWorktree" });
export interface CrewWorktree extends Schema.Schema.Type<typeof CrewWorktree> {}
export const WorktreeListResult = MutableStruct({
	worktrees: Schema.mutable(Schema.Array(CrewWorktree)),
}).annotate({ identifier: "WorktreeListResult" });
export interface WorktreeListResult extends Schema.Schema.Type<typeof WorktreeListResult> {}
export const WorktreeRemoveParams = MutableStruct({
	threadId: Schema.String,
	/** Delete the branch too when it is merged into its base branch. Default true. */
	deleteMergedBranch: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "WorktreeRemoveParams" });
export interface WorktreeRemoveParams extends Schema.Schema.Type<typeof WorktreeRemoveParams> {}
export const WorktreeRemoveResult = MutableStruct({
	worktree: CrewWorktree,
	removed: Schema.Boolean,
	branchDeleted: Schema.Boolean,
	/** The thread was archived by this call (it was finished but not archived). */
	archived: Schema.Boolean,
}).annotate({ identifier: "WorktreeRemoveResult" });
export interface WorktreeRemoveResult extends Schema.Schema.Type<typeof WorktreeRemoveResult> {}

/**
 * Hand a thread's session file to another program, e.g. `helm open <thread>`: helmd stops the
 * thread's Pi process (aborting a run unless `waitForTurn`), sets state `stopped` and
 * `Thread.heldBy`, and starts no child for it until `thread.reclaim`. Messages delivered
 * meanwhile (crew reports, `crew_send`) wait with outcome `waiting`.
 */
export const ThreadReleaseParams = MutableStruct({
	threadId: Schema.String,
	/** Shown in `Thread.heldBy`, e.g. "helm open (pid 4242)". */
	heldBy: Schema.String,
	/** Wait for the current run to settle instead of aborting it. Default false. */
	waitForTurn: Schema.optionalKey(Schema.Boolean),
	/**
	 * Return the thread's token (WP7), so the process that opens the session can load the Helm
	 * extension in the thread's role (captain or crew tools). Only the CLI may ask.
	 */
	withToken: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadReleaseParams" });
export interface ThreadReleaseParams extends Schema.Schema.Type<typeof ThreadReleaseParams> {}
export const ThreadReleaseResult = MutableStruct({
	thread: Thread,
	/** Absolute path of the session file, now free to open. */
	sessionFile: Schema.String,
	/** With `withToken`: the thread's `HELM_TOKEN`, valid while the thread exists. */
	token: Schema.optionalKey(Schema.String),
	/**
	 * Environment the interactive Pi needs for the captain's profile (`PI_CODING_AGENT_DIR`; cli
	 * only, absent for `main`), so it runs on the same credentials as helmd's process did.
	 */
	env: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
}).annotate({ identifier: "ThreadReleaseResult" });
export interface ThreadReleaseResult extends Schema.Schema.Type<typeof ThreadReleaseResult> {}

/** Give a released thread back to helmd (the CLI calls this when the interactive Pi exits). */
export const ThreadReclaimParams = MutableStruct({
	threadId: Schema.String,
}).annotate({ identifier: "ThreadReclaimParams" });
export interface ThreadReclaimParams extends Schema.Schema.Type<typeof ThreadReclaimParams> {}
export const ThreadReclaimResult = MutableStruct({
	thread: Thread,
	/** Messages that waited while it was held and are now being delivered. */
	delivered: Schema.Finite,
}).annotate({ identifier: "ThreadReclaimResult" });
export interface ThreadReclaimResult extends Schema.Schema.Type<typeof ThreadReclaimResult> {}

// ---------------------------------------------------------------- crew-only

export const CrewReportParams = MutableStruct({
	/** Implied for a crew connection. */
	threadId: Schema.optionalKey(Schema.String),
	title: Schema.String,
	/** Markdown body. */
	body: Schema.String,
}).annotate({ identifier: "CrewReportParams" });
export interface CrewReportParams extends Schema.Schema.Type<typeof CrewReportParams> {}
export const CrewReportResult = MutableStruct({
	/** Absolute path of the file written under the Drive's reports/. */
	path: Schema.String,
}).annotate({ identifier: "CrewReportResult" });
export interface CrewReportResult extends Schema.Schema.Type<typeof CrewReportResult> {}

export const CrewAskParams = MutableStruct({
	threadId: Schema.optionalKey(Schema.String),
	question: Schema.String,
}).annotate({ identifier: "CrewAskParams" });
export interface CrewAskParams extends Schema.Schema.Type<typeof CrewAskParams> {}
export const CrewAskResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "CrewAskResult" });
export interface CrewAskResult extends Schema.Schema.Type<typeof CrewAskResult> {}

// ---------------------------------------------------------------- digests

export const DigestSetParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	digest: DigestInput,
}).annotate({ identifier: "DigestSetParams" });
export interface DigestSetParams extends Schema.Schema.Type<typeof DigestSetParams> {}
export const DigestSetResult = MutableStruct({
	digest: Digest,
}).annotate({ identifier: "DigestSetResult" });
export interface DigestSetResult extends Schema.Schema.Type<typeof DigestSetResult> {}

export const DigestGetParams = MutableStruct({
	/** Omit for the global roll-up of all active captains. */
	captainId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestGetParams" });
export interface DigestGetParams extends Schema.Schema.Type<typeof DigestGetParams> {}
export const DigestGetResult = MutableStruct({
	captains: Schema.mutable(Schema.Array(CaptainDigest)),
	/** Rendered Markdown: the captain's DIGEST.md, or the global DIGEST.md. */
	markdown: Schema.String,
}).annotate({ identifier: "DigestGetResult" });
export interface DigestGetResult extends Schema.Schema.Type<typeof DigestGetResult> {}

/**
 * Deliver the answer to an open question (DESIGN.md "Open questions"; the captain's `answer_user`
 * tool): publishes `captain.reply` with `question.status` "answered", which Dispatch shows under the
 * user's question, and closes it. `messageId` picks the question; omitted, the only open one.
 */
export const CaptainAnswerParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	messageId: Schema.optionalKey(Schema.String),
	text: Schema.String,
}).annotate({ identifier: "CaptainAnswerParams" });
export interface CaptainAnswerParams extends Schema.Schema.Type<typeof CaptainAnswerParams> {}
export const CaptainAnswerResult = MutableStruct({
	/** The question it answered. */
	messageId: Schema.String,
	/** The user's question, truncated. */
	question: Schema.String,
}).annotate({ identifier: "CaptainAnswerResult" });
export interface CaptainAnswerResult extends Schema.Schema.Type<typeof CaptainAnswerResult> {}

/**
 * Add one item on top of a captain's `done` list without resending the list (the captain's
 * `digest_done` tool: outcomes without a task). An item with the same id or
 * text moves to the top instead of showing twice; the list keeps the newest `DIGEST_DONE_MAX`.
 * `headline`, when given, replaces the headline in the same write. Publishes `digest.changed`.
 */
export const DigestDoneParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	add: DigestItemInput,
	headline: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestDoneParams" });
export interface DigestDoneParams extends Schema.Schema.Type<typeof DigestDoneParams> {}
export const DigestDoneResult = MutableStruct({
	digest: Digest,
	/** Id of the added item. */
	itemId: Schema.String,
}).annotate({ identifier: "DigestDoneResult" });
export interface DigestDoneResult extends Schema.Schema.Type<typeof DigestDoneResult> {}

export const DigestNeedsYouParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	/** Add an item. */
	add: Schema.optionalKey(DigestItemInput),
	/**
	 * Resolve (remove) an item by id. It leaves the list (it never goes to `done`); `drop` records
	 * it as dropped (moot) instead of resolved.
	 */
	resolve: Schema.optionalKey(Schema.String),
	drop: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DigestNeedsYouParams" });
export interface DigestNeedsYouParams extends Schema.Schema.Type<typeof DigestNeedsYouParams> {}
/**
 * Set or remove one of a captain's deployments (`Digest.deployments`): the captain's
 * `deployment` tool, `helm captain links`, the app's captain view. `set` replaces the entry with
 * the same label (or, without a label, the same URL); `remove` takes a label or a URL. Publishes
 * `digest.changed`.
 */
export const DigestDeploymentParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	set: Schema.optionalKey(DeploymentInput),
	remove: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestDeploymentParams" });
export interface DigestDeploymentParams extends Schema.Schema.Type<typeof DigestDeploymentParams> {}
export const DigestDeploymentResult = MutableStruct({
	digest: Digest,
	/** The stored entry (`set`). */
	deployment: Schema.optionalKey(Deployment),
	/** Whether `remove` found an entry. */
	removed: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DigestDeploymentResult" });
export interface DigestDeploymentResult extends Schema.Schema.Type<typeof DigestDeploymentResult> {}

export const DigestNeedsYouResult = MutableStruct({
	digest: Digest,
	/** Id of the added item. */
	itemId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestNeedsYouResult" });
export interface DigestNeedsYouResult extends Schema.Schema.Type<typeof DigestNeedsYouResult> {}

/**
 * The user answers one of a captain's needs-you items (Dispatch's `/needs`, the app's answer
 * panel, `helm answer`). helmd delivers a `[helm]` message to the captain quoting the answer and
 * the item id (as the user's message, so the reply reaches Dispatch), then records the answer
 * on the item (`DigestItem.answer`) and publishes `digest.changed`. The item stays open until the
 * captain resolves it. Answering again replaces the answer and delivers again.
 */
export const NeedsYouAnswerParams = MutableStruct({
	/** The captain the item belongs to. Optional: helmd finds the item among active captains. */
	captainId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	/** Label of one of the item's `options` (matched case-insensitively). */
	option: Schema.optionalKey(Schema.String),
	/** The user's own words; required unless `option` is given. Refused when the item has `allowText: false`. */
	text: Schema.optionalKey(Schema.String),
	/** Correlation id of the delivery (as in `captain.send`); generated when omitted. */
	messageId: Schema.optionalKey(Schema.String),
	/** Default `queue`. */
	mode: Schema.optionalKey(DeliveryMode),
	/** Images that go with the answer (as in `captain.send`). They do not count as an answer by themselves. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
}).annotate({ identifier: "NeedsYouAnswerParams" });
export interface NeedsYouAnswerParams extends Schema.Schema.Type<typeof NeedsYouAnswerParams> {}
export const NeedsYouAnswerResult = MutableStruct({
	captainId: Schema.String,
	/** The item with its `answer`. */
	item: DigestItem,
	digest: Digest,
	send: CaptainSendResult,
}).annotate({ identifier: "NeedsYouAnswerResult" });
export interface NeedsYouAnswerResult extends Schema.Schema.Type<typeof NeedsYouAnswerResult> {}

/**
 * How needs-you items ended (`NeedsYouRecord`), so a card shown earlier can say "resolved" or
 * "no longer needed". Open and answered items are in the digest; this has only items that left
 * the open list. Oldest first.
 */
export const NeedsYouHistoryParams = MutableStruct({
	/** One captain. Omit for every captain (dispatch and CLI roles; a captain gets its own). */
	captainId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NeedsYouHistoryParams" });
export interface NeedsYouHistoryParams extends Schema.Schema.Type<typeof NeedsYouHistoryParams> {}
export const NeedsYouHistoryResult = MutableStruct({
	records: Schema.mutable(Schema.Array(NeedsYouRecord)),
}).annotate({ identifier: "NeedsYouHistoryResult" });
export interface NeedsYouHistoryResult extends Schema.Schema.Type<typeof NeedsYouHistoryResult> {}

// ---------------------------------------------------------------- proposed commands

/**
 * Propose a shell command for the user to run (DESIGN.md "Proposed commands"). helmd adds a
 * needs-you item with `command` to the captain's digest (the proposing thread's captain). Nothing
 * runs until the user clicks Run (`command.run`). The result (exit status, and the output's last
 * lines when `shareOutput`) or the user's decline goes back to the proposing thread as a `[helm]`
 * note, and the item resolves by itself.
 */
export const CommandProposeParams = MutableStruct({
	/** Exactly what runs: one script, may span lines. At most `COMMAND_MAX_CHARS`. */
	command: Schema.String,
	/** Why it is needed, for the user. At most `COMMAND_WHY_MAX_CHARS`. */
	why: Schema.String,
	/**
	 * The directory to run in (absolute, or `~/…`). Default: the proposing thread's directory. A
	 * directory that does not exist falls back to the home directory with a note on the card.
	 */
	cwd: Schema.optionalKey(Schema.String),
	/** The item's one-line text. Default: "Run `<first line of the command>`". */
	title: Schema.optionalKey(Schema.String),
	/** Whether the output's last lines come back with the exit status. Default true. */
	shareOutput: Schema.optionalKey(Schema.Boolean),
	/** The interpreter. Default `zsh`. */
	shell: Schema.optionalKey(CommandShell),
	/** cli only: the thread that proposes (captains and crew always propose as themselves). */
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CommandProposeParams" });
export interface CommandProposeParams extends Schema.Schema.Type<typeof CommandProposeParams> {}
export const CommandProposeResult = MutableStruct({
	captainId: Schema.String,
	item: DigestItem,
	digest: Digest,
}).annotate({ identifier: "CommandProposeResult" });
export interface CommandProposeResult extends Schema.Schema.Type<typeof CommandProposeResult> {}

/**
 * The user clicked Run on a proposed command. `command` is the text the user saw and must equal
 * the proposal's, so nothing but what was shown runs. helmd records the run, makes a private
 * result directory, and returns the directory to run in; the caller (the Helm app) runs the command
 * in its inline terminal (`inline: true`) or opens it in the user's terminal with a wrapper. Either
 * writes the process id, the exit status (and, when shared, a transcript) into `run.resultDir`,
 * which helmd watches. A run already started is refused.
 */
export const CommandRunParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	/** The text the user saw and accepted; refused unless it is the proposal's. */
	command: Schema.String,
	/**
	 * `false`: the user keeps this run's output to themselves (only the exit status goes back),
	 * whatever the proposal asked. The user can only turn sharing off, not on.
	 */
	shareOutput: Schema.optionalKey(Schema.Boolean),
	/** `true`: the caller runs it in its own terminal view (the app's inline runner); recorded as `run.inline`. */
	inline: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CommandRunParams" });
export interface CommandRunParams extends Schema.Schema.Type<typeof CommandRunParams> {}
export const CommandRunResult = MutableStruct({
	captainId: Schema.String,
	item: DigestItem,
	command: CommandProposal,
}).annotate({ identifier: "CommandRunResult" });
export interface CommandRunResult extends Schema.Schema.Type<typeof CommandRunResult> {}

/**
 * The run of `command.run` could not start (the terminal would not open): the item is open
 * again, and the proposer is not told. `error` is logged with the event.
 */
export const CommandCancelParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CommandCancelParams" });
export interface CommandCancelParams extends Schema.Schema.Type<typeof CommandCancelParams> {}
export const CommandCancelResult = MutableStruct({
	captainId: Schema.String,
	item: DigestItem,
}).annotate({ identifier: "CommandCancelResult" });
export interface CommandCancelResult extends Schema.Schema.Type<typeof CommandCancelResult> {}

/** The user declined a proposed command: the proposer gets a `[helm]` note, the item is dropped. */
export const CommandDeclineParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	/** The user's reason, passed on. */
	text: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CommandDeclineParams" });
export interface CommandDeclineParams extends Schema.Schema.Type<typeof CommandDeclineParams> {}
export const CommandDeclineResult = MutableStruct({
	captainId: Schema.String,
	command: CommandProposal,
	digest: Digest,
}).annotate({ identifier: "CommandDeclineResult" });
export interface CommandDeclineResult extends Schema.Schema.Type<typeof CommandDeclineResult> {}

// ---------------------------------------------------------------- schedules

export const ScheduleSetParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	/** Update this schedule; create a new one when omitted. */
	scheduleId: Schema.optionalKey(Schema.String),
	task: Schema.String,
	spec: ScheduleSpec,
	enabled: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ScheduleSetParams" });
export interface ScheduleSetParams extends Schema.Schema.Type<typeof ScheduleSetParams> {}
export const ScheduleSetResult = MutableStruct({
	schedule: Schedule,
}).annotate({ identifier: "ScheduleSetResult" });
export interface ScheduleSetResult extends Schema.Schema.Type<typeof ScheduleSetResult> {}

export const ScheduleListParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ScheduleListParams" });
export interface ScheduleListParams extends Schema.Schema.Type<typeof ScheduleListParams> {}
export const ScheduleListResult = MutableStruct({
	schedules: Schema.mutable(Schema.Array(Schedule)),
}).annotate({ identifier: "ScheduleListResult" });
export interface ScheduleListResult extends Schema.Schema.Type<typeof ScheduleListResult> {}

export const ScheduleCancelParams = MutableStruct({
	scheduleId: Schema.String,
}).annotate({ identifier: "ScheduleCancelParams" });
export interface ScheduleCancelParams extends Schema.Schema.Type<typeof ScheduleCancelParams> {}
export const ScheduleCancelResult = MutableStruct({
	cancelled: Schema.Boolean,
}).annotate({ identifier: "ScheduleCancelResult" });
export interface ScheduleCancelResult extends Schema.Schema.Type<typeof ScheduleCancelResult> {}

// ---------------------------------------------------------------- events

export const EventsSubscribeParams = MutableStruct({
	/** Replay events with seq > sinceSeq before live ones. Omit for live events only. */
	sinceSeq: Schema.optionalKey(Schema.Finite),
	/** Only these event types. Default all. */
	types: Schema.optionalKey(Schema.mutable(Schema.Array(HelmEventType))),
	/** Only events about this captain (events without a captainId still pass). */
	captainId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "EventsSubscribeParams" });
export interface EventsSubscribeParams extends Schema.Schema.Type<typeof EventsSubscribeParams> {}
export const EventsSubscribeResult = MutableStruct({
	subscriptionId: Schema.String,
	/** Newest seq at the moment of subscribing. Replayed events have seq <= headSeq. */
	headSeq: Schema.Finite,
	/** Number of events that will be replayed. */
	replayCount: Schema.Finite,
	/**
	 * Seq of the oldest event still in the log (helmd compacts events.jsonl). A `sinceSeq` below
	 * `oldestSeq - 1` missed the events in between. Absent from helmd before compaction existed.
	 */
	oldestSeq: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "EventsSubscribeResult" });
export interface EventsSubscribeResult extends Schema.Schema.Type<typeof EventsSubscribeResult> {}

export const EventsUnsubscribeParams = MutableStruct({
	subscriptionId: Schema.String,
}).annotate({ identifier: "EventsUnsubscribeParams" });
export interface EventsUnsubscribeParams extends Schema.Schema.Type<typeof EventsUnsubscribeParams> {}
export const EventsUnsubscribeResult = MutableStruct({
	unsubscribed: Schema.Boolean,
}).annotate({ identifier: "EventsUnsubscribeResult" });
export interface EventsUnsubscribeResult extends Schema.Schema.Type<typeof EventsUnsubscribeResult> {}

/** Server → client notification carrying one event: `{"jsonrpc":"2.0","method":"event","params":...}`. */
export const EventNotificationParams = MutableStruct({
	subscriptionId: Schema.String,
	event: HelmEvent,
}).annotate({ identifier: "EventNotificationParams" });
export interface EventNotificationParams extends Schema.Schema.Type<typeof EventNotificationParams> {}
export const EVENT_NOTIFICATION = "event";

// ---------------------------------------------------------------- routing

export const RoutingLogParams = MutableStruct({
	record: MutableStruct({
		...Struct.omit(RoutingDecisionRecord.fields, ["kind", "time"]),
		time: Schema.optionalKey(Schema.String),
	}),
}).annotate({ identifier: "RoutingLogParams" });
export interface RoutingLogParams extends Schema.Schema.Type<typeof RoutingLogParams> {}
export const RoutingLogResult = MutableStruct({
	record: RoutingDecisionRecord,
}).annotate({ identifier: "RoutingLogResult" });
export interface RoutingLogResult extends Schema.Schema.Type<typeof RoutingLogResult> {}

export const RoutingCorrectParams = MutableStruct({
	/** The routed message being corrected. Default: the newest decision with a captain target. */
	messageId: Schema.optionalKey(Schema.String),
	toCaptainId: Schema.String,
	/** Also deliver the message to `toCaptainId`. Default true. */
	resend: Schema.optionalKey(Schema.Boolean),
	/**
	 * Which part of a split message moves (1-based, `RoutingDecisionRecord.part`). Omitted: the
	 * newest decision of the message, as before. The part is framed again for its new captain.
	 */
	part: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "RoutingCorrectParams" });
export interface RoutingCorrectParams extends Schema.Schema.Type<typeof RoutingCorrectParams> {}
export const RoutingCorrectResult = MutableStruct({
	record: RoutingCorrectionRecord,
	/** Set when the message was resent. */
	send: Schema.optionalKey(CaptainSendResult),
	/** The delivery mode of the resend: the original decision's mode (default `queue`). Set with `send`. */
	mode: Schema.optionalKey(DeliveryMode),
	/**
	 * Set when the captain the message was taken from (`record.fromCaptainId`) was told, with a
	 * `[helm]` steer, that the message was not for it. False when that could not be delivered.
	 */
	fromNotified: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "RoutingCorrectResult" });
export interface RoutingCorrectResult extends Schema.Schema.Type<typeof RoutingCorrectResult> {}

/**
 * helmd's one-call router (docs/proposals/dispatch-routing.md, phase 1): one model call with no
 * tools and no session picks the captain for a message that names none; `unclear`, an error or a
 * timeout fall back to the captain the user last wrote to within `router.stickyMinutes`. helmd
 * appends a `RoutingSuggestionRecord` for every call. It never sends the message: the caller does.
 */
export const RoutingSuggestParams = MutableStruct({
	/** The router's id of the user message (as later passed to `captain.send`). */
	messageId: Schema.String,
	/** The message without directives. */
	text: Schema.String,
	/** The message carries images (the model is told, it does not see them). */
	hasImages: Schema.optionalKey(Schema.Boolean),
	/** Written into the record. Default: `router.mode` when that is "shadow" or "direct", else "shadow". */
	mode: Schema.optionalKey(Schema.Literals(["shadow", "direct"])),
}).annotate({ identifier: "RoutingSuggestParams" });
export interface RoutingSuggestParams extends Schema.Schema.Type<typeof RoutingSuggestParams> {}
export const RoutingSuggestResult = MutableStruct({
	record: RoutingSuggestionRecord,
}).annotate({ identifier: "RoutingSuggestResult" });
export interface RoutingSuggestResult extends Schema.Schema.Type<typeof RoutingSuggestResult> {}

export const RoutingRecentParams = MutableStruct({
	/** Default 50. */
	limit: Schema.optionalKey(Schema.Finite),
	kind: Schema.optionalKey(Schema.Literals(["decision", "correction", "suggestion"])),
}).annotate({ identifier: "RoutingRecentParams" });
export interface RoutingRecentParams extends Schema.Schema.Type<typeof RoutingRecentParams> {}
export const RoutingRecentResult = MutableStruct({
	records: Schema.mutable(Schema.Array(RoutingRecord)),
}).annotate({ identifier: "RoutingRecentResult" });
export interface RoutingRecentResult extends Schema.Schema.Type<typeof RoutingRecentResult> {}

// ---------------------------------------------------------------- the method table

export const HelmMethods = Schema.Struct({
	hello: Schema.Struct({
		params: HelloParams,
		result: HelloResult,
	}),
	status: Schema.Struct({
		params: StatusParams,
		result: StatusResult,
	}),
	"config.get": Schema.Struct({
		params: ConfigGetParams,
		result: ConfigGetResult,
	}),
	shutdown: Schema.Struct({
		params: ShutdownParams,
		result: ShutdownResult,
	}),
	"captain.create": Schema.Struct({
		params: CaptainCreateParams,
		result: CaptainCreateResult,
	}),
	"captain.list": Schema.Struct({
		params: CaptainListParams,
		result: CaptainListResult,
	}),
	"captain.get": Schema.Struct({
		params: CaptainGetParams,
		result: CaptainGetResult,
	}),
	"captain.update": Schema.Struct({
		params: CaptainUpdateParams,
		result: CaptainUpdateResult,
	}),
	"captain.rename": Schema.Struct({
		params: CaptainRenameParams,
		result: CaptainRenameResult,
	}),
	"captain.archive": Schema.Struct({
		params: CaptainArchiveParams,
		result: CaptainArchiveResult,
	}),
	"captain.unarchive": Schema.Struct({
		params: CaptainUnarchiveParams,
		result: CaptainUnarchiveResult,
	}),
	"captain.delete": Schema.Struct({
		params: CaptainDeleteParams,
		result: CaptainDeleteResult,
	}),
	"captain.send": Schema.Struct({
		params: CaptainSendParams,
		result: CaptainSendResult,
	}),
	"thread.start": Schema.Struct({
		params: ThreadStartParams,
		result: ThreadStartResult,
	}),
	"thread.list": Schema.Struct({
		params: ThreadListParams,
		result: ThreadListResult,
	}),
	"thread.get": Schema.Struct({
		params: ThreadGetParams,
		result: ThreadGetResult,
	}),
	"thread.read": Schema.Struct({
		params: ThreadReadParams,
		result: ThreadReadResult,
	}),
	"thread.send": Schema.Struct({
		params: ThreadSendParams,
		result: ThreadSendResult,
	}),
	"thread.stop": Schema.Struct({
		params: ThreadStopParams,
		result: ThreadStopResult,
	}),
	"thread.archive": Schema.Struct({
		params: ThreadArchiveParams,
		result: ThreadArchiveResult,
	}),
	"thread.release": Schema.Struct({
		params: ThreadReleaseParams,
		result: ThreadReleaseResult,
	}),
	"thread.reclaim": Schema.Struct({
		params: ThreadReclaimParams,
		result: ThreadReclaimResult,
	}),
	"worktree.list": Schema.Struct({
		params: WorktreeListParams,
		result: WorktreeListResult,
	}),
	"worktree.remove": Schema.Struct({
		params: WorktreeRemoveParams,
		result: WorktreeRemoveResult,
	}),
	"crew.report": Schema.Struct({
		params: CrewReportParams,
		result: CrewReportResult,
	}),
	"crew.ask": Schema.Struct({
		params: CrewAskParams,
		result: CrewAskResult,
	}),
	"digest.set": Schema.Struct({
		params: DigestSetParams,
		result: DigestSetResult,
	}),
	"digest.get": Schema.Struct({
		params: DigestGetParams,
		result: DigestGetResult,
	}),
	"digest.needsYou": Schema.Struct({
		params: DigestNeedsYouParams,
		result: DigestNeedsYouResult,
	}),
	"captain.answer": Schema.Struct({
		params: CaptainAnswerParams,
		result: CaptainAnswerResult,
	}),
	"digest.done": Schema.Struct({
		params: DigestDoneParams,
		result: DigestDoneResult,
	}),
	"digest.deployment": Schema.Struct({
		params: DigestDeploymentParams,
		result: DigestDeploymentResult,
	}),
	"needsYou.answer": Schema.Struct({
		params: NeedsYouAnswerParams,
		result: NeedsYouAnswerResult,
	}),
	"needsYou.history": Schema.Struct({
		params: NeedsYouHistoryParams,
		result: NeedsYouHistoryResult,
	}),
	"command.propose": Schema.Struct({
		params: CommandProposeParams,
		result: CommandProposeResult,
	}),
	"command.run": Schema.Struct({
		params: CommandRunParams,
		result: CommandRunResult,
	}),
	"command.cancel": Schema.Struct({
		params: CommandCancelParams,
		result: CommandCancelResult,
	}),
	"command.decline": Schema.Struct({
		params: CommandDeclineParams,
		result: CommandDeclineResult,
	}),
	"schedule.set": Schema.Struct({
		params: ScheduleSetParams,
		result: ScheduleSetResult,
	}),
	"schedule.list": Schema.Struct({
		params: ScheduleListParams,
		result: ScheduleListResult,
	}),
	"schedule.cancel": Schema.Struct({
		params: ScheduleCancelParams,
		result: ScheduleCancelResult,
	}),
	"events.subscribe": Schema.Struct({
		params: EventsSubscribeParams,
		result: EventsSubscribeResult,
	}),
	"events.unsubscribe": Schema.Struct({
		params: EventsUnsubscribeParams,
		result: EventsUnsubscribeResult,
	}),
	"routing.log": Schema.Struct({
		params: RoutingLogParams,
		result: RoutingLogResult,
	}),
	"routing.correct": Schema.Struct({
		params: RoutingCorrectParams,
		result: RoutingCorrectResult,
	}),
	"routing.recent": Schema.Struct({
		params: RoutingRecentParams,
		result: RoutingRecentResult,
	}),
	"routing.suggest": Schema.Struct({
		params: RoutingSuggestParams,
		result: RoutingSuggestResult,
	}),
	"dispatch.state": Schema.Struct({
		params: DispatchStateParams,
		result: DispatchStateResult,
	}),
	"dispatch.open": Schema.Struct({
		params: DispatchOpenParams,
		result: DispatchOpenResult,
	}),
	"dispatch.send": Schema.Struct({
		params: DispatchSendParams,
		result: DispatchSendResult,
	}),
	"dispatch.read": Schema.Struct({
		params: DispatchReadParams,
		result: DispatchReadResult,
	}),
	"dispatch.abort": Schema.Struct({
		params: DispatchAbortParams,
		result: DispatchAbortResult,
	}),
	"dispatch.respond": Schema.Struct({
		params: DispatchRespondParams,
		result: DispatchRespondResult,
	}),
	"dispatch.new": Schema.Struct({
		params: DispatchNewParams,
		result: DispatchNewResult,
	}),
	"dispatch.stop": Schema.Struct({
		params: DispatchStopParams,
		result: DispatchStopResult,
	}),
	"dispatch.subscribe": Schema.Struct({
		params: DispatchSubscribeParams,
		result: DispatchSubscribeResult,
	}),
	"dispatch.unsubscribe": Schema.Struct({
		params: DispatchUnsubscribeParams,
		result: DispatchUnsubscribeResult,
	}),
	"settings.get": Schema.Struct({
		params: SettingsGetParams,
		result: SettingsGetResult,
	}),
	"settings.setProjectsRoot": Schema.Struct({
		params: SettingsSetProjectsRootParams,
		result: SettingsGetResult,
	}),
	"settings.setCredentials": Schema.Struct({
		params: SettingsSetCredentialsParams,
		result: SettingsSetCredentialsResult,
	}),
	"profile.list": Schema.Struct({
		params: ProfileListParams,
		result: ProfileListResult,
	}),
	"profile.create": Schema.Struct({
		params: ProfileCreateParams,
		result: ProfileCreateResult,
	}),
	"profile.update": Schema.Struct({
		params: ProfileUpdateParams,
		result: ProfileUpdateResult,
	}),
	"profile.delete": Schema.Struct({
		params: ProfileDeleteParams,
		result: ProfileDeleteResult,
	}),
	"profile.setDefault": Schema.Struct({
		params: ProfileSetDefaultParams,
		result: ProfileSetDefaultResult,
	}),
	"profile.setCredentials": Schema.Struct({
		params: ProfileSetCredentialsParams,
		result: ProfileSetCredentialsResult,
	}),
	"profile.login": Schema.Struct({
		params: ProfileLoginParams,
		result: ProfileLoginResult,
	}),
	"daemon.restart": Schema.Struct({
		params: DaemonRestartParams,
		result: DaemonRestartResult,
	}),
	"activity.get": Schema.Struct({
		params: ActivityGetParams,
		result: ActivityGetResult,
	}),
	"activity.subscribe": Schema.Struct({
		params: ActivitySubscribeParams,
		result: ActivitySubscribeResult,
	}),
	"activity.unsubscribe": Schema.Struct({
		params: ActivityUnsubscribeParams,
		result: ActivityUnsubscribeResult,
	}),
	"usage.summary": Schema.Struct({
		params: UsageSummaryParams,
		result: UsageSummaryResult,
	}),
	"usage.limits": Schema.Struct({
		params: UsageLimitsParams,
		result: UsageLimitsResult,
	}),
	"models.list": Schema.Struct({
		params: ModelsListParams,
		result: ModelsListResult,
	}),
	"history.search": Schema.Struct({
		params: HistorySearchParams,
		result: HistorySearchResult,
	}),
	"history.read": Schema.Struct({
		params: HistoryReadParams,
		result: HistoryReadResult,
	}),
	"history.stats": Schema.Struct({
		params: HistoryStatsParams,
		result: HistoryStatsResult,
	}),
	"history.rebuild": Schema.Struct({
		params: HistoryRebuildParams,
		result: HistoryRebuildResult,
	}),
	"work.recent": Schema.Struct({
		params: WorkRecentParams,
		result: WorkRecentResult,
	}),
	"task.plan": Schema.Struct({
		params: TaskPlanParams,
		result: TaskPlanResult,
	}),
	"task.update": Schema.Struct({
		params: TaskUpdateParams,
		result: TaskUpdateResult,
	}),
	"task.list": Schema.Struct({
		params: TaskListParams,
		result: TaskListResult,
	}),
	"task.get": Schema.Struct({
		params: TaskGetParams,
		result: TaskGetResult,
	}),
	"work.summarize": Schema.Struct({
		params: WorkSummarizeParams,
		result: WorkSummarizeResult,
	}),
	"network.report": Schema.Struct({
		params: NetworkReportParams,
		result: NetworkReportResult,
	}),
	"network.retry": Schema.Struct({
		params: NetworkRetryParams,
		result: NetworkRetryResult,
	}),
	"artifact.publish": Schema.Struct({
		params: ArtifactPublishParams,
		result: ArtifactPublishResult,
	}),
	"artifact.list": Schema.Struct({
		params: ArtifactListParams,
		result: ArtifactListResult,
	}),
	"artifact.get": Schema.Struct({
		params: ArtifactGetParams,
		result: ArtifactGetResult,
	}),
	"artifact.comments": Schema.Struct({
		params: ArtifactCommentsParams,
		result: ArtifactCommentsResult,
	}),
	"artifact.saveComment": Schema.Struct({
		params: ArtifactSaveCommentParams,
		result: ArtifactSaveCommentResult,
	}),
	"artifact.deleteComment": Schema.Struct({
		params: ArtifactDeleteCommentParams,
		result: ArtifactDeleteCommentResult,
	}),
	"artifact.sendComments": Schema.Struct({
		params: ArtifactSendCommentsParams,
		result: ArtifactSendCommentsResult,
	}),
	"artifact.decisions": Schema.Struct({
		params: ArtifactDecisionsParams,
		result: ArtifactDecisionsResult,
	}),
	"artifact.decide": Schema.Struct({
		params: ArtifactDecideParams,
		result: ArtifactDecideResult,
	}),
	"artifact.cancelDecisions": Schema.Struct({
		params: ArtifactCancelDecisionsParams,
		result: ArtifactCancelDecisionsResult,
	}),
	"artifact.reopenDecisions": Schema.Struct({
		params: ArtifactReopenDecisionsParams,
		result: ArtifactReopenDecisionsResult,
	}),
	"artifact.followUp": Schema.Struct({
		params: ArtifactFollowUpParams,
		result: ArtifactFollowUpResult,
	}),
	"artifact.reply": Schema.Struct({
		params: ArtifactReplyParams,
		result: ArtifactReplyResult,
	}),
	"artifact.resolveProposal": Schema.Struct({
		params: ArtifactResolveProposalParams,
		result: ArtifactResolveProposalResult,
	}),
	"output.add": Schema.Struct({
		params: OutputAddParams,
		result: OutputAddResult,
	}),
	"output.list": Schema.Struct({
		params: OutputListParams,
		result: OutputListResult,
	}),
}).annotate({ identifier: "HelmMethods" });
export interface HelmMethods extends Schema.Schema.Type<typeof HelmMethods> {}

export type HelmMethod = keyof HelmMethods;
export type ParamsOf<M extends HelmMethod> = HelmMethods[M]["params"];
export type ResultOf<M extends HelmMethod> = HelmMethods[M]["result"];

/** The schema of a method's params, for checking a request at the socket. */
export function paramsSchema(method: HelmMethod): DecodableSchema {
	return HelmMethods.fields[method].fields.params;
}

const USER: readonly HelmRole[] = ["dispatch", "cli"];
const USER_CAPTAIN: readonly HelmRole[] = ["dispatch", "cli", "captain"];
const ALL: readonly HelmRole[] = ["dispatch", "cli", "captain", "crew"];

/**
 * Which roles may call each method. The server rejects other roles with `Forbidden` before the
 * handler runs. `hello` is callable before identification; every other method requires it.
 */
export const METHOD_ROLES: { readonly [M in HelmMethod]: readonly HelmRole[] } = {
	hello: ALL,
	status: ALL,
	"config.get": ALL,
	shutdown: USER,

	"captain.create": USER,
	"captain.list": USER_CAPTAIN,
	// Crew may read only its own captain (the handler scopes it); the crew module reads it each run.
	"captain.get": ALL,
	"captain.update": USER,
	"captain.rename": USER,
	"captain.archive": USER,
	"captain.unarchive": USER,
	"captain.delete": USER,
	"captain.send": USER,

	"thread.start": USER_CAPTAIN,
	"thread.list": USER_CAPTAIN,
	"thread.get": ALL,
	"thread.read": USER_CAPTAIN,
	"thread.send": USER_CAPTAIN,
	"thread.stop": USER_CAPTAIN,
	"thread.archive": USER_CAPTAIN,
	"thread.release": USER,
	"thread.reclaim": USER,
	"worktree.list": USER,
	"worktree.remove": USER,

	"crew.report": ["crew"],
	"crew.ask": ["crew"],

	"digest.set": USER_CAPTAIN,
	"digest.get": ALL,
	"digest.needsYou": USER_CAPTAIN,
	"digest.done": USER_CAPTAIN,
	// Only a captain answers its own open questions.
	"captain.answer": ["captain"],
	"digest.deployment": USER_CAPTAIN,
	// Only the user answers what a captain asked the user.
	"needsYou.answer": USER,
	"needsYou.history": USER_CAPTAIN,
	// Proposed commands (DESIGN.md "Proposed commands"): agents propose; only the user's own
	// clients run or decline. Run is the app's (it opens the terminal), never Dispatch's: Dispatch
	// hosts a model, and nothing may run without the user's click.
	"command.propose": ["cli", "captain", "crew"],
	"command.run": ["cli"],
	"command.cancel": ["cli"],
	"command.decline": USER,

	"schedule.set": USER_CAPTAIN,
	"schedule.list": USER_CAPTAIN,
	"schedule.cancel": USER_CAPTAIN,

	"events.subscribe": ALL,
	"events.unsubscribe": ALL,

	"routing.log": ["dispatch"],
	"routing.correct": USER,
	"routing.recent": USER,
	"routing.suggest": ["dispatch"],

	// The Dispatch host (WP10): clients without a terminal (the Helm app) talk to the hosted Dispatch.
	// Not the Dispatch role: the hosted Dispatch must not drive itself.
	"dispatch.state": ["cli"],
	"dispatch.open": ["cli"],
	"dispatch.send": ["cli"],
	"dispatch.read": ["cli"],
	"dispatch.abort": ["cli"],
	"dispatch.respond": ["cli"],
	"dispatch.new": ["cli"],
	"dispatch.stop": ["cli"],
	"dispatch.subscribe": ["cli"],
	"dispatch.unsubscribe": ["cli"],

	// Classifier credentials (the Helm app's Settings). Never captains or crew: agents must not
	// read or change the user's provider credentials. Dispatch may read the set/unset flags.
	"settings.get": USER,
	"settings.setCredentials": ["cli"],
	"settings.setProjectsRoot": ["cli"],

	// Profiles (whose credentials a captain uses). Never captains or crew: agents must not read or
	// change the user's credentials, or move themselves to another account. Dispatch reads the
	// list (names and descriptions, no secrets) to choose a new captain's profile. Changes come
	// from the user's own tools only: the CLI and the Helm app.
	"profile.list": USER,
	"profile.create": ["cli"],
	"profile.update": ["cli"],
	"profile.delete": ["cli"],
	"profile.setDefault": ["cli"],
	"profile.setCredentials": ["cli"],
	"profile.login": ["cli"],

	// Restart helmd on new code (live reload, `helm daemon restart`).
	"daemon.restart": USER,
	// Live activity of running threads (Dispatch's activity widget, the app's strip). The user's
	// views only: captains read their crew with crew_read.
	"activity.get": USER,
	"activity.subscribe": USER,
	"activity.unsubscribe": USER,
	// Spend analysis (the app's Costs view, `helm costs`, Dispatch's /costs). The user's views only.
	"usage.summary": USER,
	// Subscription allowance left (Claude 5-hour and weekly windows). The user's views only.
	"usage.limits": USER,
	// The models a captain's profile can use (Pi's registry), for the app's model dropdowns.
	"models.list": USER,
	// Searchable history (docs/design/history.md). Handlers scope it: crew to their own captain,
	// captains to their own by default and others read-only, the user's views to every captain.
	"history.search": ALL,
	"history.read": ALL,
	"history.stats": USER,
	"history.rebuild": USER,
	// A captain's rolling summary of recent work (the app's captain pane, `helm captain recent`,
	// Dispatch's /recent). The user's views, and the captain itself (its own only: memory after a
	// compaction). Never crew.
	"work.recent": USER_CAPTAIN,
	"work.summarize": USER_CAPTAIN,
	// Tasks (docs/design/tasks.md): a captain plans and updates its own; the user reads all and may
	// cancel or edit. Never crew.
	"task.plan": USER_CAPTAIN,
	"task.update": USER_CAPTAIN,
	"task.list": USER_CAPTAIN,
	"task.get": USER_CAPTAIN,
	// Any Pi process whose model call failed on the network (Dispatch first of all).
	"network.report": ALL,
	// The user's retry button (the app, the CLI, Dispatch).
	"network.retry": USER,

	// Artifacts and output files (DESIGN.md "Artifacts"). Agents publish and declare files for
	// their own captain (handlers scope it); everyone reads within their own captain.
	"artifact.publish": ["cli", "captain", "crew"],
	"artifact.list": ALL,
	"artifact.get": ALL,
	// The user's comments on an artifact, sent to the thread that published it. The user's views only.
	"artifact.comments": USER,
	"artifact.saveComment": USER,
	"artifact.deleteComment": USER,
	"artifact.sendComments": USER,
	// Decision blocks: everyone reads the answers within their own captain; the user answers.
	"artifact.decisions": ALL,
	"artifact.decide": USER,
	// The user cancels a plan's open decisions (the publisher is told), or reopens them.
	"artifact.cancelDecisions": USER,
	"artifact.reopenDecisions": USER,
	// The user's follow-up on a question; an agent's answer to one (its own captain's artifacts).
	"artifact.followUp": USER,
	"artifact.reply": ["cli", "captain", "crew"],
	// The user accepts (a draft comment) or dismisses the change an answer proposes.
	"artifact.resolveProposal": USER,
	"output.add": ["cli", "captain", "crew"],
	"output.list": ALL,
};

export const HELM_METHODS = Object.keys(METHOD_ROLES) as HelmMethod[];

export function isHelmMethod(value: string): value is HelmMethod {
	return Object.hasOwn(METHOD_ROLES, value);
}

/**
 * Method-name prefixes from before Dispatch was renamed (it was "the bridge"): helmd answers
 * `bridge.open` as `dispatch.open`, so a Helm app built before the rename keeps working.
 * Clients do the reverse against an older helmd (`HelmClient.request`).
 */
export const LEGACY_METHOD_PREFIXES: Readonly<Record<string, string>> = { "bridge.": "dispatch." };

/** The method a name stands for: itself, or the current name of a legacy alias. */
export function resolveMethodAlias(method: string): string {
	for (const [legacy, current] of Object.entries(LEGACY_METHOD_PREFIXES)) {
		if (method.startsWith(legacy)) return current + method.slice(legacy.length);
	}
	return method;
}

/** The legacy name of a method an older helmd knows only by it (`dispatch.open` → `bridge.open`), if any. */
export function legacyMethodName(method: string): string | undefined {
	for (const [legacy, current] of Object.entries(LEGACY_METHOD_PREFIXES)) {
		if (method.startsWith(current)) return legacy + method.slice(current.length);
	}
	return undefined;
}

/** Events a subscriber can receive, re-exported here for convenience of method consumers. */
export type { HelmEvent };
