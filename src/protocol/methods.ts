/**
 * Every helmd method with its params, result, and the roles allowed to call it.
 *
 * Conventions:
 * - For an `agent` or `thread` connection, an omitted `agentId` / `threadId` means "my own"
 *   (taken from `hello`). `dispatch` and `cli` connections must pass them.
 * - A `agent` connection may only change its own agent and act on its own threads; a
 *   `thread` connection only on its own thread. Handlers enforce this scoping; the server enforces
 *   the role table in `METHOD_ROLES`. Exception: agents may READ every agent through
 *   `agent.list`, `agent.get`, and `digest.get` (the `agent_list`/`agent_digest` tools);
 *   a thread may read its own agent with `agent.get` and `digest.get`.
 * - `events.subscribe` from an agent or thread connection is limited to its own agent's events
 *   (plus events without a agentId).
 * - Routing log ownership: Orchestrator (WP3) writes every routing decision with `routing.log`;
 *   `agent.send` never writes routing.jsonl (its `route` is only echoed for display). An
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
	ArtifactResolveLinkParams,
	ArtifactResolveLinkResult,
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
import { AllowedThreadModel, ThreadModelChoice } from "./thread-models.ts";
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
	DispatchSeenParams,
	DispatchSeenResult,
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
import { Handoff } from "./handoffs.ts";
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
	Agent,
	AgentAvatar,
	AgentDigest,
	AgentLimits,
	CommandProposal,
	CommandShell,
	ThreadKind,
	ThreadModelPolicy,
	ThreadThinking,
	ThreadThinkingPatch,
	DeliveryMode,
	DeliveryOutcome,
	Deployment,
	DeploymentInput,
	Digest,
	DigestInput,
	DigestItem,
	DigestItemInput,
	PullRequest,
	PullRequestInput,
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
	ThreadBackground,
	ThreadProgress,
	ThreadState,
	ThreadUsage,
	TranscriptItem,
} from "./model.ts";
import { MergeOffer } from "./merge.ts";
import { NetworkStatus } from "./network.ts";
import { EffectiveMcpServer, PiMcpConfig } from "./pi-mcp.ts";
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
	ProfileRetryParams,
	ProfileRetryResult,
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
	SettingsImportSoundParams,
	SettingsRenameSoundParams,
	SettingsDeleteSoundParams,
	SettingsSetCredentialsResult,
	SettingsSetProjectsRootParams,
	SettingsSetAppParams,
	SettingsSetModelsParams,
} from "./settings.ts";
import {
	TaskAcceptParams,
	TaskGetParams,
	TaskGetResult,
	TaskListParams,
	TaskListResult,
	TaskPlanParams,
	TaskReopenParams,
	TaskRequestChangesParams,
	TaskPlanResult,
	TaskUpdateParams,
	TaskUpdateResult,
} from "./tasks.ts";
import { ModelsListParams, ModelsListResult } from "./models.ts";
import {
	ComputerAcquireParams,
	ComputerAcquireResult,
	ComputerEnableParams,
	ComputerEnableResult,
	ComputerReleaseParams,
	ComputerReleaseResult,
	ComputerStatusParams,
	ComputerStatusResult,
	ComputerStopParams,
	ComputerStopResult,
} from "./computer.ts";
import { VideoAddVoiceParams, VideoAddVoiceResult, VideoEnsureCorteParams, VideoEnsureCorteResult } from "./video.ts";
import {
	ElicitationCloseParams,
	ElicitationCloseResult,
	ElicitationOpenParams,
	ElicitationOpenResult,
} from "./elicitation.ts";
import {
	LeaseAcquireParams,
	LeaseAcquireResult,
	LeaseClaimParams,
	LeaseClaimResult,
	LeaseHeartbeatParams,
	LeaseHeartbeatResult,
	LeaseReleaseParams,
	LeaseReleaseResult,
	LeaseStatusParams,
	LeaseStatusResult,
} from "./lease.ts";
import {
	HandoverAcquireParams,
	HandoverAcquireResult,
	HandoverReleaseParams,
	HandoverReleaseResult,
} from "./handover.ts";
import { MachineGetParams, MachineGetResult } from "./machine.ts";
import {
	TransferAcceptParams,
	TransferAcceptResult,
	TransferFetchParams,
	TransferFetchResult,
	TransferListParams,
	TransferListResult,
	TransferRejectParams,
	TransferRejectResult,
	TransferSendParams,
	TransferSendResult,
} from "./transfer.ts";
import { UpdateRunParams, UpdateSetParams, UpdateStatus, UpdateStatusParams } from "./update.ts";
import { UsageLimitsParams, UsageLimitsResult, UsageSummaryParams, UsageSummaryResult } from "./usage.ts";
import {
	ReviewGetParams,
	ReviewGetResult,
	ReviewAskParams,
	ReviewAskResult,
	ReviewFollowUpParams,
	ReviewFollowUpResult,
	ReviewReplyParams,
	ReviewReplyResult,
	ReviewSetStateParams,
	ReviewSetStateResult,
	ReviewSkeletonParams,
	ReviewSkeletonResult,
	ReviewStateParams,
	ReviewStateResult,
	ReviewSubmitGuideParams,
	ReviewSubmitGuideResult,
} from "./review.ts";
import {
	SecretsListParams,
	SecretsListResult,
	SecretsResolveParams,
	SecretsResolveResult,
	SecretsStatusParams,
	SecretsStatusResult,
} from "./secrets.ts";
import { WorkRecentParams, WorkRecentResult, WorkSummarizeParams, WorkSummarizeResult } from "./work.ts";

export { PendingRestart };

/** Bump when a change would break an older client. `hello` rejects a mismatch. */
/**
 * 2 since the agents → agents rename; helmd still serves v1 clients through the adapter in
 * src/protocol/legacy.ts (until stage 7 of docs/design/agents-rename.md).
 */
export const PROTOCOL_VERSION = 2;

// ---------------------------------------------------------------- hello / status / config

export const HelloParams = MutableStruct({
	/** Also accepted: a legacy name from `LEGACY_ROLE_ALIASES` (`bridge`), as the role it stands for. */
	role: Schema.Union([HelmRole, LegacyHelmRole]),
	protocolVersion: Schema.Finite,
	/** Required for `agent` and `thread`: the thread the child runs. */
	threadId: Schema.optionalKey(Schema.String),
	/** Required for `agent` and `thread`: `HELM_TOKEN` from the child's environment. */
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
	/** A restart helmd was asked for and has not done yet (`daemon.restart`, live reload). */
	pendingRestart: Schema.optionalKey(PendingRestart),
	/** Threads this helmd resumes after its restart paused them, until each has started again. */
	resuming: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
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
	/** For `agent` and `thread` connections: who this child is. */
	self: Schema.optionalKey(
		MutableStruct({
			thread: Thread,
			agent: Agent,
			drivePath: Schema.String,
		}),
	),
}).annotate({ identifier: "HelloResult" });
export interface HelloResult extends Schema.Schema.Type<typeof HelloResult> {}

/**
 * Restart helmd (docs/DESIGN.md "Restart"): pause every running thread at its next step boundary
 * (no new turns start; messages wait on disk), restart once all are paused (or after a safety
 * timeout, stopping the rest), and resume the threads the restart paused on the new helmd.
 */
