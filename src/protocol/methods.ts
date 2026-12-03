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

import type {
	ActivityGetParams,
	ActivityGetResult,
	ActivitySubscribeParams,
	ActivitySubscribeResult,
	ActivityUnsubscribeParams,
	ActivityUnsubscribeResult,
} from "./activity.ts";
import type {
	ArtifactCommentsParams,
	ArtifactCommentsResult,
	ArtifactDeleteCommentParams,
	ArtifactDeleteCommentResult,
	ArtifactGetParams,
	ArtifactGetResult,
	ArtifactListParams,
	ArtifactListResult,
	ArtifactPublishParams,
	ArtifactPublishResult,
	ArtifactSaveCommentParams,
	ArtifactSaveCommentResult,
	ArtifactSendCommentsParams,
	ArtifactSendCommentsResult,
	OutputAddParams,
	OutputAddResult,
	OutputListParams,
	OutputListResult,
} from "./artifacts.ts";
import type { ImageAttachment, ImageRef } from "./attachments.ts";
import type {
	CharterChoiceBy,
	CharterCreateParams,
	CharterCreateResult,
	CharterDeleteParams,
	CharterDeleteResult,
	CharterListParams,
	CharterListResult,
	CharterLoginParams,
	CharterLoginResult,
	CharterSetCredentialsParams,
	CharterSetCredentialsResult,
	CharterSetDefaultParams,
	CharterSetDefaultResult,
	CharterUpdateParams,
	CharterUpdateResult,
} from "./charters.ts";
import type { HelmConfig, RestartMode } from "./config.ts";
import type { AllowedCrewModel, CrewModelChoice } from "./crew-models.ts";
import type {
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
import type { HelmEvent, HelmEventType } from "./events.ts";
import type {
	HistoryReadParams,
	HistoryReadResult,
	HistoryRebuildParams,
	HistoryRebuildResult,
	HistorySearchParams,
	HistorySearchResult,
	HistoryStatsParams,
	HistoryStatsResult,
} from "./history.ts";
import type {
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
import type { NetworkStatus } from "./network.ts";
import type {
	SettingsGetParams,
	SettingsGetResult,
	SettingsSetCredentialsParams,
	SettingsSetCredentialsResult,
	SettingsSetProjectsRootParams,
} from "./settings.ts";
import type {
	TaskGetParams,
	TaskGetResult,
	TaskListParams,
	TaskListResult,
	TaskPlanParams,
	TaskPlanResult,
	TaskUpdateParams,
	TaskUpdateResult,
} from "./tasks.ts";
import type { UsageLimitsParams, UsageLimitsResult, UsageSummaryParams, UsageSummaryResult } from "./usage.ts";
import type { WorkRecentParams, WorkRecentResult, WorkSummarizeParams, WorkSummarizeResult } from "./work.ts";

/** Bump when a change would break an older client. `hello` rejects a mismatch. */
export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------- hello / status / config

export interface HelloParams {
	/** Also accepted: a legacy name from `LEGACY_ROLE_ALIASES` (`bridge`), as the role it stands for. */
	role: HelmRole | LegacyHelmRole;
	protocolVersion: number;
	/** Required for `captain` and `crew`: the thread the child runs. */
	threadId?: string;
	/** Required for `captain` and `crew`: `HELM_TOKEN` from the child's environment. */
	token?: string;
	/** Free-form client description for logs, e.g. { name: "helm-extension", version, pid }. */
	client?: { name: string; version?: string; pid?: number };
}

export interface HelloResult {
	protocolVersion: number;
	daemon: DaemonInfo;
	connectionId: string;
	role: HelmRole;
	/** For `captain` and `crew` connections: who this child is. */
	self?: { thread: Thread; captain: Captain; drivePath: string };
}

export interface DaemonInfo {
	pid: number;
	version: string;
	startedAt: string;
	home: string;
	socket: string;
	/** A restart waiting for helmd to be idle (`daemon.restart { whenIdle }`, live reload). */
	pendingRestart?: PendingRestart;
	/** Live reload: the checkout and commit helmd follows, when it is on (docs/guide.md "Live reload"). */
	liveReload?: { checkout: string; branch: string; commit?: string };
	/** The network as helmd's connectivity monitor sees it (docs/DESIGN.md "Offline"). Absent from older helmd. */
	network?: NetworkStatus;
}

/**
 * A restart helmd was asked for and has not done yet (`daemon.restart`, live reload). Timeline
 * (docs/DESIGN.md "Restart"): `scheduled` (until `at`) → `waiting` (mode `idle`) or `draining`
 * (mode `drain`, until `deadline`) → `pausing` (draining past the deadline: running turns stop at a
 * tool boundary) → helmd restarts.
 */
export interface PendingRestart {
	reason: string;
	/** ISO 8601: when the restart was asked for. */
	since: string;
	/** What runs right now (thread ids, "dispatch"); empty when the quiet period is counting down. */
	waitingFor: string[];
	/**
	 * `idle`: wait until nothing has run for `dev.quietSeconds`, however long that takes. `drain`: start
	 * no new turns (messages wait on disk), let running ones finish until `deadline`, then pause the
	 * rest; paused threads resume after the restart. Absent from a helmd before drain: `idle`.
	 */
	mode?: RestartMode;
	/** Absent from a helmd before drain: `waiting`. */
	phase?: "scheduled" | "waiting" | "draining" | "pausing";
	/** ISO 8601: a scheduled restart (`at`) begins then. */
	at?: string;
	/** ISO 8601, mode `drain`: when threads still running are paused. Set once draining begins. */
	deadline?: string;
}

export interface DaemonRestartParams {
	/** Wait until no thread turn runs (and nothing has for `dev.quietSeconds`). Default false: restart now, interrupting running turns. */
	whenIdle?: boolean;
	/**
	 * Drain: start no new turns (messages wait on disk and are delivered after the restart), let
	 * running turns finish for `graceMinutes`, then pause the rest at a tool boundary; they resume
	 * on the new helmd. Wins over `whenIdle`.
	 */
	drain?: boolean;
	/** ISO 8601: begin the restart then instead of now (with `drain`, or `whenIdle`; neither means `drain`). Survives a helmd crash. */
	at?: string;
	/** Drain grace period; default `daemon.restartGraceMinutes`. */
	graceMinutes?: number;
	/** Cancel a pending restart instead. */
	cancel?: boolean;
	reason?: string;
}
export interface DaemonRestartResult {
	/** helmd restarts now (it answers first). */
	restarting: boolean;
	/** A restart waits (scheduled, for idle, or draining: `pendingRestart` in `status.daemon`). */
	pending?: PendingRestart;
	/** `cancel`: whether a pending restart was cancelled. */
	cancelled?: boolean;
}

export interface StatusParams {
	/** Include archived captains in `captains`. Default false. */
	includeArchived?: boolean;
}

export interface StatusResult {
	daemon: DaemonInfo & { uptimeSeconds: number };
	/** Seq of the newest event in the log (0 when empty). */
	headSeq: number;
	/** Seq of the oldest event still in the log (see `EventsSubscribeResult.oldestSeq`). */
	oldestSeq?: number;
	counts: {
		captains: number;
		threads: number;
		running: number;
		needsInput: number;
		/** Turns waiting for a slot under `limits.maxRunningThreads`. */
		waiting: number;
		/** Live Pi child processes. */
		processes: number;
	};
	/** Usage summed over all threads (archived included), for cost guardrails and `helm status`. */
	usage: ThreadUsage;
	/** Per captain roll-up, needs-you first (same order as the global DIGEST.md). */
	captains: CaptainDigest[];
}

/**
 * `network.report`: a client's model call failed with what looks like a network error
 * (`isNetworkError`). helmd checks the network now (instead of on its own backoff) and returns
 * what it found; while offline it keeps checking and publishes `network.changed` when it is back.
 */
export interface NetworkReportParams {
	/** The error text, one line. */
	error: string;
}
export interface NetworkReportResult {
	network: NetworkStatus;
}

export type ConfigGetParams = Record<string, never>;
export interface ConfigGetResult {
	config: HelmConfig;
	/** Absolute path of config.json (may not exist). */
	path: string;
	warnings: string[];
}

export interface ShutdownParams {
	/**
	 * Do not wait for orderly child stops beyond a short deadline: each Pi child gets about 1 s
	 * after stdin closes (instead of 5 s) before it is signalled. Default false. Either way
	 * running turns are cut short and marked `interrupted` on the next start.
	 */
	force?: boolean;
}
export interface ShutdownResult {
	ok: true;
}

// ---------------------------------------------------------------- captains

export interface CaptainCreateParams {
	name: string;
	purpose: string;
	/** Slug; derived from `name` when omitted. */
	id?: string;
	alias?: string;
	projectDir?: string;
	model?: ModelRef;
	thinking?: ThinkingLevel;
	crewModels?: Partial<CrewModelPolicy>;
	limits?: CaptainLimits;
	/**
	 * Charter id (`charter.list`). Default: the default charter. `charterChoice` says how the
	 * caller chose it (Dispatch's classifier); helmd records it on the captain.
	 */
	charter?: string;
	charterChoice?: { by: CharterChoiceBy; reason: string };
	/**
	 * First user message to the captain. It is delivered as the user's message (source "user",
	 * so the captain's answer is a `captain.reply` with `inReplyToUser`), after a `[helm]` setup
	 * note built from `purpose`. Default: only the setup note, as a system message.
	 */
	firstMessage?: string;
	/** Correlation id of `firstMessage`; generated when omitted. Ignored without `firstMessage`. */
	messageId?: string;
	/** Images that go with `firstMessage` (as in `captain.send`). Refused without `firstMessage`. */
	images?: ImageAttachment[];
}
export interface CaptainCreateResult {
	captain: Captain;
	/** Set when helmd created the missing project directory (`captain.projectDir` is the absolute path). */
	projectDirCreated?: boolean;
	thread: Thread;
	/** Set when `firstMessage` was given: its id (echoed in `captain.message` and `captain.reply`). */
	messageId?: string;
	/** What happened to the first message (absent when it could not be delivered; helmd logs why). */
	delivery?: DeliveryOutcome;
	/** The stored images of the first message, when it had any. */
	images?: ImageRef[];
}

export interface CaptainListParams {
	includeArchived?: boolean;
}
export interface CaptainListResult {
	captains: CaptainInfo[];
}

/** A captain with what Dispatch and router need about it. */
export interface CaptainInfo {
	captain: Captain;
	/** The captain's own thread. */
	thread: Thread;
	digest: Digest;
	crew: { total: number; running: number; needsInput: number };
}

export interface CaptainGetParams {
	captainId?: string;
}
export interface CaptainGetResult extends CaptainInfo {
	/** Crew threads, archived excluded. */
	crewThreads: Thread[];
	drivePath: string;
	/** The models its crew may run on: its allowlist with the kind models (absent from older helmd). */
	crewChoices?: AllowedCrewModel[];
}

export interface CaptainUpdateParams {
	captainId: string;
	/** `null` clears an optional field. */
	patch: {
		name?: string;
		alias?: string | null;
		purpose?: string;
		projectDir?: string | null;
		model?: ModelRef;
		thinking?: ThinkingLevel;
		crewModels?: Partial<CrewModelPolicy>;
		/** Replace the captain's crew model allowlist; `null` returns to config's `models.crewAllowed`. */
		crewAllowed?: CrewModelChoice[] | null;
		/** Add (or replace, by model) entries of the allowlist (the captain's own, else a copy of the global one). */
		crewAllowedAdd?: CrewModelChoice[];
		/** Remove these models from the allowlist (the kind models stay allowed). */
		crewAllowedRemove?: ModelRef[];
		limits?: CaptainLimits | null;
		/** Charter id. Its threads restart on it before their next run. */
		charter?: string;
	};
}
export interface CaptainUpdateResult {
	captain: Captain;
	/** Set when helmd created the missing project directory. */
	projectDirCreated?: boolean;
}

/**
 * Rename a captain (user only): a new display name, and optionally a new alias. The id stays, so
 * its Drive, threads, worktrees, branches and logs are untouched; the old name and alias stay
 * as hidden handles (`Captain.formerAliases`). Publishes `captain.changed` (`updated`, with
 * `renamedFrom`).
 */
export interface CaptainRenameParams {
	captainId: string;
	/** The new display name (unique among captains, case-insensitive). */
	name: string;
	/** The new alias; `null` or `""` removes it; omitted keeps the current one. */
	alias?: string | null;
}
export interface CaptainRenameResult {
	captain: Captain;
	/** False when the name and alias were already these (nothing changed, no event). */
	changed: boolean;
}

export interface CaptainArchiveParams {
	captainId: string;
}
export interface CaptainArchiveResult {
	captain: Captain;
}

export interface CaptainUnarchiveParams {
	captainId: string;
}
export interface CaptainUnarchiveResult {
	captain: Captain;
}

export interface CaptainDeleteParams {
	captainId: string;
	/** Also remove the crew worktrees. Default false. */
	removeWorktrees?: boolean;
}
export interface CaptainDeleteResult {
	deleted: true;
	/**
	 * With `removeWorktrees`: worktrees that were kept because git refused to remove them
	 * (uncommitted or untracked work; removal never uses --force). Omitted when none.
	 */
	keptWorktrees?: string[];
}

/** Routing metadata Dispatch attaches to a routed user message. */
export interface RouteInfo {
	step: RoutingDecisionRecord["step"];
	/** Classifier label, e.g. "clef". */
	classifier?: string;
	probability?: number;
}

export interface CaptainSendParams {
	captainId: string;
	text: string;
	/** Default `queue`. */
	mode?: DeliveryMode;
	/**
	 * True when the text is the user's message (the reply then appears in Dispatch as an answer,
	 * `captain.reply.inReplyToUser`). Default true for `dispatch` and `cli`.
	 */
	fromUser?: boolean;
	/**
	 * Correlation id; generated when omitted. Echoed in `captain.message` and `captain.reply`.
	 * helmd delivers a given id at most once per captain (see `CaptainSendResult.duplicate`).
	 */
	messageId?: string;
	route?: RouteInfo;
	/**
	 * Images that go with the text (DESIGN.md "Images"): inline (`{ mimeType, data }`, base64) or
	 * stored before (`{ id, mimeType }`). helmd checks them against `attachments` in config.json,
	 * stores them once under `<HELM_HOME>/attachments/`, and delivers them to the captain's Pi as
	 * image content of the user message. With images, `text` may be empty.
	 */
	images?: ImageAttachment[];
}
export interface CaptainSendResult {
	captainId: string;
	threadId: string;
	messageId: string;
	delivery: DeliveryOutcome;
	/**
	 * True when helmd had already accepted this `messageId` for this captain (a retry, or the same
	 * request twice at once): nothing was delivered again, and `delivery` is the original outcome
	 * (`waiting` when the original send failed in Pi but the message was kept). Remembered across
	 * helmd restarts for the most recent 2000 ids.
	 */
	duplicate?: boolean;
	/** The stored images of the message, when it had any (also in `captain.message`). */
	images?: ImageRef[];
}

// ---------------------------------------------------------------- threads

export interface ThreadStartParams {
	/** Implied for a captain connection. */
	captainId?: string;
	/** Required unless `taskId` is given (then the task's title). */
	name?: string;
	/** The brief. Required unless `taskId` is given (then the task's brief). */
	task?: string;
	/** Picks the model from the captain's crew policy. Default `coding` (or the task's kind). Ignored when `model` is set. */
	kind?: CrewKind;
	model?: ModelRef;
	thinking?: ThinkingLevel;
	/**
	 * Work in a new git worktree on its own branch. Default true when the working directory (`cwd`,
	 * else the captain's projectDir) is inside a git repository, any repository. `false` uses the
	 * directory itself (the user's checkout).
	 */
	worktree?: boolean;
	/** A branch or commit of that repository (not starting with "-"). Default: its current branch. */
	baseBranch?: string;
	/**
	 * Working directory. Inside a git repository (with a worktree): the same place in the
	 * thread's worktree of that repository. Otherwise used as given. Default: the captain's
	 * projectDir (or its place in the worktree; a scratch directory when the captain has no project).
	 */
	cwd?: string;
	/**
	 * Start this task (docs/design/tasks.md): the thread gets the task's id, and `name`/`task`
	 * default to its title and brief (a "Depends on" section about its blockers is appended). A
	 * blocked task is refused unless `force`; a task that already has a thread is refused.
	 * Without it, a task is created for the new thread on the fly.
	 */
	taskId?: string;
	/** Start the task even though some of its blockers are not done. */
	force?: boolean;
}
export interface ThreadStartResult {
	thread: Thread;
	delivery: DeliveryOutcome;
}

export interface ThreadListParams {
	captainId?: string;
	role?: "captain" | "crew";
	states?: ThreadState[];
	/** Default false. */
	includeArchived?: boolean;
}
export interface ThreadListResult {
	threads: Thread[];
}

export interface ThreadGetParams {
	threadId?: string;
}
export interface ThreadGetResult {
	thread: Thread;
}

export interface ThreadReadParams {
	threadId: string;
	/** Include transcript items. Default false (state and last reply only). */
	transcript?: boolean;
	/** Pi session entry id: only items after it. */
	sinceEntryId?: string;
	/** Pi session entry id: only items before it (paging back through older history). */
	beforeEntryId?: string;
	/** Keep the last N items. Default 50. */
	limit?: number;
	/** Also return the last reply in full, read from the session file (`Thread.lastReply` is cut). */
	fullReply?: boolean;
}
export interface ThreadReadResult {
	thread: Thread;
	/** With `fullReply`: the text of the thread's last assistant message that has text, uncut. */
	lastReplyFull?: string;
	/** `truncated`: `limit` dropped older items after `sinceEntryId`. */
	transcript?: { items: TranscriptItem[]; lastEntryId?: string; truncated?: boolean };
}

export interface ThreadSendParams {
	threadId: string;
	text: string;
	/**
	 * Crew only: run on this model (and/or `thinking`) from the next run on, e.g. to retry a task a
	 * cheaper model got stuck on. Checked against the captain's crew model allowlist.
	 */
	model?: ModelRef | string;
	thinking?: ThinkingLevel;
	/** Default `queue`. */
	mode?: DeliveryMode;
}
export interface ThreadSendResult {
	threadId: string;
	delivery: DeliveryOutcome;
}

export interface ThreadStopParams {
	threadId: string;
}
export interface ThreadStopResult {
	thread: Thread;
}

export interface ThreadArchiveParams {
	threadId: string;
	/** Default false: the worktree is kept. */
	removeWorktree?: boolean;
}
export interface ThreadArchiveResult {
	thread: Thread;
}

/**
 * Crew worktrees (WP9). `worktree.list` describes the git worktree of every crew thread that has
 * one, also of archived threads; `worktree.remove` removes a finished one. Finished: the thread
 * is archived, or it is not running and its branch is merged and its worktree has no changes (it
 * is then archived as part of the removal). The worktree is removed without `--force`, so git
 * refuses one with modified or untracked files; the branch is deleted only when it is merged
 * into the thread's base branch.
 */
export interface WorktreeListParams {
	captainId?: string;
	/** Also list worktrees whose directory no longer exists. Default false. */
	includeRemoved?: boolean;
}
export interface CrewWorktree {
	threadId: string;
	captainId: string;
	threadName: string;
	threadState: ThreadState;
	path: string;
	branch: string;
	baseBranch: string;
	repo: string;
	/** The worktree directory exists. */
	exists: boolean;
	/** The branch still exists. */
	branchExists: boolean;
	/** Modified, staged or untracked files (ignored files do not count). Absent when unknown. */
	dirty?: boolean;
	/** Every commit of the branch is in the base branch. Absent when unknown. */
	merged?: boolean;
	/** `worktree.remove` would remove it. */
	removable: boolean;
	/** Why not, or what removal will also do. */
	note?: string;
}
export interface WorktreeListResult {
	worktrees: CrewWorktree[];
}
export interface WorktreeRemoveParams {
	threadId: string;
	/** Delete the branch too when it is merged into its base branch. Default true. */
	deleteMergedBranch?: boolean;
}
export interface WorktreeRemoveResult {
	worktree: CrewWorktree;
	removed: boolean;
	branchDeleted: boolean;
	/** The thread was archived by this call (it was finished but not archived). */
	archived: boolean;
}

/**
 * Hand a thread's session file to another program, e.g. `helm open <thread>`: helmd stops the
 * thread's Pi process (aborting a run unless `waitForTurn`), sets state `stopped` and
 * `Thread.heldBy`, and starts no child for it until `thread.reclaim`. Messages delivered
 * meanwhile (crew reports, `crew_send`) wait with outcome `waiting`.
 */
export interface ThreadReleaseParams {
	threadId: string;
	/** Shown in `Thread.heldBy`, e.g. "helm open (pid 4242)". */
	heldBy: string;
	/** Wait for the current run to settle instead of aborting it. Default false. */
	waitForTurn?: boolean;
	/**
	 * Return the thread's token (WP7), so the process that opens the session can load the Helm
	 * extension in the thread's role (captain or crew tools). Only the CLI may ask.
	 */
	withToken?: boolean;
}
export interface ThreadReleaseResult {
	thread: Thread;
	/** Absolute path of the session file, now free to open. */
	sessionFile: string;
	/** With `withToken`: the thread's `HELM_TOKEN`, valid while the thread exists. */
	token?: string;
	/**
	 * Environment the interactive Pi needs for the captain's charter (`PI_CODING_AGENT_DIR`; cli
	 * only, absent for `main`), so it runs on the same credentials as helmd's process did.
	 */
	env?: Record<string, string>;
}

/** Give a released thread back to helmd (the CLI calls this when the interactive Pi exits). */
export interface ThreadReclaimParams {
	threadId: string;
}
export interface ThreadReclaimResult {
	thread: Thread;
	/** Messages that waited while it was held and are now being delivered. */
	delivered: number;
}

// ---------------------------------------------------------------- crew-only

export interface CrewReportParams {
	/** Implied for a crew connection. */
	threadId?: string;
	title: string;
	/** Markdown body. */
	body: string;
}
export interface CrewReportResult {
	/** Absolute path of the file written under the Drive's reports/. */
	path: string;
}

export interface CrewAskParams {
	threadId?: string;
	question: string;
}
export interface CrewAskResult {
	thread: Thread;
}

// ---------------------------------------------------------------- digests

export interface DigestSetParams {
	captainId?: string;
	digest: DigestInput;
}
export interface DigestSetResult {
	digest: Digest;
}

export interface DigestGetParams {
	/** Omit for the global roll-up of all active captains. */
	captainId?: string;
}
export interface DigestGetResult {
	captains: CaptainDigest[];
	/** Rendered Markdown: the captain's DIGEST.md, or the global DIGEST.md. */
	markdown: string;
}

/**
 * Add one item on top of a captain's `done` list without resending the list (the captain's
 * `digest_done` tool, `task_update digest: true`). An item with the same id or
 * text moves to the top instead of showing twice; the list keeps the newest `DIGEST_DONE_MAX`.
 * `headline`, when given, replaces the headline in the same write. Publishes `digest.changed`.
 */
export interface DigestDoneParams {
	captainId?: string;
	add: DigestItemInput;
	headline?: string;
}
export interface DigestDoneResult {
	digest: Digest;
	/** Id of the added item. */
	itemId: string;
}

export interface DigestNeedsYouParams {
	captainId?: string;
	/** Add an item. */
	add?: DigestItemInput;
	/** Resolve (remove) an item by id; it moves to the top of `done` unless `drop` is true. */
	resolve?: string;
	drop?: boolean;
}
/**
 * Set or remove one of a captain's deployments (`Digest.deployments`): the captain's
 * `deployment` tool, `helm captain links`, the app's captain view. `set` replaces the entry with
 * the same label (or, without a label, the same URL); `remove` takes a label or a URL. Publishes
 * `digest.changed`.
 */
export interface DigestDeploymentParams {
	captainId?: string;
	set?: DeploymentInput;
	remove?: string;
}
export interface DigestDeploymentResult {
	digest: Digest;
	/** The stored entry (`set`). */
	deployment?: Deployment;
	/** Whether `remove` found an entry. */
	removed?: boolean;
}

export interface DigestNeedsYouResult {
	digest: Digest;
	/** Id of the added item. */
	itemId?: string;
}

/**
 * The user answers one of a captain's needs-you items (Dispatch's `/needs`, the app's answer
 * panel, `helm answer`). helmd delivers a `[helm]` message to the captain quoting the answer and
 * the item id (as the user's message, so the reply reaches Dispatch), then records the answer
 * on the item (`DigestItem.answer`) and publishes `digest.changed`. The item stays open until the
 * captain resolves it. Answering again replaces the answer and delivers again.
 */
export interface NeedsYouAnswerParams {
	/** The captain the item belongs to. Optional: helmd finds the item among active captains. */
	captainId?: string;
	itemId: string;
	/** Label of one of the item's `options` (matched case-insensitively). */
	option?: string;
	/** The user's own words; required unless `option` is given. Refused when the item has `allowText: false`. */
	text?: string;
	/** Correlation id of the delivery (as in `captain.send`); generated when omitted. */
	messageId?: string;
	/** Default `queue`. */
	mode?: DeliveryMode;
	/** Images that go with the answer (as in `captain.send`). They do not count as an answer by themselves. */
	images?: ImageAttachment[];
}
export interface NeedsYouAnswerResult {
	captainId: string;
	/** The item with its `answer`. */
	item: DigestItem;
	digest: Digest;
	send: CaptainSendResult;
}

/**
 * How needs-you items ended (`NeedsYouRecord`), so a card shown earlier can say "resolved" or
 * "no longer needed". Open and answered items are in the digest; this has only items that left
 * the open list. Oldest first.
 */
export interface NeedsYouHistoryParams {
	/** One captain. Omit for every captain (dispatch and CLI roles; a captain gets its own). */
	captainId?: string;
}
export interface NeedsYouHistoryResult {
	records: NeedsYouRecord[];
}

// ---------------------------------------------------------------- proposed commands

/**
 * Propose a shell command for the user to run (DESIGN.md "Proposed commands"). helmd adds a
 * needs-you item with `command` to the captain's digest (the proposing thread's captain). Nothing
 * runs until the user clicks Run (`command.run`). The result (exit status, and the output's last
 * lines when `shareOutput`) or the user's decline goes back to the proposing thread as a `[helm]`
 * note, and the item resolves by itself.
 */
export interface CommandProposeParams {
	/** Exactly what runs: one script, may span lines. At most `COMMAND_MAX_CHARS`. */
	command: string;
	/** Why it is needed, for the user. At most `COMMAND_WHY_MAX_CHARS`. */
	why: string;
	/**
	 * The directory to run in (absolute, or `~/…`). Default: the proposing thread's directory. A
	 * directory that does not exist falls back to the home directory with a note on the card.
	 */
	cwd?: string;
	/** The item's one-line text. Default: "Run `<first line of the command>`". */
	title?: string;
	/** Whether the output's last lines come back with the exit status. Default true. */
	shareOutput?: boolean;
	/** The interpreter. Default `zsh`. */
	shell?: CommandShell;
	/** cli only: the thread that proposes (captains and crew always propose as themselves). */
	threadId?: string;
}
export interface CommandProposeResult {
	captainId: string;
	item: DigestItem;
	digest: Digest;
}

/**
 * The user clicked Run on a proposed command. `command` is the text the user saw and must equal
 * the proposal's, so nothing but what was shown runs. helmd records the run, makes a private
 * result directory, and returns the directory to run in; the caller (the Helm app) opens the
 * command in the user's terminal with a wrapper that writes the exit status (and, when shared, a
 * transcript) into `run.resultDir`, which helmd watches. A run already started is refused.
 */
export interface CommandRunParams {
	captainId?: string;
	itemId: string;
	/** The text the user saw and accepted; refused unless it is the proposal's. */
	command: string;
	/**
	 * `false`: the user keeps this run's output to themselves (only the exit status goes back),
	 * whatever the proposal asked. The user can only turn sharing off, not on.
	 */
	shareOutput?: boolean;
}
export interface CommandRunResult {
	captainId: string;
	item: DigestItem;
	command: CommandProposal;
}

/**
 * The run of `command.run` could not start (the terminal would not open): the item is open
 * again, and the proposer is not told. `error` is logged with the event.
 */
export interface CommandCancelParams {
	captainId?: string;
	itemId: string;
	error?: string;
}
export interface CommandCancelResult {
	captainId: string;
	item: DigestItem;
}

/** The user declined a proposed command: the proposer gets a `[helm]` note, the item is dropped. */
export interface CommandDeclineParams {
	captainId?: string;
	itemId: string;
	/** The user's reason, passed on. */
	text?: string;
}
export interface CommandDeclineResult {
	captainId: string;
	command: CommandProposal;
	digest: Digest;
}

// ---------------------------------------------------------------- schedules

export interface ScheduleSetParams {
	captainId?: string;
	/** Update this schedule; create a new one when omitted. */
	scheduleId?: string;
	task: string;
	spec: ScheduleSpec;
	enabled?: boolean;
}
export interface ScheduleSetResult {
	schedule: Schedule;
}

export interface ScheduleListParams {
	captainId?: string;
}
export interface ScheduleListResult {
	schedules: Schedule[];
}

export interface ScheduleCancelParams {
	scheduleId: string;
}
export interface ScheduleCancelResult {
	cancelled: boolean;
}

// ---------------------------------------------------------------- events

export interface EventsSubscribeParams {
	/** Replay events with seq > sinceSeq before live ones. Omit for live events only. */
	sinceSeq?: number;
	/** Only these event types. Default all. */
	types?: HelmEventType[];
	/** Only events about this captain (events without a captainId still pass). */
	captainId?: string;
}
export interface EventsSubscribeResult {
	subscriptionId: string;
	/** Newest seq at the moment of subscribing. Replayed events have seq <= headSeq. */
	headSeq: number;
	/** Number of events that will be replayed. */
	replayCount: number;
	/**
	 * Seq of the oldest event still in the log (helmd compacts events.jsonl). A `sinceSeq` below
	 * `oldestSeq - 1` missed the events in between. Absent from helmd before compaction existed.
	 */
	oldestSeq?: number;
}

export interface EventsUnsubscribeParams {
	subscriptionId: string;
}
export interface EventsUnsubscribeResult {
	unsubscribed: boolean;
}

/** Server → client notification carrying one event: `{"jsonrpc":"2.0","method":"event","params":...}`. */
export interface EventNotificationParams {
	subscriptionId: string;
	event: HelmEvent;
}
export const EVENT_NOTIFICATION = "event";

// ---------------------------------------------------------------- routing

export interface RoutingLogParams {
	record: Omit<RoutingDecisionRecord, "kind" | "time"> & { time?: string };
}
export interface RoutingLogResult {
	record: RoutingDecisionRecord;
}

export interface RoutingCorrectParams {
	/** The routed message being corrected. Default: the newest decision with a captain target. */
	messageId?: string;
	toCaptainId: string;
	/** Also deliver the message to `toCaptainId`. Default true. */
	resend?: boolean;
	/**
	 * Which part of a split message moves (1-based, `RoutingDecisionRecord.part`). Omitted: the
	 * newest decision of the message, as before. The part is framed again for its new captain.
	 */
	part?: number;
}
export interface RoutingCorrectResult {
	record: RoutingCorrectionRecord;
	/** Set when the message was resent. */
	send?: CaptainSendResult;
	/** The delivery mode of the resend: the original decision's mode (default `queue`). Set with `send`. */
	mode?: DeliveryMode;
	/**
	 * Set when the captain the message was taken from (`record.fromCaptainId`) was told, with a
	 * `[helm]` steer, that the message was not for it. False when that could not be delivered.
	 */
	fromNotified?: boolean;
}

/**
 * helmd's one-call router (docs/proposals/dispatch-routing.md, phase 1): one model call with no
 * tools and no session picks the captain for a message that names none; `unclear`, an error or a
 * timeout fall back to the captain the user last wrote to within `router.stickyMinutes`. helmd
 * appends a `RoutingSuggestionRecord` for every call. It never sends the message: the caller does.
 */
export interface RoutingSuggestParams {
	/** The router's id of the user message (as later passed to `captain.send`). */
	messageId: string;
	/** The message without directives. */
	text: string;
	/** The message carries images (the model is told, it does not see them). */
	hasImages?: boolean;
	/** Written into the record. Default: `router.mode` when that is "shadow" or "direct", else "shadow". */
	mode?: "shadow" | "direct";
}
export interface RoutingSuggestResult {
	record: RoutingSuggestionRecord;
}

export interface RoutingRecentParams {
	/** Default 50. */
	limit?: number;
	kind?: RoutingRecord["kind"];
}
export interface RoutingRecentResult {
	records: RoutingRecord[];
}

// ---------------------------------------------------------------- the method table

export interface HelmMethods {
	hello: { params: HelloParams; result: HelloResult };
	status: { params: StatusParams; result: StatusResult };
	"config.get": { params: ConfigGetParams; result: ConfigGetResult };
	shutdown: { params: ShutdownParams; result: ShutdownResult };

	"captain.create": { params: CaptainCreateParams; result: CaptainCreateResult };
	"captain.list": { params: CaptainListParams; result: CaptainListResult };
	"captain.get": { params: CaptainGetParams; result: CaptainGetResult };
	"captain.update": { params: CaptainUpdateParams; result: CaptainUpdateResult };
	"captain.rename": { params: CaptainRenameParams; result: CaptainRenameResult };
	"captain.archive": { params: CaptainArchiveParams; result: CaptainArchiveResult };
	"captain.unarchive": { params: CaptainUnarchiveParams; result: CaptainUnarchiveResult };
	"captain.delete": { params: CaptainDeleteParams; result: CaptainDeleteResult };
	"captain.send": { params: CaptainSendParams; result: CaptainSendResult };

	"thread.start": { params: ThreadStartParams; result: ThreadStartResult };
	"thread.list": { params: ThreadListParams; result: ThreadListResult };
	"thread.get": { params: ThreadGetParams; result: ThreadGetResult };
	"thread.read": { params: ThreadReadParams; result: ThreadReadResult };
	"thread.send": { params: ThreadSendParams; result: ThreadSendResult };
	"thread.stop": { params: ThreadStopParams; result: ThreadStopResult };
	"thread.archive": { params: ThreadArchiveParams; result: ThreadArchiveResult };
	"thread.release": { params: ThreadReleaseParams; result: ThreadReleaseResult };
	"thread.reclaim": { params: ThreadReclaimParams; result: ThreadReclaimResult };
	"worktree.list": { params: WorktreeListParams; result: WorktreeListResult };
	"worktree.remove": { params: WorktreeRemoveParams; result: WorktreeRemoveResult };

	"crew.report": { params: CrewReportParams; result: CrewReportResult };
	"crew.ask": { params: CrewAskParams; result: CrewAskResult };

	"digest.set": { params: DigestSetParams; result: DigestSetResult };
	"digest.get": { params: DigestGetParams; result: DigestGetResult };
	"digest.needsYou": { params: DigestNeedsYouParams; result: DigestNeedsYouResult };
	"digest.done": { params: DigestDoneParams; result: DigestDoneResult };
	"digest.deployment": { params: DigestDeploymentParams; result: DigestDeploymentResult };
	"needsYou.answer": { params: NeedsYouAnswerParams; result: NeedsYouAnswerResult };
	"needsYou.history": { params: NeedsYouHistoryParams; result: NeedsYouHistoryResult };
	"command.propose": { params: CommandProposeParams; result: CommandProposeResult };
	"command.run": { params: CommandRunParams; result: CommandRunResult };
	"command.cancel": { params: CommandCancelParams; result: CommandCancelResult };
	"command.decline": { params: CommandDeclineParams; result: CommandDeclineResult };

	"schedule.set": { params: ScheduleSetParams; result: ScheduleSetResult };
	"schedule.list": { params: ScheduleListParams; result: ScheduleListResult };
	"schedule.cancel": { params: ScheduleCancelParams; result: ScheduleCancelResult };

	"events.subscribe": { params: EventsSubscribeParams; result: EventsSubscribeResult };
	"events.unsubscribe": { params: EventsUnsubscribeParams; result: EventsUnsubscribeResult };

	"routing.log": { params: RoutingLogParams; result: RoutingLogResult };
	"routing.correct": { params: RoutingCorrectParams; result: RoutingCorrectResult };
	"routing.recent": { params: RoutingRecentParams; result: RoutingRecentResult };
	"routing.suggest": { params: RoutingSuggestParams; result: RoutingSuggestResult };

	"dispatch.state": { params: DispatchStateParams; result: DispatchStateResult };
	"dispatch.open": { params: DispatchOpenParams; result: DispatchOpenResult };
	"dispatch.send": { params: DispatchSendParams; result: DispatchSendResult };
	"dispatch.read": { params: DispatchReadParams; result: DispatchReadResult };
	"dispatch.abort": { params: DispatchAbortParams; result: DispatchAbortResult };
	"dispatch.respond": { params: DispatchRespondParams; result: DispatchRespondResult };
	"dispatch.new": { params: DispatchNewParams; result: DispatchNewResult };
	"dispatch.stop": { params: DispatchStopParams; result: DispatchStopResult };
	"dispatch.subscribe": { params: DispatchSubscribeParams; result: DispatchSubscribeResult };
	"dispatch.unsubscribe": { params: DispatchUnsubscribeParams; result: DispatchUnsubscribeResult };

	"settings.get": { params: SettingsGetParams; result: SettingsGetResult };
	"settings.setProjectsRoot": { params: SettingsSetProjectsRootParams; result: SettingsGetResult };
	"settings.setCredentials": { params: SettingsSetCredentialsParams; result: SettingsSetCredentialsResult };

	"charter.list": { params: CharterListParams; result: CharterListResult };
	"charter.create": { params: CharterCreateParams; result: CharterCreateResult };
	"charter.update": { params: CharterUpdateParams; result: CharterUpdateResult };
	"charter.delete": { params: CharterDeleteParams; result: CharterDeleteResult };
	"charter.setDefault": { params: CharterSetDefaultParams; result: CharterSetDefaultResult };
	"charter.setCredentials": { params: CharterSetCredentialsParams; result: CharterSetCredentialsResult };
	"charter.login": { params: CharterLoginParams; result: CharterLoginResult };

	"daemon.restart": { params: DaemonRestartParams; result: DaemonRestartResult };
	"activity.get": { params: ActivityGetParams; result: ActivityGetResult };
	"activity.subscribe": { params: ActivitySubscribeParams; result: ActivitySubscribeResult };
	"activity.unsubscribe": { params: ActivityUnsubscribeParams; result: ActivityUnsubscribeResult };
	"usage.summary": { params: UsageSummaryParams; result: UsageSummaryResult };
	"usage.limits": { params: UsageLimitsParams; result: UsageLimitsResult };
	"history.search": { params: HistorySearchParams; result: HistorySearchResult };
	"history.read": { params: HistoryReadParams; result: HistoryReadResult };
	"history.stats": { params: HistoryStatsParams; result: HistoryStatsResult };
	"history.rebuild": { params: HistoryRebuildParams; result: HistoryRebuildResult };
	"work.recent": { params: WorkRecentParams; result: WorkRecentResult };
	"task.plan": { params: TaskPlanParams; result: TaskPlanResult };
	"task.update": { params: TaskUpdateParams; result: TaskUpdateResult };
	"task.list": { params: TaskListParams; result: TaskListResult };
	"task.get": { params: TaskGetParams; result: TaskGetResult };
	"work.summarize": { params: WorkSummarizeParams; result: WorkSummarizeResult };
	"network.report": { params: NetworkReportParams; result: NetworkReportResult };

	"artifact.publish": { params: ArtifactPublishParams; result: ArtifactPublishResult };
	"artifact.list": { params: ArtifactListParams; result: ArtifactListResult };
	"artifact.get": { params: ArtifactGetParams; result: ArtifactGetResult };
	"artifact.comments": { params: ArtifactCommentsParams; result: ArtifactCommentsResult };
	"artifact.saveComment": { params: ArtifactSaveCommentParams; result: ArtifactSaveCommentResult };
	"artifact.deleteComment": { params: ArtifactDeleteCommentParams; result: ArtifactDeleteCommentResult };
	"artifact.sendComments": { params: ArtifactSendCommentsParams; result: ArtifactSendCommentsResult };
	"output.add": { params: OutputAddParams; result: OutputAddResult };
	"output.list": { params: OutputListParams; result: OutputListResult };
}

export type HelmMethod = keyof HelmMethods;
export type ParamsOf<M extends HelmMethod> = HelmMethods[M]["params"];
export type ResultOf<M extends HelmMethod> = HelmMethods[M]["result"];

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

	// Charters (whose credentials a captain uses). Never captains or crew: agents must not read or
	// change the user's credentials, or move themselves to another account. Dispatch reads the
	// list (names and descriptions, no secrets) to choose a new captain's charter. Changes come
	// from the user's own tools only: the CLI and the Helm app.
	"charter.list": USER,
	"charter.create": ["cli"],
	"charter.update": ["cli"],
	"charter.delete": ["cli"],
	"charter.setDefault": ["cli"],
	"charter.setCredentials": ["cli"],
	"charter.login": ["cli"],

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