export const DaemonRestartParams = MutableStruct({
	/** Deprecated and ignored (a helmd before first-class pauses waited for idle). */
	whenIdle: Schema.optionalKey(Schema.Boolean),
	/** Deprecated and ignored (a helmd before first-class pauses drained). */
	drain: Schema.optionalKey(Schema.Boolean),
	/** ISO 8601: begin the restart then instead of now. Survives a helmd crash. */
	at: Schema.optionalKey(Schema.String),
	/** Deprecated and ignored. */
	graceMinutes: Schema.optionalKey(Schema.Finite),
	/** Cancel a pending restart instead. */
	cancel: Schema.optionalKey(Schema.Boolean),
	reason: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DaemonRestartParams" });
export interface DaemonRestartParams extends Schema.Schema.Type<typeof DaemonRestartParams> {}
export const DaemonRestartResult = MutableStruct({
	/** helmd restarts now (it answers first). */
	restarting: Schema.Boolean,
	/** A restart waits (scheduled, or pausing threads: `pendingRestart` in `status.daemon`). */
	pending: Schema.optionalKey(PendingRestart),
	/** `cancel`: whether a pending restart was cancelled. */
	cancelled: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DaemonRestartResult" });
export interface DaemonRestartResult extends Schema.Schema.Type<typeof DaemonRestartResult> {}

export const StatusParams = MutableStruct({
	/** Include archived agents in `agents`. Default false. */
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
		agents: Schema.Finite,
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
	/** Per agent roll-up, needs-you first (same order as the global DIGEST.md). */
	agents: Schema.mutable(Schema.Array(AgentDigest)),
	/** Config `limits.quietAfterMinutes`: how long without activity counts as quiet (the app's sidebar and quiet-work line). */
	quietAfterMinutes: Schema.optionalKey(Schema.Finite),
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

// ---------------------------------------------------------------- agents

/** How many agents one agent may create (`agent_create`) in 24 hours: a guard against runaway loops. */
export const AGENT_CREATES_PER_DAY = 3;

export const AgentCreateParams = MutableStruct({
	name: Schema.String,
	purpose: Schema.String,
	/** Slug; derived from `name` when omitted. */
	id: Schema.optionalKey(Schema.String),
	alias: Schema.optionalKey(Schema.String),
	projectDir: Schema.optionalKey(Schema.String),
	model: Schema.optionalKey(ModelRef),
	thinking: Schema.optionalKey(ThinkingLevel),
	threadModels: Schema.optionalKey(MutableStruct(Struct.map(ThreadModelPolicy.fields, Schema.optionalKey))),
	limits: Schema.optionalKey(AgentLimits),
	/**
	 * Profile id (`profile.list`). Default: the default profile. `profileChoice` says how the
	 * caller chose it (Orchestrator's classifier); helmd records it on the agent.
	 */
	profile: Schema.optionalKey(Schema.String),
	profileChoice: Schema.optionalKey(
		MutableStruct({
			by: ProfileChoiceBy,
			reason: Schema.String,
		}),
	),
	/**
	 * First user message to the agent. It is delivered as the user's message (source "user",
	 * so the agent's answer is a `agent.reply` with `inReplyToUser`), after a `[helm]` setup
	 * note built from `purpose`. Default: only the setup note, as a system message.
	 */
	firstMessage: Schema.optionalKey(Schema.String),
	/** Correlation id of `firstMessage`; generated when omitted. Ignored without `firstMessage`. */
	messageId: Schema.optionalKey(Schema.String),
	/** Images that go with `firstMessage` (as in `agent.send`). Refused without `firstMessage`. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
	/**
	 * From an agent (`agent_create`) only: the user's words that asked for the new agent, quoted in
	 * its first message. An agent's `firstMessage` is its brief, delivered as a `[helm]` message
	 * that names the creating agent (not as the user's message), and no more than
	 * `AGENT_CREATES_PER_DAY` creations per agent per 24 hours are allowed.
	 */
	userRequest: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentCreateParams" });
export interface AgentCreateParams extends Schema.Schema.Type<typeof AgentCreateParams> {}
export const AgentCreateResult = MutableStruct({
	agent: Agent,
	/** Set when helmd created the missing project directory (`agent.projectDir` is the absolute path). */
	projectDirCreated: Schema.optionalKey(Schema.Boolean),
	thread: Thread,
	/** Set when `firstMessage` was given: its id (echoed in `agent.message` and `agent.reply`). */
	messageId: Schema.optionalKey(Schema.String),
	/** What happened to the first message (absent when it could not be delivered; helmd logs why). */
	delivery: Schema.optionalKey(DeliveryOutcome),
	/** The stored images of the first message, when it had any. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
}).annotate({ identifier: "AgentCreateResult" });
export interface AgentCreateResult extends Schema.Schema.Type<typeof AgentCreateResult> {}

export const AgentListParams = MutableStruct({
	includeArchived: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "AgentListParams" });
export interface AgentListParams extends Schema.Schema.Type<typeof AgentListParams> {}

/** An agent with what Orchestrator and router need about it. */
export const AgentInfo = MutableStruct({
	agent: Agent,
	/** The agent's own thread. */
	thread: Thread,
	digest: Digest,
	/** Counts of the agent's threads. */
	threadCounts: MutableStruct({
		total: Schema.Finite,
		running: Schema.Finite,
		needsInput: Schema.Finite,
	}),
}).annotate({ identifier: "AgentInfo" });
export interface AgentInfo extends Schema.Schema.Type<typeof AgentInfo> {}
export const AgentListResult = MutableStruct({
	agents: Schema.mutable(Schema.Array(AgentInfo)),
}).annotate({ identifier: "AgentListResult" });
export interface AgentListResult extends Schema.Schema.Type<typeof AgentListResult> {}

export const AgentGetParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentGetParams" });
export interface AgentGetParams extends Schema.Schema.Type<typeof AgentGetParams> {}
export const AgentGetResult = MutableStruct({
	...AgentInfo.fields,
	/** Threads, archived excluded. */
	workThreads: Schema.mutable(Schema.Array(Thread)),
	drivePath: Schema.String,
	/** The models its threads may run on: its allowlist with the kind models (absent from older helmd). */
	threadChoices: Schema.optionalKey(Schema.mutable(Schema.Array(AllowedThreadModel))),
	/** Whether `threadChoices` comes from the agent's own list, not config's `models.threadAllowed`. */
	threadAllowedOwn: Schema.optionalKey(Schema.Boolean),
	/** Config's `models.threadThinking`, every kind: what a kind without `agent.threadThinking` runs at. */
	threadThinkingDefaults: Schema.optionalKey(ThreadThinking),
}).annotate({ identifier: "AgentGetResult" });
export interface AgentGetResult extends Schema.Schema.Type<typeof AgentGetResult> {}

export const AgentUpdateParams = MutableStruct({
	agentId: Schema.String,
	/** `null` clears an optional field. */
	patch: MutableStruct({
		name: Schema.optionalKey(Schema.String),
		alias: Schema.optionalKey(Schema.NullOr(Schema.String)),
		purpose: Schema.optionalKey(Schema.String),
		projectDir: Schema.optionalKey(Schema.NullOr(Schema.String)),
		model: Schema.optionalKey(ModelRef),
		thinking: Schema.optionalKey(ThinkingLevel),
		threadModels: Schema.optionalKey(MutableStruct(Struct.map(ThreadModelPolicy.fields, Schema.optionalKey))),
		/** Default thinking by thread kind; `null` for a kind returns to config's `models.threadThinking`. */
		threadThinking: Schema.optionalKey(ThreadThinkingPatch),
		/** Replace the agent's thread model allowlist; `null` returns to config's `models.threadAllowed`. */
		threadAllowed: Schema.optionalKey(Schema.NullOr(Schema.mutable(Schema.Array(ThreadModelChoice)))),
		/** Add (or replace, by model) entries of the allowlist (the agent's own, else a copy of the global one). */
		threadAllowedAdd: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadModelChoice))),
		/** Remove these models from the allowlist (the kind models stay allowed). */
		threadAllowedRemove: Schema.optionalKey(Schema.mutable(Schema.Array(ModelRef))),
		limits: Schema.optionalKey(Schema.NullOr(AgentLimits)),
		/** Profile id. Its threads restart on it before their next run. */
		profile: Schema.optionalKey(Schema.String),
	}),
}).annotate({ identifier: "AgentUpdateParams" });
export interface AgentUpdateParams extends Schema.Schema.Type<typeof AgentUpdateParams> {}
/**
 * `agent.allowThreadModel`: an agent adds a model to its own thread allowlist (`thread_model_allow`),
 * only when the user asked for that model. The model must be one the agent's profile can run.
 */
export const AgentAllowThreadModelParams = MutableStruct({
	/** Omitted: the calling agent. Another agent's id is refused. */
	agentId: Schema.optionalKey(Schema.String),
	/** "provider/id". */
	model: Schema.String,
	maxThinking: Schema.optionalKey(ThinkingLevel),
	/** The user's words that asked for the model, recorded with the entry. */
	request: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentAllowThreadModelParams" });
export interface AgentAllowThreadModelParams extends Schema.Schema.Type<typeof AgentAllowThreadModelParams> {}

export const AgentAllowThreadModelResult = MutableStruct({
	agent: Agent,
	/** False when the model was already allowed with the same cap. */
	changed: Schema.Boolean,
}).annotate({ identifier: "AgentAllowThreadModelResult" });
export interface AgentAllowThreadModelResult extends Schema.Schema.Type<typeof AgentAllowThreadModelResult> {}

export const AgentUpdateResult = MutableStruct({
	agent: Agent,
	/** Set when helmd created the missing project directory. */
	projectDirCreated: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "AgentUpdateResult" });
export interface AgentUpdateResult extends Schema.Schema.Type<typeof AgentUpdateResult> {}

/**
 * An agent's MCP servers (docs/guide.md "MCP servers per agent"): change its `pi.mcp` (user only;
 * no change fields reads it) and return the merged list its Pi children get: the user's
 * `mcp.json`, then config.json's Helm-wide `pi.mcp`, then the agent's own. Changes apply to each of
 * its threads from its next run (they restart). Publishes `agent.changed` (`updated`) on a change.
 */
export const AgentMcpParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	/** Drop the agent's whole `pi.mcp` first (back to the Helm-wide servers). */
	reset: Schema.optionalKey(Schema.Boolean),
	/** Keep only these servers on (array), or drop the `only` list (null). */
	only: Schema.optionalKey(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))),
	/** Turn these off for the agent. */
	disable: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Turn these on for the agent (also when the user or Helm-wide config turned them off). */
	enable: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Drop the agent's own setting for these (back to inherited). */
	inherit: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Add or replace servers in the agent's own layer (Pi's mcp.json entry shape), e.g. `computer`. */
	add: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
	/** Drop servers the agent's own layer added, and its on/off setting for them. */
	remove: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "AgentMcpParams" });
export interface AgentMcpParams extends Schema.Schema.Type<typeof AgentMcpParams> {}
export const AgentMcpResult = MutableStruct({
	agent: Agent,
	/** The merged list, in the order Pi sees it. */
	servers: Schema.mutable(Schema.Array(EffectiveMcpServer)),
	/** The Pi agent directory the layers start from (the profile's, or `~/.pi/agent`). */
	baseDir: Schema.String,
	/** The generated agent directory its children get; absent when no layer changes anything. */
	agentDir: Schema.optionalKey(Schema.String),
	/** Names a layer refers to that do not exist, an unreadable mcp.json, and the like. */
	warnings: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "AgentMcpResult" });
export interface AgentMcpResult extends Schema.Schema.Type<typeof AgentMcpResult> {}

/**
 * The Helm-wide MCP servers (config.json `pi.mcp`, docs/guide.md "MCP servers per agent"): change
 * that layer (user only; no change fields reads it) and return the list Orchestrator and every agent
 * start from: the user's `mcp.json` with the Helm-wide layer over it. In this result each server's
 * `agent` field is the Helm-wide setting (inherit = as in the user's `mcp.json`), and
 * `overriddenBy` names the agents whose own `pi.mcp` sets it. Changes apply to each thread from
 * its next run (they restart) and to Orchestrator from its next start.
 */
export const SettingsMcpParams = MutableStruct({
	/** Drop the whole Helm-wide `pi.mcp` first. */
	reset: Schema.optionalKey(Schema.Boolean),
	/** Turn these off for every agent. */
	disable: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Turn these on for every agent (also when the user's `mcp.json` turned them off). */
	enable: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** Drop the Helm-wide setting for these (back to the user's `mcp.json`). */
	inherit: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "SettingsMcpParams" });
export interface SettingsMcpParams extends Schema.Schema.Type<typeof SettingsMcpParams> {}
export const SettingsMcpResult = MutableStruct({
	/** The Helm-wide `pi.mcp` as now written (absent: none). */
	mcp: Schema.optionalKey(PiMcpConfig),
	/** The merged list, in the order Pi sees it. */
	servers: Schema.mutable(Schema.Array(EffectiveMcpServer)),
	/** Pi's own agent directory (`~/.pi/agent`) the layer starts from. */
	baseDir: Schema.String,
	warnings: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "SettingsMcpResult" });
export interface SettingsMcpResult extends Schema.Schema.Type<typeof SettingsMcpResult> {}

/**
 * The environment a Pi that the CLI starts itself needs (cli only): `PI_CODING_AGENT_DIR` of the
 * generated agent directory for the agent (its profile and MCP servers), or, without `agentId`,
 * for Orchestrator (the Helm-wide MCP servers). Empty when Pi's own directory serves.
 */
export const PiEnvParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "PiEnvParams" });
export interface PiEnvParams extends Schema.Schema.Type<typeof PiEnvParams> {}
export const PiEnvResult = MutableStruct({
	env: Schema.Record(Schema.String, Schema.mutableKey(Schema.String)),
}).annotate({ identifier: "PiEnvResult" });
export interface PiEnvResult extends Schema.Schema.Type<typeof PiEnvResult> {}

/**
 * Rename an agent (user only): a new display name, and optionally a new alias. The id stays, so
 * its Drive, threads, worktrees, branches and logs are untouched; the old name and alias stay
 * as hidden handles (`Agent.formerAliases`). Publishes `agent.changed` (`updated`, with
 * `renamedFrom`).
 */
export const AgentRenameParams = MutableStruct({
	agentId: Schema.String,
	/** The new display name (unique among agents, case-insensitive). */
	name: Schema.String,
	/** The new alias; `null` or `""` removes it; omitted keeps the current one. */
	alias: Schema.optionalKey(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "AgentRenameParams" });
export interface AgentRenameParams extends Schema.Schema.Type<typeof AgentRenameParams> {}
export const AgentRenameResult = MutableStruct({
	agent: Agent,
	/** False when the name and alias were already these (nothing changed, no event). */
	changed: Schema.Boolean,
}).annotate({ identifier: "AgentRenameResult" });
export interface AgentRenameResult extends Schema.Schema.Type<typeof AgentRenameResult> {}

/** Save an agent's avatar (`agents/<id>/avatar.json`); the Reroll button sends seed + 1. */
export const AgentAvatarSetParams = MutableStruct({
	agentId: Schema.String,
	avatar: AgentAvatar,
}).annotate({ identifier: "AgentAvatarSetParams" });
export interface AgentAvatarSetParams extends Schema.Schema.Type<typeof AgentAvatarSetParams> {}
export const AgentAvatarSetResult = MutableStruct({
	/** The saved avatar, traits as given (absent: derived when drawn). */
	avatar: AgentAvatar,
}).annotate({ identifier: "AgentAvatarSetResult" });
export interface AgentAvatarSetResult extends Schema.Schema.Type<typeof AgentAvatarSetResult> {}

export const AgentArchiveParams = MutableStruct({
	agentId: Schema.String,
}).annotate({ identifier: "AgentArchiveParams" });
export interface AgentArchiveParams extends Schema.Schema.Type<typeof AgentArchiveParams> {}
export const AgentArchiveResult = MutableStruct({
	agent: Agent,
}).annotate({ identifier: "AgentArchiveResult" });
export interface AgentArchiveResult extends Schema.Schema.Type<typeof AgentArchiveResult> {}

export const AgentUnarchiveParams = MutableStruct({
	agentId: Schema.String,
}).annotate({ identifier: "AgentUnarchiveParams" });
export interface AgentUnarchiveParams extends Schema.Schema.Type<typeof AgentUnarchiveParams> {}
export const AgentUnarchiveResult = MutableStruct({
	agent: Agent,
}).annotate({ identifier: "AgentUnarchiveResult" });
export interface AgentUnarchiveResult extends Schema.Schema.Type<typeof AgentUnarchiveResult> {}

export const AgentDeleteParams = MutableStruct({
	agentId: Schema.String,
	/** Also remove the thread worktrees. Default false. */
	removeWorktrees: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "AgentDeleteParams" });
export interface AgentDeleteParams extends Schema.Schema.Type<typeof AgentDeleteParams> {}
export const AgentDeleteResult = MutableStruct({
	deleted: Schema.Literal(true),
	/**
	 * With `removeWorktrees`: worktrees that were kept because git refused to remove them
	 * (uncommitted or untracked work; removal never uses --force). Omitted when none.
	 */
	keptWorktrees: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "AgentDeleteResult" });
export interface AgentDeleteResult extends Schema.Schema.Type<typeof AgentDeleteResult> {}

/** Routing metadata Orchestrator attaches to a routed user message. */
export const RouteInfo = MutableStruct({
	step: RoutingDecisionRecord.fields.step,
	/** Classifier label, e.g. "clef". */
	classifier: Schema.optionalKey(Schema.String),
	probability: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "RouteInfo" });
export interface RouteInfo extends Schema.Schema.Type<typeof RouteInfo> {}

export const AgentSendParams = MutableStruct({
	agentId: Schema.String,
	text: Schema.String,
	/** Default `queue`. */
	mode: Schema.optionalKey(DeliveryMode),
	/**
	 * True when the text is the user's message (the reply then appears in Orchestrator as an answer,
	 * `agent.reply.inReplyToUser`). Default true for `dispatch` and `cli`.
	 */
	fromUser: Schema.optionalKey(Schema.Boolean),
	/**
	 * Correlation id; generated when omitted. Echoed in `agent.message` and `agent.reply`.
	 * helmd delivers a given id at most once per agent (see `AgentSendResult.duplicate`).
	 */
	messageId: Schema.optionalKey(Schema.String),
	route: Schema.optionalKey(RouteInfo),
	/**
	 * Images that go with the text (DESIGN.md "Images"): inline (`{ mimeType, data }`, base64) or
	 * stored before (`{ id, mimeType }`). helmd checks them against `attachments` in config.json,
	 * stores them once under `<HELM_HOME>/attachments/`, and delivers them to the agent's Pi as
	 * image content of the user message. With images, `text` may be empty.
	 */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
}).annotate({ identifier: "AgentSendParams" });
export interface AgentSendParams extends Schema.Schema.Type<typeof AgentSendParams> {}
export const AgentSendResult = MutableStruct({
	agentId: Schema.String,
	threadId: Schema.String,
	messageId: Schema.String,
	delivery: DeliveryOutcome,
	/**
	 * True when helmd had already accepted this `messageId` for this agent (a retry, or the same
	 * request twice at once): nothing was delivered again, and `delivery` is the original outcome
	 * (`waiting` when the original send failed in Pi but the message was kept). Remembered across
	 * helmd restarts for the most recent 2000 ids.
	 */
	duplicate: Schema.optionalKey(Schema.Boolean),
	/** The stored images of the message, when it had any (also in `agent.message`). */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
	/**
	 * Another machine holds the agent: the message was forwarded to it through the state repo (see
	 * `AgentMessageEvent.forwardedTo`); its holder delivers it and the reply comes back as `agent.reply`.
	 */
	forwardedTo: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentSendResult" });
export interface AgentSendResult extends Schema.Schema.Type<typeof AgentSendResult> {}

/**
 * An agent hands something off to another agent (DESIGN.md "Handoffs"). The sender is always the
 * calling agent. helmd writes the file into the receiver's Drive (`handoffs/`), delivers a
 * `[helm] Handoff from …` message (queued while the receiver is busy) and publishes
 * `agent.handoff`. Refused: a handoff to oneself, an unknown or archived receiver.
 */
export const AgentHandoffParams = MutableStruct({
	/** The receiving agent: id, alias, or name (case-insensitive). */
	to: Schema.String,
	/** One line, at most `HANDOFF_TITLE_MAX_CHARS`. */
	title: Schema.String,
	/** A self-contained write-up (Markdown), at most `HANDOFF_BODY_MAX_CHARS`. */
	body: Schema.String,
	/** Sources the receiver can open: file paths, artifact links, history refs. */
	refs: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "AgentHandoffParams" });
export interface AgentHandoffParams extends Schema.Schema.Type<typeof AgentHandoffParams> {}
export const AgentHandoffResult = MutableStruct({
	handoff: Handoff,
	/** How the message reached the receiver (`waiting`: helmd keeps it for its next run). */
	delivery: DeliveryOutcome,
}).annotate({ identifier: "AgentHandoffResult" });
export interface AgentHandoffResult extends Schema.Schema.Type<typeof AgentHandoffResult> {}

/**
 * The user asks one agent to hand something off to another (Orchestrator's `helm_handoff`, `helm
 * handoff`): helmd delivers the request to the source agent as the user's message (a `[helm]`
 * note quoting `about`), and the source writes the handoff with `agent_handoff`. The source has
 * the context in its own conversation, so nobody has to summarise a transcript from outside.
 */
export const AgentHandoffRequestParams = MutableStruct({
	/** The agent that knows: id, alias, or name. */
	from: Schema.String,
	/** The agent that should receive it: id, alias, or name. */
	to: Schema.String,
	/** What to hand off, in the user's words. */
	about: Schema.String,
	/** A title to suggest to the source agent. */
	title: Schema.optionalKey(Schema.String),
	/** Correlation id (the user's message id, so the source's reply answers it); idempotent like `agent.send`. */
	messageId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentHandoffRequestParams" });
export interface AgentHandoffRequestParams extends Schema.Schema.Type<typeof AgentHandoffRequestParams> {}
export const AgentHandoffRequestResult = MutableStruct({
	...AgentSendResult.fields,
	/** The resolved receiving agent. */
	toAgentId: Schema.String,
}).annotate({ identifier: "AgentHandoffRequestResult" });
export interface AgentHandoffRequestResult extends Schema.Schema.Type<typeof AgentHandoffRequestResult> {}

// ---------------------------------------------------------------- threads

export const ThreadStartParams = MutableStruct({
	/** Implied for an agent connection. */
	agentId: Schema.optionalKey(Schema.String),
	/** Required unless `taskId` is given (then the task's title). */
	name: Schema.optionalKey(Schema.String),
	/** The brief. Required unless `taskId` is given (then the task's brief). */
	task: Schema.optionalKey(Schema.String),
	/** Picks the model from the agent's thread model policy. Default `coding` (or the task's kind). Ignored when `model` is set. */
	kind: Schema.optionalKey(ThreadKind),
	model: Schema.optionalKey(ModelRef),
	thinking: Schema.optionalKey(ThinkingLevel),
	/**
	 * Work in a new git worktree on its own branch. Default true when the working directory (`cwd`,
	 * else the agent's projectDir) is inside a git repository, any repository. `false` uses the
	 * directory itself (the user's checkout).
	 */
	worktree: Schema.optionalKey(Schema.Boolean),
	/** A branch or commit of that repository (not starting with "-"). Default: its current branch. */
	baseBranch: Schema.optionalKey(Schema.String),
	/**
	 * Working directory. Inside a git repository (with a worktree): the same place in the
	 * thread's worktree of that repository. Otherwise used as given. Default: the agent's
	 * projectDir (or its place in the worktree; a scratch directory when the agent has no project).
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
	/** The result is something for the user to look at: the task waits for their acceptance before it is done. */
	needsUserAck: Schema.optionalKey(Schema.Boolean),
	/**
	 * The caller's own id for this start. A start of the same agent with an id already used makes no
	 * second thread: it returns the first one (`Thread.startId`).
	 */
	startId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ThreadStartParams" });
export interface ThreadStartParams extends Schema.Schema.Type<typeof ThreadStartParams> {}
export const ThreadStartResult = MutableStruct({
	thread: Thread,
	delivery: DeliveryOutcome,
}).annotate({ identifier: "ThreadStartResult" });
export interface ThreadStartResult extends Schema.Schema.Type<typeof ThreadStartResult> {}

export const ThreadListParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	role: Schema.optionalKey(Schema.Literals(["agent", "thread"])),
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
	/**
	 * Cut each message's text past this many characters (tool output: at least 12000). Default
	 * 4000, which keeps agents' reads small; the app asks for more so it shows whole messages.
	 */
	maxItemChars: Schema.optionalKey(Schema.Finite),
	/** Also return the last reply in full, read from the session file (`Thread.lastReply` is cut). */
	fullReply: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadReadParams" });
export interface ThreadReadParams extends Schema.Schema.Type<typeof ThreadReadParams> {}
export const ThreadReadResult = MutableStruct({
	thread: Thread,
	/** With `fullReply`: the thread's last reply, uncut: its last assistant text, or every answer of its last report when it finished several. */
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
	 * Threads only: run on this model (and/or `thinking`) from the next run on, e.g. to retry a task a
	 * cheaper model got stuck on. Checked against the agent's thread model allowlist.
	 */
	model: Schema.optionalKey(Schema.Union([ModelRef, Schema.String])),
	thinking: Schema.optionalKey(ThinkingLevel),
	/** Default `queue`. */
	mode: Schema.optionalKey(DeliveryMode),
	/** Images that go with the text (as in `agent.send`); not from an agent. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
}).annotate({ identifier: "ThreadSendParams" });
export interface ThreadSendParams extends Schema.Schema.Type<typeof ThreadSendParams> {}
export const ThreadSendResult = MutableStruct({
	threadId: Schema.String,
	delivery: DeliveryOutcome,
}).annotate({ identifier: "ThreadSendResult" });
export interface ThreadSendResult extends Schema.Schema.Type<typeof ThreadSendResult> {}

/**
 * `thread.pause` / `thread.resume`: one thread, or with `all` every thread that runs (pause) or
 * is paused (resume): over all agents for the user, over its own threads for an agent.
 */
export const ThreadPauseParams = MutableStruct({
	threadId: Schema.optionalKey(Schema.String),
	all: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadPauseParams" });
export interface ThreadPauseParams extends Schema.Schema.Type<typeof ThreadPauseParams> {}
export const ThreadPauseResult = MutableStruct({
	/** The threads as they are now: a running one stays `running` (with `pause`) until its step ends. */
	threads: Schema.mutable(Schema.Array(Thread)),
}).annotate({ identifier: "ThreadPauseResult" });
export interface ThreadPauseResult extends Schema.Schema.Type<typeof ThreadPauseResult> {}

/** Send a quiet thread a status check now (the app's Nudge; docs/DESIGN.md "Quiet threads"). */
export const ThreadStatusCheckParams = MutableStruct({
	threadId: Schema.String,
}).annotate({ identifier: "ThreadStatusCheckParams" });
export interface ThreadStatusCheckParams extends Schema.Schema.Type<typeof ThreadStatusCheckParams> {}
export const ThreadStatusCheckResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadStatusCheckResult" });
export interface ThreadStatusCheckResult extends Schema.Schema.Type<typeof ThreadStatusCheckResult> {}

export const ThreadStopParams = MutableStruct({
	threadId: Schema.String,
}).annotate({ identifier: "ThreadStopParams" });
export interface ThreadStopParams extends Schema.Schema.Type<typeof ThreadStopParams> {}
export const ThreadStopResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadStopResult" });
export interface ThreadStopResult extends Schema.Schema.Type<typeof ThreadStopResult> {}

/**
 * End one running shell command (Pi's `bash` tool) of a thread; its run goes on and the model is
 * told who cancelled it. Other tools have no process helmd could end: `InvalidState`.
 */
export const ThreadCancelToolParams = MutableStruct({
	threadId: Schema.String,
	/** The running call. Absent: the thread's only running command (`InvalidState` when several run). */
	toolCallId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ThreadCancelToolParams" });
export interface ThreadCancelToolParams extends Schema.Schema.Type<typeof ThreadCancelToolParams> {}
export const ThreadCancelToolResult = MutableStruct({
	threadId: Schema.String,
	toolCallId: Schema.String,
	/** The command, on one line and shortened. */
	command: Schema.String,
}).annotate({ identifier: "ThreadCancelToolResult" });
export interface ThreadCancelToolResult extends Schema.Schema.Type<typeof ThreadCancelToolResult> {}

/**
 * Run a shell command for a thread in helmd (docs/DESIGN.md "Background commands"): it outlives the
 * turn and helmd, and its result reaches the thread as one `[helm]` message. `InvalidState` at the
 * limits (3 per thread, 12 per machine).
 */
export const BackgroundStartParams = MutableStruct({
	/** Default (and for a thread or agent the only choice): the caller's own thread. */
	threadId: Schema.optionalKey(Schema.String),
	/** Runs with bash in the thread's working directory. */
	command: Schema.String,
	/** Reads after "Waiting on", e.g. "CI for PR #10". */
	waitingOn: Schema.String,
	/** Default `BACKGROUND_DEADLINE_MINUTES`, at most `BACKGROUND_MAX_DEADLINE_MINUTES`. */
	deadlineMinutes: Schema.optionalKey(Schema.Finite),
	/** It must not run twice: when it is killed, the thread is told instead of helmd starting it again. */
	once: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "BackgroundStartParams" });
export interface BackgroundStartParams extends Schema.Schema.Type<typeof BackgroundStartParams> {}
export const BackgroundStartResult = MutableStruct({
	threadId: Schema.String,
	background: ThreadBackground,
}).annotate({ identifier: "BackgroundStartResult" });
export interface BackgroundStartResult extends Schema.Schema.Type<typeof BackgroundStartResult> {}

/** The output so far of a background command, or the end of one that ended recently. */
export const BackgroundReadParams = MutableStruct({
	/** Default: the caller's own thread. */
	threadId: Schema.optionalKey(Schema.String),
	id: Schema.String,
}).annotate({ identifier: "BackgroundReadParams" });
export interface BackgroundReadParams extends Schema.Schema.Type<typeof BackgroundReadParams> {}
export const BackgroundReadResult = MutableStruct({
	threadId: Schema.String,
	id: Schema.String,
	waitingOn: Schema.String,
	command: Schema.String,
	running: Schema.Boolean,
	/** Plain words: "running", "exit 0", "stopped", "deadline passed", "too much output", "lost". */
	status: Schema.String,
	exitCode: Schema.optionalKey(Schema.Finite),
	startedAt: Schema.String,
	/** While it runs. */
	deadlineAt: Schema.optionalKey(Schema.String),
	endedAt: Schema.optionalKey(Schema.String),
	/** The last lines of stdout and stderr together, as plain text. */
	output: Schema.String,
	/** The whole output, on helmd's machine. */
	outputPath: Schema.String,
}).annotate({ identifier: "BackgroundReadResult" });
export interface BackgroundReadResult extends Schema.Schema.Type<typeof BackgroundReadResult> {}

/**
 * End a background command. By its own thread: no message follows. By the user ("Stop waiting") or
 * the thread's agent: the thread gets a `[helm]` message to go on without it.
 */
export const BackgroundStopParams = MutableStruct({
	/** Default: the caller's own thread. */
	threadId: Schema.optionalKey(Schema.String),
	id: Schema.String,
}).annotate({ identifier: "BackgroundStopParams" });
export interface BackgroundStopParams extends Schema.Schema.Type<typeof BackgroundStopParams> {}
export const BackgroundStopResult = MutableStruct({
	threadId: Schema.String,
	id: Schema.String,
	/** False: it had ended already (its result is on its way or delivered). */
	stopped: Schema.Boolean,
}).annotate({ identifier: "BackgroundStopResult" });
export interface BackgroundStopResult extends Schema.Schema.Type<typeof BackgroundStopResult> {}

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
 * `thread.unarchive`: bring an archived thread back as `stopped` (a message starts it again) and
 * its done task back to active. Refused when its worktree is gone or its agent is archived.
 */
export const ThreadUnarchiveParams = MutableStruct({
	threadId: Schema.String,
}).annotate({ identifier: "ThreadUnarchiveParams" });
export interface ThreadUnarchiveParams extends Schema.Schema.Type<typeof ThreadUnarchiveParams> {}
export const ThreadUnarchiveResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadUnarchiveResult" });
export interface ThreadUnarchiveResult extends Schema.Schema.Type<typeof ThreadUnarchiveResult> {}

/**
 * Thread worktrees (WP9). `worktree.list` describes the git worktree of every thread that has
 * one, also of archived threads; `worktree.remove` removes a finished one. Finished: the thread
 * is archived, or it is not running and its branch is merged and its worktree has no changes (it
 * is then archived as part of the removal). The worktree is removed without `--force`, so git
 * refuses one with modified or untracked files; the branch is deleted only when it is merged
 * into the thread's base branch.
 */
export const WorktreeListParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	/** Also list worktrees whose directory no longer exists. Default false. */
	includeRemoved: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "WorktreeListParams" });
export interface WorktreeListParams extends Schema.Schema.Type<typeof WorktreeListParams> {}
export const ThreadWorktree = MutableStruct({
	threadId: Schema.String,
	agentId: Schema.String,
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
}).annotate({ identifier: "ThreadWorktree" });
export interface ThreadWorktree extends Schema.Schema.Type<typeof ThreadWorktree> {}
export const WorktreeListResult = MutableStruct({
	worktrees: Schema.mutable(Schema.Array(ThreadWorktree)),
}).annotate({ identifier: "WorktreeListResult" });
export interface WorktreeListResult extends Schema.Schema.Type<typeof WorktreeListResult> {}
export const WorktreeRemoveParams = MutableStruct({
	threadId: Schema.String,
	/** Delete the branch too when it is merged into its base branch. Default true. */
	deleteMergedBranch: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "WorktreeRemoveParams" });
export interface WorktreeRemoveParams extends Schema.Schema.Type<typeof WorktreeRemoveParams> {}
export const WorktreeRemoveResult = MutableStruct({
	worktree: ThreadWorktree,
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
 * meanwhile (thread reports, `thread_send`) wait with outcome `waiting`.
 */
export const ThreadReleaseParams = MutableStruct({
	threadId: Schema.String,
	/** Shown in `Thread.heldBy`, e.g. "helm open (pid 4242)". */
	heldBy: Schema.String,
	/** Wait for the current run to settle instead of aborting it. Default false. */
	waitForTurn: Schema.optionalKey(Schema.Boolean),
	/**
	 * Return the thread's token (WP7), so the process that opens the session can load the Helm
	 * extension in the thread's role (agent or thread tools). Only the CLI may ask.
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
	 * Environment the interactive Pi needs for the agent's profile (`PI_CODING_AGENT_DIR`; cli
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

// ---------------------------------------------------------------- thread-only

export const ThreadReportParams = MutableStruct({
	/** Implied for a thread connection. */
	threadId: Schema.optionalKey(Schema.String),
	title: Schema.String,
	/** Markdown body. */
	body: Schema.String,
}).annotate({ identifier: "ThreadReportParams" });
export interface ThreadReportParams extends Schema.Schema.Type<typeof ThreadReportParams> {}
export const ThreadReportResult = MutableStruct({
	/** Absolute path of the file written under the Drive's reports/. */
	path: Schema.String,
}).annotate({ identifier: "ThreadReportResult" });
export interface ThreadReportResult extends Schema.Schema.Type<typeof ThreadReportResult> {}

export const ThreadProgressParams = MutableStruct({
	/** Implied for a thread connection. */
	threadId: Schema.optionalKey(Schema.String),
	/** One line, e.g. "first build green". */
	text: Schema.String,
	/** Absolute path of an image file, e.g. a first screenshot. */
	image: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ThreadProgressParams" });
export interface ThreadProgressParams extends Schema.Schema.Type<typeof ThreadProgressParams> {}
export const ThreadProgressResult = MutableStruct({
	progress: ThreadProgress,
}).annotate({ identifier: "ThreadProgressResult" });
export interface ThreadProgressResult extends Schema.Schema.Type<typeof ThreadProgressResult> {}

export const ThreadAskParams = MutableStruct({
	threadId: Schema.optionalKey(Schema.String),
	question: Schema.String,
}).annotate({ identifier: "ThreadAskParams" });
export interface ThreadAskParams extends Schema.Schema.Type<typeof ThreadAskParams> {}
export const ThreadAskResult = MutableStruct({
	thread: Thread,
}).annotate({ identifier: "ThreadAskResult" });
export interface ThreadAskResult extends Schema.Schema.Type<typeof ThreadAskResult> {}

// ---------------------------------------------------------------- digests

export const DigestSetParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	digest: DigestInput,
}).annotate({ identifier: "DigestSetParams" });
export interface DigestSetParams extends Schema.Schema.Type<typeof DigestSetParams> {}
export const DigestSetResult = MutableStruct({
	digest: Digest,
}).annotate({ identifier: "DigestSetResult" });
export interface DigestSetResult extends Schema.Schema.Type<typeof DigestSetResult> {}

export const DigestGetParams = MutableStruct({
	/** Omit for the global roll-up of all active agents. */
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestGetParams" });
export interface DigestGetParams extends Schema.Schema.Type<typeof DigestGetParams> {}
export const DigestGetResult = MutableStruct({
	agents: Schema.mutable(Schema.Array(AgentDigest)),
	/** Rendered Markdown: the agent's DIGEST.md, or the global DIGEST.md. */
	markdown: Schema.String,
}).annotate({ identifier: "DigestGetResult" });
export interface DigestGetResult extends Schema.Schema.Type<typeof DigestGetResult> {}

/**
 * Deliver the answer to an open question (DESIGN.md "Open questions"; the agent's `answer_user`
 * tool): publishes `agent.reply` with `question.status` "answered", which Orchestrator shows under the
 * user's question, and closes it. `messageId` picks the question; omitted, the only open one.
 */
export const AgentAnswerParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	messageId: Schema.optionalKey(Schema.String),
	text: Schema.String,
}).annotate({ identifier: "AgentAnswerParams" });
export interface AgentAnswerParams extends Schema.Schema.Type<typeof AgentAnswerParams> {}
export const AgentAnswerResult = MutableStruct({
	/** The question it answered. */
	messageId: Schema.String,
	/** The user's question, truncated. */
	question: Schema.String,
}).annotate({ identifier: "AgentAnswerResult" });
export interface AgentAnswerResult extends Schema.Schema.Type<typeof AgentAnswerResult> {}

/**
 * Add one item on top of an agent's `done` list without resending the list (the agent's
 * `digest_done` tool: outcomes without a task). An item with the same id or
 * text moves to the top instead of showing twice; the list keeps the newest `DIGEST_DONE_MAX`.
 * `headline`, when given, replaces the headline in the same write. Publishes `digest.changed`.
 */
export const DigestDoneParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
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
	agentId: Schema.optionalKey(Schema.String),
	/** Add an item. */
	add: Schema.optionalKey(DigestItemInput),
	/** With `add`: one of its options merges a branch when the user picks it. Refused when it could not merge now. */
	merge: Schema.optionalKey(MergeOffer),
	/**
	 * Resolve (remove) an item by id. It leaves the list (it never goes to `done`); `drop` records
	 * it as dropped (moot) instead of resolved.
	 */
	resolve: Schema.optionalKey(Schema.String),
	drop: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DigestNeedsYouParams" });
export interface DigestNeedsYouParams extends Schema.Schema.Type<typeof DigestNeedsYouParams> {}
/**
 * Set or remove one of an agent's deployments (`Digest.deployments`): the agent's
 * `deployment` tool, `helm agent links`, the app's agent view. `set` replaces the entry with
 * the same label (or, without a label, the same URL); `remove` takes a label or a URL. Publishes
 * `digest.changed`.
 */
export const DigestDeploymentParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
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
/**
 * Register or stop tracking one of an agent's pull requests (`Digest.pullRequests`): the
 * `pull_request` tool of agents and threads. `set` adds the PR (or updates its thread, task and
 * note), and helmd checks it on GitHub within a minute; `remove` takes its URL or `owner/name#number`.
 * A thread registers on its own agent, with itself as `threadId` by default. `dismiss` (the PR card's
 * "Not now", URL or `owner/name#number`) drops the PR's open needs-you item without telling the
 * agent; it comes back on the PR's next new review activity or transition. Publishes `digest.changed`.
 * Pass exactly one of `set`, `remove` and `dismiss`.
 */
export const DigestPullRequestParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	set: Schema.optionalKey(PullRequestInput),
	remove: Schema.optionalKey(Schema.String),
	dismiss: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestPullRequestParams" });
export interface DigestPullRequestParams extends Schema.Schema.Type<typeof DigestPullRequestParams> {}
export const DigestPullRequestResult = MutableStruct({
	digest: Digest,
	/** The stored entry (`set`). */
	pullRequest: Schema.optionalKey(PullRequest),
	/** Whether `remove` found an entry. */
	removed: Schema.optionalKey(Schema.Boolean),
	/** Whether `dismiss` found an open item. */
	dismissed: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DigestPullRequestResult" });
export interface DigestPullRequestResult extends Schema.Schema.Type<typeof DigestPullRequestResult> {}

export const DigestNeedsYouResult = MutableStruct({
	digest: Digest,
	/** Id of the added item. */
	itemId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestNeedsYouResult" });
export interface DigestNeedsYouResult extends Schema.Schema.Type<typeof DigestNeedsYouResult> {}

/**
 * The user answers one of an agent's needs-you items (Orchestrator's `/needs`, the app's answer
 * panel, `helm answer`). helmd delivers a `[helm]` message to the agent quoting the answer and
 * the item id (as the user's message, so the reply reaches Orchestrator), then records the answer
 * on the item (`DigestItem.answer`) and publishes `digest.changed`. The item stays open until the
 * agent resolves it. Answering again replaces the answer and delivers again.
 */
export const NeedsYouAnswerParams = MutableStruct({
	/** The agent the item belongs to. Optional: helmd finds the item among active agents. */
	agentId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	/** Label of one of the item's `options` (matched case-insensitively). */
	option: Schema.optionalKey(Schema.String),
	/** The user's own words; required unless `option` is given. Refused when the item has `allowText: false`. */
	text: Schema.optionalKey(Schema.String),
	/** Correlation id of the delivery (as in `agent.send`); generated when omitted. */
	messageId: Schema.optionalKey(Schema.String),
	/** Default `queue`. */
	mode: Schema.optionalKey(DeliveryMode),
	/** Images that go with the answer (as in `agent.send`). They do not count as an answer by themselves. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
	/**
	 * Items with a `merge`: the commit the client showed the user (`DigestItem.merge.commit`). helmd
	 * merges only with it; without it (an older client, `helm answer`) the pick goes to the agent.
	 */
	mergeCommit: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NeedsYouAnswerParams" });
export interface NeedsYouAnswerParams extends Schema.Schema.Type<typeof NeedsYouAnswerParams> {}
export const NeedsYouAnswerResult = MutableStruct({
	agentId: Schema.String,
	/** The item with its `answer`. */
	item: DigestItem,
	digest: Digest,
	send: AgentSendResult,
}).annotate({ identifier: "NeedsYouAnswerResult" });
export interface NeedsYouAnswerResult extends Schema.Schema.Type<typeof NeedsYouAnswerResult> {}

/**
 * The user parks an open needs-you item (sets it aside: not resolved, not dropped) or unparks it.
 * Sets or clears `DigestItem.parkedAt` and publishes `digest.changed`; the agent is not messaged.
 * The item stays open and `needsYou.answer` works on it as before. Parking a parked item (or
 * unparking an unparked one) changes nothing.
 */
export const NeedsYouParkParams = MutableStruct({
	/** The agent the item belongs to. Optional: helmd finds the item among active agents. */
	agentId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
}).annotate({ identifier: "NeedsYouParkParams" });
export interface NeedsYouParkParams extends Schema.Schema.Type<typeof NeedsYouParkParams> {}
export const NeedsYouParkResult = MutableStruct({
	agentId: Schema.String,
	item: DigestItem,
	digest: Digest,
}).annotate({ identifier: "NeedsYouParkResult" });
export interface NeedsYouParkResult extends Schema.Schema.Type<typeof NeedsYouParkResult> {}

/**
 * How needs-you items ended (`NeedsYouRecord`), so a card shown earlier can say "resolved" or
 * "no longer needed". Open and answered items are in the digest; this has only items that left
 * the open list. Oldest first.
 */
export const NeedsYouHistoryParams = MutableStruct({
	/** One agent. Omit for every agent (dispatch and CLI roles; an agent gets its own). */
	agentId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NeedsYouHistoryParams" });
export interface NeedsYouHistoryParams extends Schema.Schema.Type<typeof NeedsYouHistoryParams> {}
export const NeedsYouHistoryResult = MutableStruct({
	records: Schema.mutable(Schema.Array(NeedsYouRecord)),
}).annotate({ identifier: "NeedsYouHistoryResult" });
export interface NeedsYouHistoryResult extends Schema.Schema.Type<typeof NeedsYouHistoryResult> {}

// ---------------------------------------------------------------- proposed commands

/**
 * Propose a shell command for the user to run (DESIGN.md "Proposed commands"). helmd adds a
 * needs-you item with `command` to the agent's digest (the proposing thread's agent). Nothing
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
	/** cli only: the thread that proposes (agents and threads always propose as themselves). */
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CommandProposeParams" });
export interface CommandProposeParams extends Schema.Schema.Type<typeof CommandProposeParams> {}
export const CommandProposeResult = MutableStruct({
	agentId: Schema.String,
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
	agentId: Schema.optionalKey(Schema.String),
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
	agentId: Schema.String,
	item: DigestItem,
	command: CommandProposal,
}).annotate({ identifier: "CommandRunResult" });
export interface CommandRunResult extends Schema.Schema.Type<typeof CommandRunResult> {}

/**
 * The run of `command.run` could not start (the terminal would not open): the item is open
 * again, and the proposer is not told. `error` is logged with the event.
 */
export const CommandCancelParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CommandCancelParams" });
export interface CommandCancelParams extends Schema.Schema.Type<typeof CommandCancelParams> {}
export const CommandCancelResult = MutableStruct({
	agentId: Schema.String,
	item: DigestItem,
}).annotate({ identifier: "CommandCancelResult" });
export interface CommandCancelResult extends Schema.Schema.Type<typeof CommandCancelResult> {}

/** The user declined a proposed command: the proposer gets a `[helm]` note, the item is dropped. */
export const CommandDeclineParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	itemId: Schema.String,
	/** The user's reason, passed on. */
	text: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CommandDeclineParams" });
export interface CommandDeclineParams extends Schema.Schema.Type<typeof CommandDeclineParams> {}
export const CommandDeclineResult = MutableStruct({
	agentId: Schema.String,
	command: CommandProposal,
	digest: Digest,
}).annotate({ identifier: "CommandDeclineResult" });
export interface CommandDeclineResult extends Schema.Schema.Type<typeof CommandDeclineResult> {}

// ---------------------------------------------------------------- schedules

export const ScheduleSetParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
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
	agentId: Schema.optionalKey(Schema.String),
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
	/** Only events about this agent (events without a agentId still pass). */
	agentId: Schema.optionalKey(Schema.String),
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
	/** The routed message being corrected. Default: the newest decision with an agent target. */
	messageId: Schema.optionalKey(Schema.String),
	toAgentId: Schema.String,
	/** Also deliver the message to `toAgentId`. Default true. */
	resend: Schema.optionalKey(Schema.Boolean),
	/**
	 * Which part of a split message moves (1-based, `RoutingDecisionRecord.part`). Omitted: the
	 * newest decision of the message, as before. The part is framed again for its new agent.
	 */
	part: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "RoutingCorrectParams" });
export interface RoutingCorrectParams extends Schema.Schema.Type<typeof RoutingCorrectParams> {}
export const RoutingCorrectResult = MutableStruct({
	record: RoutingCorrectionRecord,
	/** Set when the message was resent. */
	send: Schema.optionalKey(AgentSendResult),
	/** The delivery mode of the resend: the original decision's mode (default `queue`). Set with `send`. */
	mode: Schema.optionalKey(DeliveryMode),
	/**
	 * Set when the agent the message was taken from (`record.fromAgentId`) was told, with a
	 * `[helm]` steer, that the message was not for it. False when that could not be delivered.
	 */
	fromNotified: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "RoutingCorrectResult" });
export interface RoutingCorrectResult extends Schema.Schema.Type<typeof RoutingCorrectResult> {}

/**
 * helmd's one-call router (docs/proposals/dispatch-routing.md, phase 1): one model call with no
 * tools and no session picks the agent for a message that names none; in "shadow" and "direct",
 * `unclear`, an error or a timeout fall back to the agent the user last wrote to within
 * `router.stickyMinutes` (never in "hybrid"). helmd
 * appends a `RoutingSuggestionRecord` for every call. It never sends the message: the caller does.
 */
export const RoutingSuggestParams = MutableStruct({
	/** The router's id of the user message (as later passed to `agent.send`). */
	messageId: Schema.String,
	/** The message without directives. */
	text: Schema.String,
	/** The message carries images (the model is told, it does not see them). */
	hasImages: Schema.optionalKey(Schema.Boolean),
	/**
	 * Written into the record. Default: `router.mode` when that is "shadow", "direct" or "hybrid",
	 * else "shadow". Only "shadow" and "direct" fall back to the sticky agent.
	 */
	mode: Schema.optionalKey(Schema.Literals(["shadow", "direct", "hybrid"])),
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
	"agent.create": Schema.Struct({
		params: AgentCreateParams,
		result: AgentCreateResult,
	}),
	"agent.list": Schema.Struct({
		params: AgentListParams,
		result: AgentListResult,
	}),
	"agent.get": Schema.Struct({
		params: AgentGetParams,
		result: AgentGetResult,
	}),
	"agent.update": Schema.Struct({
		params: AgentUpdateParams,
		result: AgentUpdateResult,
	}),
	"agent.allowThreadModel": Schema.Struct({
		params: AgentAllowThreadModelParams,
		result: AgentAllowThreadModelResult,
	}),
	"agent.rename": Schema.Struct({
		params: AgentRenameParams,
		result: AgentRenameResult,
	}),
	"agent.avatar.set": Schema.Struct({
		params: AgentAvatarSetParams,
		result: AgentAvatarSetResult,
	}),
	"agent.mcp": Schema.Struct({
		params: AgentMcpParams,
		result: AgentMcpResult,
	}),
	"settings.mcp": Schema.Struct({
		params: SettingsMcpParams,
		result: SettingsMcpResult,
	}),
	"pi.env": Schema.Struct({
		params: PiEnvParams,
		result: PiEnvResult,
	}),
	"agent.archive": Schema.Struct({
		params: AgentArchiveParams,
		result: AgentArchiveResult,
	}),
	"agent.unarchive": Schema.Struct({
		params: AgentUnarchiveParams,
		result: AgentUnarchiveResult,
	}),
	"agent.delete": Schema.Struct({
		params: AgentDeleteParams,
		result: AgentDeleteResult,
	}),
	"agent.send": Schema.Struct({
		params: AgentSendParams,
		result: AgentSendResult,
	}),
	"agent.handoff": Schema.Struct({
		params: AgentHandoffParams,
		result: AgentHandoffResult,
	}),
	"agent.handoffRequest": Schema.Struct({
		params: AgentHandoffRequestParams,
		result: AgentHandoffRequestResult,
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
	"thread.statusCheck": Schema.Struct({
		params: ThreadStatusCheckParams,
		result: ThreadStatusCheckResult,
	}),
	"thread.stop": Schema.Struct({
		params: ThreadStopParams,
		result: ThreadStopResult,
	}),
	"thread.cancelTool": Schema.Struct({
		params: ThreadCancelToolParams,
		result: ThreadCancelToolResult,
	}),
	"background.start": Schema.Struct({
		params: BackgroundStartParams,
		result: BackgroundStartResult,
	}),
	"background.read": Schema.Struct({
		params: BackgroundReadParams,
		result: BackgroundReadResult,
	}),
	"background.stop": Schema.Struct({
		params: BackgroundStopParams,
		result: BackgroundStopResult,
	}),
	"thread.pause": Schema.Struct({
		params: ThreadPauseParams,
		result: ThreadPauseResult,
	}),
	"thread.resume": Schema.Struct({
		params: ThreadPauseParams,
		result: ThreadPauseResult,
	}),
	"thread.archive": Schema.Struct({
		params: ThreadArchiveParams,
		result: ThreadArchiveResult,
	}),
	"thread.unarchive": Schema.Struct({
		params: ThreadUnarchiveParams,
		result: ThreadUnarchiveResult,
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
	"thread.report": Schema.Struct({
		params: ThreadReportParams,
		result: ThreadReportResult,
	}),
	"thread.progress": Schema.Struct({
		params: ThreadProgressParams,
		result: ThreadProgressResult,
	}),
	"thread.ask": Schema.Struct({
		params: ThreadAskParams,
		result: ThreadAskResult,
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
	"agent.answer": Schema.Struct({
		params: AgentAnswerParams,
		result: AgentAnswerResult,
	}),
	"digest.done": Schema.Struct({
		params: DigestDoneParams,
		result: DigestDoneResult,
	}),
	"digest.deployment": Schema.Struct({
		params: DigestDeploymentParams,
		result: DigestDeploymentResult,
	}),
	"digest.pullRequest": Schema.Struct({
		params: DigestPullRequestParams,
		result: DigestPullRequestResult,
	}),
	"needsYou.answer": Schema.Struct({
		params: NeedsYouAnswerParams,
		result: NeedsYouAnswerResult,
	}),
	"needsYou.park": Schema.Struct({
		params: NeedsYouParkParams,
		result: NeedsYouParkResult,
	}),
	"needsYou.unpark": Schema.Struct({
		params: NeedsYouParkParams,
		result: NeedsYouParkResult,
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
	"elicitation.open": Schema.Struct({
		params: ElicitationOpenParams,
		result: ElicitationOpenResult,
	}),
	"elicitation.close": Schema.Struct({
		params: ElicitationCloseParams,
		result: ElicitationCloseResult,
	}),
	"computer.acquire": Schema.Struct({
		params: ComputerAcquireParams,
		result: ComputerAcquireResult,
	}),
	"computer.release": Schema.Struct({
		params: ComputerReleaseParams,
		result: ComputerReleaseResult,
	}),
	"computer.stop": Schema.Struct({
		params: ComputerStopParams,
		result: ComputerStopResult,
	}),
	"computer.status": Schema.Struct({
		params: ComputerStatusParams,
		result: ComputerStatusResult,
	}),
	"computer.enable": Schema.Struct({
		params: ComputerEnableParams,
		result: ComputerEnableResult,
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
	"dispatch.seen": Schema.Struct({
		params: DispatchSeenParams,
		result: DispatchSeenResult,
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
	"settings.setApp": Schema.Struct({
		params: SettingsSetAppParams,
		result: SettingsGetResult,
	}),
	"settings.setModels": Schema.Struct({
		params: SettingsSetModelsParams,
		result: SettingsGetResult,
	}),
	"settings.importSound": Schema.Struct({
		params: SettingsImportSoundParams,
		result: SettingsGetResult,
	}),
	"settings.renameSound": Schema.Struct({
		params: SettingsRenameSoundParams,
		result: SettingsGetResult,
	}),
	"settings.deleteSound": Schema.Struct({
		params: SettingsDeleteSoundParams,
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
	"profile.retry": Schema.Struct({
		params: ProfileRetryParams,
		result: ProfileRetryResult,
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
	"machine.get": Schema.Struct({
		params: MachineGetParams,
		result: MachineGetResult,
	}),
	"transfer.send": Schema.Struct({ params: TransferSendParams, result: TransferSendResult }),
	"transfer.list": Schema.Struct({ params: TransferListParams, result: TransferListResult }),
	"transfer.accept": Schema.Struct({ params: TransferAcceptParams, result: TransferAcceptResult }),
	"transfer.reject": Schema.Struct({ params: TransferRejectParams, result: TransferRejectResult }),
	"transfer.fetch": Schema.Struct({ params: TransferFetchParams, result: TransferFetchResult }),
	"update.status": Schema.Struct({ params: UpdateStatusParams, result: UpdateStatus }),
	"update.run": Schema.Struct({ params: UpdateRunParams, result: UpdateStatus }),
	"update.set": Schema.Struct({ params: UpdateSetParams, result: UpdateStatus }),
	"lease.status": Schema.Struct({ params: LeaseStatusParams, result: LeaseStatusResult }),
	"lease.acquire": Schema.Struct({ params: LeaseAcquireParams, result: LeaseAcquireResult }),
	"lease.claim": Schema.Struct({ params: LeaseClaimParams, result: LeaseClaimResult }),
	"lease.release": Schema.Struct({ params: LeaseReleaseParams, result: LeaseReleaseResult }),
	"lease.heartbeat": Schema.Struct({ params: LeaseHeartbeatParams, result: LeaseHeartbeatResult }),
	"handover.release": Schema.Struct({ params: HandoverReleaseParams, result: HandoverReleaseResult }),
	"handover.acquire": Schema.Struct({ params: HandoverAcquireParams, result: HandoverAcquireResult }),
	"secrets.status": Schema.Struct({ params: SecretsStatusParams, result: SecretsStatusResult }),
	"secrets.list": Schema.Struct({ params: SecretsListParams, result: SecretsListResult }),
	"secrets.resolve": Schema.Struct({ params: SecretsResolveParams, result: SecretsResolveResult }),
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
	"task.accept": Schema.Struct({
		params: TaskAcceptParams,
		result: TaskUpdateResult,
	}),
	"task.requestChanges": Schema.Struct({
		params: TaskRequestChangesParams,
		result: TaskUpdateResult,
	}),
	"task.reopen": Schema.Struct({
		params: TaskReopenParams,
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
	"video.ensureCorte": Schema.Struct({
		params: VideoEnsureCorteParams,
		result: VideoEnsureCorteResult,
	}),
	"video.addVoice": Schema.Struct({
		params: VideoAddVoiceParams,
		result: VideoAddVoiceResult,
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
	"artifact.resolveLink": Schema.Struct({
		params: ArtifactResolveLinkParams,
		result: ArtifactResolveLinkResult,
	}),
	"review.get": Schema.Struct({
		params: ReviewGetParams,
		result: ReviewGetResult,
	}),
	"review.skeleton": Schema.Struct({
		params: ReviewSkeletonParams,
		result: ReviewSkeletonResult,
	}),
	"review.submitGuide": Schema.Struct({
		params: ReviewSubmitGuideParams,
		result: ReviewSubmitGuideResult,
	}),
	"review.state": Schema.Struct({
		params: ReviewStateParams,
		result: ReviewStateResult,
	}),
	"review.setState": Schema.Struct({
		params: ReviewSetStateParams,
		result: ReviewSetStateResult,
	}),
	"review.reply": Schema.Struct({
		params: ReviewReplyParams,
		result: ReviewReplyResult,
	}),
	"review.followUp": Schema.Struct({
		params: ReviewFollowUpParams,
		result: ReviewFollowUpResult,
	}),
	"review.ask": Schema.Struct({
		params: ReviewAskParams,
		result: ReviewAskResult,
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
const USER_AGENT: readonly HelmRole[] = ["dispatch", "cli", "agent"];
const ALL: readonly HelmRole[] = ["dispatch", "cli", "agent", "thread"];

/**
 * Which roles may call each method. The server rejects other roles with `Forbidden` before the
 * handler runs. `hello` is callable before identification; every other method requires it.
 */
export const METHOD_ROLES: { readonly [M in HelmMethod]: readonly HelmRole[] } = {
	hello: ALL,
	status: ALL,
	"config.get": ALL,
	shutdown: USER,

	"agent.create": USER_AGENT,
	// An agent only, on its own allowlist (the handler checks); the user uses agent.update.
	"agent.allowThreadModel": ["agent"],
	"agent.list": USER_AGENT,
	// A thread may read only its own agent (the handler scopes it); the thread module reads it each run.
	"agent.get": ALL,
	// An agent may change only its own purpose (the handler refuses any other field).
	"agent.update": USER_AGENT,
	// The user changes an agent's MCP servers, never the agent itself (self-escalation).
	"agent.mcp": USER,
	"settings.mcp": USER,
	"pi.env": ["cli"],
	"agent.rename": USER,
	"agent.avatar.set": USER,
	"agent.archive": USER,
	"agent.unarchive": USER,
	"agent.delete": USER,
	"agent.send": USER,
	// Agents hand off as themselves only; the user asks the source agent to (handoffRequest).
	"agent.handoff": ["agent"],
	"agent.handoffRequest": USER,

	"thread.start": USER_AGENT,
	"thread.list": USER_AGENT,
	"thread.get": ALL,
	"thread.read": USER_AGENT,
	"thread.send": USER_AGENT,
	"thread.stop": USER_AGENT,
	"thread.cancelTool": USER_AGENT,
	// A thread or agent runs commands for its own thread only (the handler checks).
	"background.start": ["agent", "thread"],
	"background.read": ALL,
	"background.stop": ALL,
	"thread.statusCheck": USER,
	"thread.pause": USER_AGENT,
	"thread.resume": USER_AGENT,
	"thread.archive": USER_AGENT,
	"thread.unarchive": USER_AGENT,
	"thread.release": USER,
	"thread.reclaim": USER,
	"worktree.list": USER,
	"worktree.remove": USER,

	"thread.report": ["thread"],
	"thread.progress": ["thread"],
	"thread.ask": ["thread"],

	"digest.set": USER_AGENT,
	"digest.get": ALL,
	"digest.needsYou": USER_AGENT,
	"digest.done": USER_AGENT,
	// Only an agent answers its own open questions.
	"agent.answer": ["agent"],
	"digest.deployment": USER_AGENT,
	// A thread registers the PRs it opens on its own agent (the handler scopes it).
	"digest.pullRequest": ALL,
	// Only the user answers what an agent asked the user.
	"needsYou.answer": USER,
	"needsYou.park": USER,
	"needsYou.unpark": USER,
	"needsYou.history": USER_AGENT,
	// Proposed commands (DESIGN.md "Proposed commands"): agents propose; only the user's own
	// clients run or decline. Run is the app's (it opens the terminal), never Orchestrator's: Orchestrator
	// hosts a model, and nothing may run without the user's click.
	"command.propose": ["cli", "agent", "thread"],
	"command.run": ["cli"],
	"command.cancel": ["cli"],
	"command.decline": USER,
	// MCP elicitation (DESIGN.md "Elicitation"): the waiting thread's own MCP transport opens and
	// closes the item; the user answers through needsYou.answer.
	"elicitation.open": ["agent", "thread"],
	"elicitation.close": ["agent", "thread"],
	// Computer use (DESIGN.md "Computer use"): a thread's gate asks for and gives back the screen
	// lease; only the user stops it or enables the `computer` server for an agent.
	"computer.acquire": ["thread", "agent"],
	"computer.release": ["thread", "agent"],
	"computer.stop": USER,
	"computer.status": ALL,
	"computer.enable": USER,

	"schedule.set": USER_AGENT,
	"schedule.list": USER_AGENT,
	"schedule.cancel": USER_AGENT,

	"events.subscribe": ALL,
	"events.unsubscribe": ALL,

	"routing.log": ["dispatch"],
	"routing.correct": USER,
	"routing.recent": USER,
	"routing.suggest": ["dispatch"],

	// The Orchestrator host (WP10): clients without a terminal (the Helm app) talk to the hosted Orchestrator.
	// Not the Orchestrator role: the hosted Orchestrator must not drive itself.
	"dispatch.state": ["cli"],
	"dispatch.open": ["cli"],
	"dispatch.send": ["cli"],
	"dispatch.read": ["cli"],
	"dispatch.abort": ["cli"],
	"dispatch.respond": ["cli"],
	"dispatch.new": ["cli"],
	"dispatch.stop": ["cli"],
	"dispatch.seen": ["cli"],
	"dispatch.subscribe": ["cli"],
	"dispatch.unsubscribe": ["cli"],

	// Classifier credentials (the Helm app's Settings). Never agents or threads: agents must not
	// read or change the user's provider credentials. Orchestrator may read the set/unset flags.
	"settings.get": USER,
	"settings.setCredentials": ["cli"],
	"settings.setProjectsRoot": ["cli"],
	"settings.setApp": ["cli"],
	"settings.setModels": ["cli"],
	"settings.importSound": ["cli"],
	"settings.renameSound": ["cli"],
	"settings.deleteSound": ["cli"],

	// Profiles (whose credentials an agent uses). Never agents or threads: agents must not read or
	// change the user's credentials, or move themselves to another account. Orchestrator reads the
	// list (names and descriptions, no secrets) to choose a new agent's profile. Changes come
	// from the user's own tools only: the CLI and the Helm app.
	"profile.list": USER_AGENT,
	"profile.create": ["cli"],
	"profile.update": ["cli"],
	"profile.delete": ["cli"],
	"profile.setDefault": ["cli"],
	"profile.setCredentials": ["cli"],
	"profile.login": ["cli"],
	"profile.retry": ["cli"],

	// Restart helmd on new code (live reload, `helm daemon restart`).
	"daemon.restart": USER,
	// Auto-update (`helm update`, the app's Settings): the user's own tools.
	"update.status": USER,
	"update.run": USER,
	"update.set": ["cli"],
	// Live activity of running threads (Orchestrator's activity widget, the app's strip). The user's
	// views only: agents read their threads with thread_read.
	"activity.get": USER,
	"activity.subscribe": USER,
	"activity.unsubscribe": USER,
	// Spend analysis (the app's Costs view, `helm costs`, Orchestrator's /costs). The user's views only.
	// This machine's identity (portable agents).
	"machine.get": ALL,
	// Machine-to-machine transfer (DESIGN.md "Machine-to-machine transfer"): the user's, from the CLI and the app.
	"transfer.send": USER,
	"transfer.list": USER,
	"transfer.accept": USER,
	"transfer.reject": USER,
	"transfer.fetch": USER,
	// Agent leases (portable agents): which machine runs each agent. Moving one is the user's call.
	"lease.status": USER_AGENT,
	"lease.acquire": USER,
	"lease.claim": USER,
	"lease.release": USER,
	"lease.heartbeat": USER,
	"handover.release": USER,
	"handover.acquire": USER,
	// Secret providers (`helm secrets`, the app's Settings). Values never leave helmd.
	"secrets.status": USER,
	"secrets.list": USER,
	"secrets.resolve": USER,
	"usage.summary": USER,
	// Subscription allowance left (Claude and ChatGPT 5-hour and weekly windows). The user's views only.
	"usage.limits": USER,
	// The models an agent's profile can use (Pi's registry), for the app's model dropdowns.
	"models.list": USER,
	// Searchable history (docs/design/history.md). Handlers scope it: threads to their own agent,
	// agents to their own by default and others read-only, the user's views to every agent.
	"history.search": ALL,
	"history.read": ALL,
	"history.stats": USER,
	"history.rebuild": USER,
	// An agent's rolling summary of recent work (the app's agent pane, `helm agent recent`,
	// Orchestrator's /recent). The user's views, and the agent itself (its own only: memory after a
	// compaction). Never threads.
	"work.recent": USER_AGENT,
	"work.summarize": USER_AGENT,
	// Tasks (docs/design/tasks.md): an agent plans and updates its own; the user reads all and may
	// cancel or edit. Never threads.
	"task.plan": USER_AGENT,
	"task.update": USER_AGENT,
	// Accepting, asking for changes on and reopening a task are the user's (docs/design/tasks.md).
	"task.accept": USER,
	"task.requestChanges": USER,
	"task.reopen": USER,
	"task.list": USER_AGENT,
	"task.get": USER_AGENT,
	// Any Pi process whose model call failed on the network (Orchestrator first of all).
	"network.report": ALL,
	// The user's retry button (the app, the CLI, Orchestrator).
	"network.retry": USER,

	// Artifacts and output files (DESIGN.md "Artifacts"). Agents publish and declare files for
	// their own agent (handlers scope it); everyone reads within their own agent.
	"artifact.publish": ["cli", "agent", "thread"],
	// The corte toolchain for video artifacts (`artifact_publish` with `film`, `helm doctor --fix`).
	"video.ensureCorte": ["cli", "agent", "thread"],
	// A narration voice (`helm video voice add`): the user's, from the CLI only.
	"video.addVoice": ["cli"],
	"artifact.list": ALL,
	"artifact.get": ALL,
	// The user's comments on an artifact, sent to the thread that published it. The user's views only.
	"artifact.comments": USER,
	"artifact.saveComment": USER,
	"artifact.deleteComment": USER,
	"artifact.sendComments": USER,
	// Decision blocks: everyone reads the answers within their own agent; the user answers.
	"artifact.decisions": ALL,
	"artifact.decide": USER,
	// The user cancels a plan's open decisions (the publisher is told), or reopens them.
	"artifact.cancelDecisions": USER,
	"artifact.reopenDecisions": USER,
	// The user's follow-up on a question; an agent's answer to one (its own agent's artifacts).
	"artifact.followUp": USER,
	"artifact.reply": ["cli", "agent", "thread"],
	// The user accepts (a draft comment) or dismisses the change an answer proposes.
	"artifact.resolveProposal": USER,
	// A relative link in a markdown artifact, resolved to a file or folder for the user to open.
	"artifact.resolveLink": USER,
	"output.add": ["cli", "agent", "thread"],
	"output.list": ALL,

	// Guided review (src/daemon/review): everyone reads within their own agent (a thread only its
	// own review); a thread submits the guide for its own branch; the user marks and decides.
	"review.get": ALL,
	"review.skeleton": ALL,
	"review.submitGuide": ["cli", "thread"],
	"review.state": ALL,
	"review.setState": USER,
	// The thread answers the user's review comments (a question) on its own review.
	"review.reply": ["cli", "agent", "thread"],
	// The user follows up on a review comment the thread answered.
	"review.followUp": USER,
	// The user asks the thread a question on its review now, without a verdict.
	"review.ask": USER,
};

export const HELM_METHODS = Object.keys(METHOD_ROLES) as HelmMethod[];

export function isHelmMethod(value: string): value is HelmMethod {
	return Object.hasOwn(METHOD_ROLES, value);
}

/**
 * Method-name prefixes from before Orchestrator was renamed (it was "the bridge"): helmd answers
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
