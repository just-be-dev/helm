/**
 * Helm data model. These are the shapes stored on disk (agent.json, threads/<id>.json,
 * digest.json, schedules.json, routing.jsonl) and sent over the helmd socket.
 *
 * Contract shared by every work package. Add optional fields only; never change or remove
 * existing ones without updating every consumer.
 */

import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { ImageRef } from "./attachments.ts";
import { DigestComputer } from "./computer.ts";
import { DigestMerge } from "./merge.ts";
import { AgentPiConfig } from "./pi-mcp.ts";
import { MutableStruct } from "./schema.ts";

/** Pi thinking levels (mirrors `ThinkingLevel` in @earendil-works/pi-agent-core 1.8.0). */
export const ThinkingLevel = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).annotate({
	identifier: "ThinkingLevel",
});
export type ThinkingLevel = typeof ThinkingLevel.Type;
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** A model reference. Serialized in config files as the string "provider/id". */
export const ModelRef = MutableStruct({
	provider: Schema.String,
	id: Schema.String,
}).annotate({ identifier: "ModelRef" });
export interface ModelRef extends Schema.Schema.Type<typeof ModelRef> {}

/** Which model an agent uses for each kind of thread work. */
export const ThreadModelPolicy = MutableStruct({
	coding: ModelRef,
	simple: ModelRef,
	trivial: ModelRef,
}).annotate({ identifier: "ThreadModelPolicy" });
export interface ThreadModelPolicy extends Schema.Schema.Type<typeof ThreadModelPolicy> {}

export const ThreadKind = Schema.Literals(["coding", "simple", "trivial"]).annotate({ identifier: "ThreadKind" });
export type ThreadKind = typeof ThreadKind.Type;
export const THREAD_KINDS: readonly ThreadKind[] = ["coding", "simple", "trivial"];

/** The default thinking level of each thread kind; a kind left out follows the layer below. */
export const ThreadThinking = MutableStruct({
	coding: Schema.optionalKey(ThinkingLevel),
	simple: Schema.optionalKey(ThinkingLevel),
	trivial: Schema.optionalKey(ThinkingLevel),
}).annotate({ identifier: "ThreadThinking" });
export interface ThreadThinking extends Schema.Schema.Type<typeof ThreadThinking> {}

/** A change to a `ThreadThinking`: `null` drops the kind's own level. */
export const ThreadThinkingPatch = MutableStruct({
	coding: Schema.optionalKey(Schema.NullOr(ThinkingLevel)),
	simple: Schema.optionalKey(Schema.NullOr(ThinkingLevel)),
	trivial: Schema.optionalKey(Schema.NullOr(ThinkingLevel)),
}).annotate({ identifier: "ThreadThinkingPatch" });
export interface ThreadThinkingPatch extends Schema.Schema.Type<typeof ThreadThinkingPatch> {}

/** Roles a socket connection can take in `hello`. `cli` is the `helm` command; `dispatch` also hosts the UI. */
export const HelmRole = Schema.Literals(["dispatch", "agent", "thread", "cli"]).annotate({ identifier: "HelmRole" });
export type HelmRole = typeof HelmRole.Type;
export const HELM_ROLES: readonly HelmRole[] = ["dispatch", "agent", "thread", "cli"];

/** Roles the Pi extension can run in (`HELM_ROLE`). */
export const ExtensionRole = Schema.Literals(["dispatch", "agent", "thread"]).annotate({ identifier: "ExtensionRole" });
export type ExtensionRole = typeof ExtensionRole.Type;

/**
 * Role names from before Orchestrator was renamed (it was "the bridge"), still accepted in `hello`
 * and in `HELM_ROLE`: a Orchestrator started by an older `helm` or helmd keeps its environment, and
 * old extension code may still be loaded while a live reload is under way.
 */
export const LEGACY_ROLE_ALIASES = { bridge: "dispatch" } as const satisfies Record<string, HelmRole>;
export const LegacyHelmRole = Schema.Literals(
	Object.keys(LEGACY_ROLE_ALIASES) as Array<keyof typeof LEGACY_ROLE_ALIASES>,
).annotate({ identifier: "LegacyHelmRole" });
export type LegacyHelmRole = typeof LegacyHelmRole.Type;

/** The legacy name an older helmd knows a role by (`dispatch` → `bridge`), if any. */
export function legacyRoleName(role: string): LegacyHelmRole | undefined {
	for (const [legacy, current] of Object.entries(LEGACY_ROLE_ALIASES))
		if (current === role) return legacy as LegacyHelmRole;
	return undefined;
}

/** A role name as a client or the environment gives it, legacy aliases resolved; undefined when unknown. */
export function resolveRole(value: unknown): HelmRole | undefined {
	if (typeof value !== "string") return undefined;
	if (Object.hasOwn(LEGACY_ROLE_ALIASES, value)) return LEGACY_ROLE_ALIASES[value as LegacyHelmRole];
	return (HELM_ROLES as readonly string[]).includes(value) ? (value as HelmRole) : undefined;
}

/**
 * Thread states. Whether a Pi process exists is separate (`status.counts.processes`): an idle
 * thread may or may not have a live child.
 *
 * - `idle`: no run in progress; a message starts one. Also the state after an idle stop
 *   (`limits.idleStopSeconds` ends the process, the thread stays `idle`). A turn waiting for a
 *   slot under `limits.maxRunningThreads` keeps `idle` and sets `Thread.queuedSince`; so does a new
 *   thread whose worktree is still being made (`Thread.worktreePending`).
 * - `running`: a run is in progress (from the prompt until Pi's `agent_settled`).
 * - `needs_input`: the thread asked its agent (`thread.ask`); `Thread.needs` says what.
 *   A message to it starts a run and clears `needs`.
 * - `paused`: paused (`Thread.pause` says why): its run stopped at a step boundary, after the model
 *   step and tool calls in flight finished, or it had no run when the user paused it. Messages to
 *   it wait (`waiting`) and go out on `thread.resume`, which continues a stopped run with a
 *   `[helm]` note. helmd pauses every running thread for its own restart (`pause.reason`
 *   `restart`) and resumes those by itself after it; a user pause (`user`) lasts until
 *   `thread.resume`, restarts included. Not a failure and not idle: its agent is not told.
 * - `interrupted`: it was `running` when helmd stopped; its agent is told. A message resumes it.
 *   Also a thread whose run failed on a network
 *   error (`Thread.waitingForNetwork` set): helmd resumes it once the network is back, with a
 *   `[helm]` note, and its agent is not told about the failed attempt.
 * - `error`: the last run failed (provider error after retries, or the child crashed);
 *   `Thread.error` says why. A message starts a new run.
 * - `stopped`: `thread.stop` aborted the run, or `thread.release` handed the session file to
 *   another program (then `Thread.heldBy` is set and nothing starts until `thread.reclaim`).
 *   A message to a stopped thread without `heldBy` starts a run.
 * - `archived`: finished; hidden from lists by default; messages are rejected (`InvalidState`).
 */
export const ThreadState = Schema.Literals([
	"idle",
	"running",
	"needs_input",
	"interrupted",
	"error",
	"stopped",
	"archived",
	"paused",
]).annotate({ identifier: "ThreadState" });
export type ThreadState = typeof ThreadState.Type;
export const THREAD_STATES: readonly ThreadState[] = [
	"idle",
	"running",
	"needs_input",
	"interrupted",
	"error",
	"stopped",
	"archived",
	"paused",
];

/** Why a thread is paused: helmd's own restart (resumed by itself after it) or the user (until `thread.resume`). */
export const PauseReason = Schema.Literals(["restart", "user"]).annotate({ identifier: "PauseReason" });
export type PauseReason = typeof PauseReason.Type;

/**
 * A pause (`Thread.pause`). Set from the moment the pause is asked for: while the run still
 * finishes its step the thread stays `running` ("pausing"), then it is `paused`.
 */
export const ThreadPause = MutableStruct({
	reason: PauseReason,
	/** ISO time the pause was asked for. */
	since: Schema.String,
	/** A run was stopped at a step boundary: the resume continues it (a `[helm]` note). */
	midRun: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ThreadPause" });
export interface ThreadPause extends Schema.Schema.Type<typeof ThreadPause> {}

export const AgentState = Schema.Literals(["active", "archived"]).annotate({ identifier: "AgentState" });
export type AgentState = typeof AgentState.Type;

/** Per-agent overrides of the global `limits` config. */
export const AgentLimits = MutableStruct({
	maxThreads: Schema.optionalKey(Schema.Finite),
	/** Automatic status checks of its quiet threads; overrides config `limits.statusChecks` (docs/DESIGN.md "Quiet threads"). */
	statusChecks: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "AgentLimits" });
export interface AgentLimits extends Schema.Schema.Type<typeof AgentLimits> {}

/** USD per million tokens. */
export const ThreadModelPrice = MutableStruct({
	input: Schema.Finite,
	output: Schema.Finite,
	cacheRead: Schema.optionalKey(Schema.Finite),
	cacheWrite: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ThreadModelPrice" });
export interface ThreadModelPrice extends Schema.Schema.Type<typeof ThreadModelPrice> {}

/** Who added an allowlist entry: an agent (`thread_model_allow`) because the user asked for it. */
export const ThreadModelAllowedBy = MutableStruct({
	agentId: Schema.String,
	name: Schema.String,
	at: Schema.String,
	/** The user's words, when the agent quoted them. */
	request: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ThreadModelAllowedBy" });
export interface ThreadModelAllowedBy extends Schema.Schema.Type<typeof ThreadModelAllowedBy> {}

/** One entry of an allowlist. */
export const ThreadModelChoice = MutableStruct({
	model: ModelRef,
	/** Highest thinking level an agent may pick with this model. Absent: any. */
	maxThinking: Schema.optionalKey(ThinkingLevel),
	/** One line: what the model is good for (shown to the agent). */
	goodFor: Schema.optionalKey(Schema.String),
	/** Fallback price when Pi's model registry does not know the model. */
	price: Schema.optionalKey(ThreadModelPrice),
	/** Set when the agent added it itself (`thread_model_allow`) because the user asked for it. */
	allowedBy: Schema.optionalKey(ThreadModelAllowedBy),
}).annotate({ identifier: "ThreadModelChoice" });
export interface ThreadModelChoice extends Schema.Schema.Type<typeof ThreadModelChoice> {}

/** How an agent got its profile. */
export const ProfileChoiceBy = Schema.Literals(["user", "classifier", "default"]).annotate({
	identifier: "ProfileChoiceBy",
});
export type ProfileChoiceBy = typeof ProfileChoiceBy.Type;

/** Recorded on the agent: how its profile was chosen and why. */
export const ProfileChoice = MutableStruct({
	by: ProfileChoiceBy,
	/** Plain words, e.g. "classifier: Personal 0.86 (personal side project)". */
	reason: Schema.String,
	at: Schema.String,
}).annotate({ identifier: "ProfileChoice" });
export interface ProfileChoice extends Schema.Schema.Type<typeof ProfileChoice> {}

export const Agent = MutableStruct({
	/** Slug, unique, also the directory name under agents/. */
	id: Schema.String,
	/** Display name. */
	name: Schema.String,
	/** Short name for addressing, e.g. "mob". */
	alias: Schema.optionalKey(Schema.String),
	/**
	 * Names and aliases it had before a rename, newest first: hidden handles that still resolve an
	 * exact `@old` after every current handle (`src/protocol/agent-names.ts`). Never completed.
	 */
	formerAliases: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** One or two sentences; the router's main signal. */
	purpose: Schema.String,
	/** Threads start from this directory. */
	projectDir: Schema.optionalKey(Schema.String),
	/** The agent's own model. */
	model: ModelRef,
	/** Thinking level of the agent's own thread. */
	thinking: Schema.optionalKey(ThinkingLevel),
	threadModels: ThreadModelPolicy,
	/** Its own default thinking levels by thread kind. A kind left out: config's `models.threadThinking`. */
	threadThinking: Schema.optionalKey(ThreadThinking),
	/**
	 * The models its threads may run on (`src/protocol/thread-models.ts`). Absent: config's
	 * `models.threadAllowed`. The `threadModels` are allowed either way.
	 */
	threadAllowed: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadModelChoice))),
	limits: Schema.optionalKey(AgentLimits),
	/**
	 * The profile it uses (`src/protocol/profiles.ts`): whose credentials it, its threads, their
	 * summaries and side calls use. Absent: `main`, Pi's own login (as before profiles existed).
	 */
	profile: Schema.optionalKey(Schema.String),
	/** How `profile` was chosen and why. */
	profileChoice: Schema.optionalKey(ProfileChoice),
	/**
	 * Its own Pi config over the user's (`src/protocol/pi-mcp.ts`): MCP servers to add, turn off or
	 * expose differently. Its threads use it too. Absent: the user's servers after the Helm-wide
	 * `pi.mcp`. Changed by the user only (`agent.mcp`), never by the agent.
	 */
	pi: Schema.optionalKey(AgentPiConfig),
	/**
	 * The agent that created it with its `agent_create` tool (`agent.create` from an agent
	 * connection), and that agent's name then. Absent: the user created it.
	 */
	createdBy: Schema.optionalKey(
		MutableStruct({
			agentId: Schema.String,
			name: Schema.String,
		}),
	),
	/** The agent's own thread id (`<slug>-agent`). */
	threadId: Schema.String,
	state: AgentState,
	createdAt: Schema.String,
	updatedAt: Schema.String,
	archivedAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Agent" });
export interface Agent extends Schema.Schema.Type<typeof Agent> {}

export const ThreadUsage = MutableStruct({
	/** Settled runs (one prompt and everything Pi did until `agent_settled`). */
	turns: Schema.Finite,
	inputTokens: Schema.Finite,
	outputTokens: Schema.Finite,
	cacheReadTokens: Schema.optionalKey(Schema.Finite),
	cacheWriteTokens: Schema.optionalKey(Schema.Finite),
	/** At API prices: real spend plus the API-equivalent of calls on a subscription login. */
	costUsd: Schema.Finite,
	/** Part of `costUsd` that ran on a subscription login (API-equivalent, not a bill). Absent: none, or an older helmd. */
	subscriptionUsd: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ThreadUsage" });
export interface ThreadUsage extends Schema.Schema.Type<typeof ThreadUsage> {}

export const WorktreeInfo = MutableStruct({
	path: Schema.String,
	branch: Schema.String,
	baseBranch: Schema.String,
	/** Root of the repository the worktree was created from. */
	repo: Schema.String,
}).annotate({ identifier: "WorktreeInfo" });
export interface WorktreeInfo extends Schema.Schema.Type<typeof WorktreeInfo> {}

/**
 * A thread's latest progress line (`thread.progress`): a one-line status for the user, e.g.
 * "tests green, taking screenshot", optionally with an image (a first screenshot). For the user
 * only: it does not wake the agent.
 */
/**
 * A quiet spell of a work thread (docs/DESIGN.md "Quiet threads"): it runs (or was interrupted)
 * and nothing happened for `limits.quietAfterMinutes`. helmd sets it, sends at most one status
 * check per spell, and drops it when the thread is active again or no longer counts.
 */
export const ThreadQuiet = MutableStruct({
	/** ISO time of its last activity: when the silence began. */
	since: Schema.String,
	/** When the status check went out (helmd's own, or the user's Nudge). */
	checkSentAt: Schema.optionalKey(Schema.String),
	/** When it was active again after the check; the reply it ends its run with is read for its status. */
	answeredAt: Schema.optionalKey(Schema.String),
	/** When it went a second window without answering: helmd raised needs-you item `itemId`. */
	graduatedAt: Schema.optionalKey(Schema.String),
	itemId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ThreadQuiet" });
export interface ThreadQuiet extends Schema.Schema.Type<typeof ThreadQuiet> {}

/**
 * Whether the app's quiet-work line shows a quiet thread: when no check went out (checks are off,
 * or it was quiet too long to nudge), or the check went unanswered past its window. While a check
 * waits for its answer the thread is left to answer.
 */
export function quietShows(quiet: ThreadQuiet): boolean {
	return !quiet.answeredAt && (!quiet.checkSentAt || quiet.graduatedAt !== undefined);
}

export const ThreadProgress = MutableStruct({
	text: Schema.String,
	/** Absolute path of an image file (png, jpeg, gif, webp). */
	image: Schema.optionalKey(Schema.String),
	/** ISO time it was set. */
	at: Schema.String,
}).annotate({ identifier: "ThreadProgress" });
export interface ThreadProgress extends Schema.Schema.Type<typeof ThreadProgress> {}

/** Default and longest deadline of a background command, in minutes. */
export const BACKGROUND_DEADLINE_MINUTES = 30;
export const BACKGROUND_MAX_DEADLINE_MINUTES = 180;

/**
 * A command helmd runs for a thread (docs/DESIGN.md "Background commands"), listed until its result
 * is on its way to the thread. An `idle` thread with one waits on it: it has not finished.
 */
export const ThreadBackground = MutableStruct({
	/** Names the command within its thread (`background.read`, `background.stop`). */
	id: Schema.String,
	/** What the thread waits on, for the user: reads after "Waiting on", e.g. "CI for PR #10". */
	waitingOn: Schema.String,
	command: Schema.String,
	/** ISO time it was first started. */
	startedAt: Schema.String,
	/** ISO time helmd ends it. Moves on by the time neither helmd nor the command ran. */
	deadlineAt: Schema.String,
	/** It must not run twice: never started again after it was killed. */
	once: Schema.optionalKey(Schema.Boolean),
	/** How often helmd started it again after it was killed without an exit status. Absent: never. */
	restarts: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ThreadBackground" });
export interface ThreadBackground extends Schema.Schema.Type<typeof ThreadBackground> {}

export const Thread = MutableStruct({
	/** e.g. "board-12" for thread, "board-agent" for the agent's own thread. */
	id: Schema.String,
	agentId: Schema.String,
	role: Schema.Literals(["agent", "thread"]),
	/** Short, human. */
	name: Schema.String,
	/** The first message (thread). */
	task: Schema.optionalKey(Schema.String),
	/** Thread kind the model was chosen by, when it was chosen by kind. */
	kind: Schema.optionalKey(ThreadKind),
	cwd: Schema.String,
	worktree: Schema.optionalKey(WorktreeInfo),
	/**
	 * Set until `worktree` is made (ISO time of the start). `idle`: helmd is making it and the thread
	 * is starting, its messages wait. `error` or `stopped`: it could not be made, or was cancelled;
	 * the next message makes it again.
	 */
	worktreePending: Schema.optionalKey(Schema.String),
	/** `startId` of the `thread.start` that made it. */
	startId: Schema.optionalKey(Schema.String),
	model: ModelRef,
	thinking: ThinkingLevel,
	/** Absolute path of the Pi session file (`agents/<slug>/sessions/<thread-id>.jsonl`). */
	sessionFile: Schema.String,
	state: ThreadState,
	/**
	 * Final assistant text of the last turn, truncated (see `LAST_REPLY_MAX_CHARS`). For a thread that
	 * finished several answers since its last report, all of them, oldest first.
	 */
	lastReply: Schema.optionalKey(Schema.String),
	/** What it waits on, when `needs_input`. */
	needs: Schema.optionalKey(Schema.String),
	/** Error message, when `error`. */
	error: Schema.optionalKey(Schema.String),
	/** Set while a turn waits for a slot under `limits.maxRunningThreads` (ISO time it started waiting). */
	queuedSince: Schema.optionalKey(Schema.String),
	/**
	 * Set while another program owns the session file (`thread.release`), e.g. "helm open (pid 4242)".
	 * helmd starts no child for the thread until `thread.reclaim`; deliveries wait (`waiting`).
	 */
	heldBy: Schema.optionalKey(Schema.String),
	/**
	 * The profile whose login the thread's current (or last) Pi process was started on. It can lag
	 * the agent's `profile` until the next start; the usage ledger tags new calls with it.
	 */
	profile: Schema.optionalKey(Schema.String),
	/** Paused, or pausing (state still `running` until the run reaches its step boundary). Deliveries wait. */
	pause: Schema.optionalKey(ThreadPause),
	/**
	 * Deprecated: a helmd before first-class pauses set this (state `interrupted`) for a thread its
	 * draining restart paused; the next helmd resumes such a thread and clears it. Not written any more.
	 */
	pausedForRestart: Schema.optionalKey(Schema.String),
	/** ISO time the thread's latest run began as the resume after such a pause; cleared when another run starts. */
	resumedAfterRestart: Schema.optionalKey(Schema.String),
	/**
	 * ISO time the thread's last run failed on a network error (state `interrupted`): helmd resumes
	 * it by itself once the network is back (docs/DESIGN.md "Offline"). Cleared when a run starts.
	 */
	waitingForNetwork: Schema.optionalKey(Schema.String),
	/** The network error that stopped it, one line (with `waitingForNetwork`). */
	networkError: Schema.optionalKey(Schema.String),
	/** The thread's latest progress line (`thread.progress`); kept until the next one. */
	progress: Schema.optionalKey(ThreadProgress),
	/** Set by helmd while the thread is quiet (docs/DESIGN.md "Quiet threads"); see `ThreadQuiet`. */
	quiet: Schema.optionalKey(ThreadQuiet),
	/**
	 * Commands helmd runs for the thread, oldest first; absent when there are none. With state
	 * `idle` the thread waits on them (its report is held); in any other state they run alongside.
	 */
	background: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadBackground))),
	usage: ThreadUsage,
	createdAt: Schema.String,
	updatedAt: Schema.String,
	lastTurnAt: Schema.optionalKey(Schema.String),
	archivedAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Thread" });
export interface Thread extends Schema.Schema.Type<typeof Thread> {}

/** Maximum length of `Thread.lastReply` and of reply text in events. */
export const LAST_REPLY_MAX_CHARS = 4000;

export const NeedsYouOption = MutableStruct({
	/** Short, at most `NEEDS_YOU_LABEL_MAX` characters. */
	label: Schema.String,
	/** What picking it means and changes, at most `NEEDS_YOU_DESCRIPTION_MAX` characters. */
	description: Schema.optionalKey(Schema.String),
	/** The option the agent recommends (at most one per item). */
	recommended: Schema.optionalKey(Schema.Boolean),
	/**
	 * Picking it opens the item's `link` first, then answers (an MCP URL elicitation's "Open
	 * approval"). Only on items with a `link`.
	 */
	openLink: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "NeedsYouOption" });
export interface NeedsYouOption extends Schema.Schema.Type<typeof NeedsYouOption> {}

export const NeedsYouAnswer = MutableStruct({
	/** Label of the option the user picked. */
	option: Schema.optionalKey(Schema.String),
	/** What the user wrote (with or without an option). */
	text: Schema.optionalKey(Schema.String),
	answeredAt: Schema.String,
	/** The `messageId` the answer was delivered to the agent with. */
	messageId: Schema.String,
	/** Who answered: the connection's client name (e.g. "helm-dispatch", "helm-app", "helm-cli"). */
	by: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NeedsYouAnswer" });
export interface NeedsYouAnswer extends Schema.Schema.Type<typeof NeedsYouAnswer> {}

export const CommandShell = Schema.Literals(["zsh", "bash", "sh"]).annotate({ identifier: "CommandShell" });
export type CommandShell = typeof CommandShell.Type;

export const CommandRun = MutableStruct({
	startedAt: Schema.String,
	/** Who clicked Run: the connection's client name (e.g. "helm-app"). */
	by: Schema.optionalKey(Schema.String),
	/** The directory it actually ran in (the proposal's, or the home directory when that was gone). */
	cwd: Schema.String,
	/**
	 * The private directory where the runner (the terminal's wrapper, or the app's inline terminal)
	 * writes `pid` (the process it started), `exit` (the status) and `output.log` (a transcript,
	 * when output is shared); helmd watches it and removes those files.
	 */
	resultDir: Schema.String,
	/** The exit status; 129/130/143 when the window (or the Helm app) closed or the run was interrupted. */
	exitCode: Schema.optionalKey(Schema.Finite),
	endedAt: Schema.optionalKey(Schema.String),
	/** The last lines of output (ANSI and control characters removed), when shared. */
	outputTail: Schema.optionalKey(Schema.String),
	/**
	 * Set when the run could not be followed: its result directory vanished without a status, or
	 * the process named in its `pid` file is gone and wrote none.
	 */
	lost: Schema.optionalKey(Schema.Boolean),
	/**
	 * It runs in the Helm app's own terminal (inline in the command card), not in the user's
	 * terminal app. The app writes the same `exit`, `output.log` and `pid` files.
	 */
	inline: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CommandRun" });
export interface CommandRun extends Schema.Schema.Type<typeof CommandRun> {}

/** A command proposed to the user (`DigestItem.command`). helmd owns every field. */
export const CommandProposal = MutableStruct({
	/** Exactly what runs, shown verbatim (one script; may span lines). */
	command: Schema.String,
	/** Why the proposer needs it run. */
	why: Schema.String,
	/** The interpreter that runs it (found on the terminal's PATH). */
	shell: CommandShell,
	/** The absolute directory it runs in (checked to exist when proposed). */
	cwd: Schema.String,
	/** Set when the proposed directory did not exist and `cwd` fell back to the home directory. */
	cwdNote: Schema.optionalKey(Schema.String),
	/**
	 * Whether the last lines of its output go back to the proposer with the exit status (default
	 * true). False for commands that print secrets: only the exit status goes back.
	 */
	shareOutput: Schema.Boolean,
	/** The thread that proposed it (the agent's own thread or one of its threads). */
	proposedBy: Schema.String,
	proposedAt: Schema.String,
	/** Set once the user clicked Run (`command.run`); `exitCode` once it ended. */
	run: Schema.optionalKey(CommandRun),
	/** Set when the user declined it (`command.decline`). */
	declined: Schema.optionalKey(
		MutableStruct({
			at: Schema.String,
			by: Schema.optionalKey(Schema.String),
			text: Schema.optionalKey(Schema.String),
		}),
	),
}).annotate({ identifier: "CommandProposal" });
export interface CommandProposal extends Schema.Schema.Type<typeof CommandProposal> {}

/** How an MCP server elicits: a form (`requestedSchema`) or a URL the user opens. */
export const ElicitationMode = Schema.Literals(["form", "url"]).annotate({ identifier: "ElicitationMode" });
export type ElicitationMode = typeof ElicitationMode.Type;

/** The MCP `ElicitResult.action`. */
export const ElicitationAction = Schema.Literals(["accept", "decline", "cancel"]).annotate({
	identifier: "ElicitationAction",
});
export type ElicitationAction = typeof ElicitationAction.Type;

/** A tracked pull request's state on GitHub. */
export const PullRequestState = Schema.Literals(["open", "merged", "closed"]).annotate({
	identifier: "PullRequestState",
});
export type PullRequestState = typeof PullRequestState.Type;

/** A pull request's CI: the head commit's check rollup (`none` without checks). */
export const PullRequestChecks = Schema.Literals(["pending", "passing", "failing", "none"]).annotate({
	identifier: "PullRequestChecks",
});
export type PullRequestChecks = typeof PullRequestChecks.Type;

/** GitHub's review decision. */
export const PullRequestReview = Schema.Literals(["none", "requested", "changes_requested", "approved"]).annotate({
	identifier: "PullRequestReview",
});
export type PullRequestReview = typeof PullRequestReview.Type;

/** Whether GitHub would merge it now (`blocked`: branch protection, behind, or checks required). */
export const PullRequestMergeable = Schema.Literals(["clean", "conflict", "blocked", "unknown"]).annotate({
	identifier: "PullRequestMergeable",
});
export type PullRequestMergeable = typeof PullRequestMergeable.Type;

/**
 * What a pull request needs, derived by helmd from its GitHub state (`src/daemon/pulls`), so the
 * app, the CLI and the agent tools agree. Only `changes` and `merge` raise a needs-you item; the
 * rest show as a chip. `unknown` until the first poll.
 */
export const PullRequestAttention = Schema.Literals([
	"changes",
	"merge",
	"draft",
	"failing",
	"conflict",
	"waiting",
	"merged",
	"closed",
	"unknown",
]).annotate({ identifier: "PullRequestAttention" });
export type PullRequestAttention = typeof PullRequestAttention.Type;

/** How helmd learned about a pull request: the `pull_request` tool, or a `gh pr create` it saw. */
export const PullRequestVia = Schema.Literals(["tool", "detected"]).annotate({ identifier: "PullRequestVia" });
export type PullRequestVia = typeof PullRequestVia.Type;

/**
 * A needs-you item raised by a tracked pull request (`DigestItem.pullRequest`, set by helmd): the
 * app draws it as a PR card (Open on GitHub, Review guide, and for `changes` Ask to address).
 */
export const DigestPullRequest = MutableStruct({
	repo: Schema.String,
	number: Schema.Finite,
	url: Schema.String,
	/** `changes` or `merge`. */
	attention: PullRequestAttention,
	title: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestPullRequest" });
export interface DigestPullRequest extends Schema.Schema.Type<typeof DigestPullRequest> {}

/**
 * A needs-you item that stands for an MCP elicitation (`DigestItem.elicitation`, set by helmd from
 * `elicitation.open`): its answer goes to the waiting thread as `elicitation.answered`, not to the
 * agent.
 */
export const DigestElicitation = MutableStruct({
	/** The thread whose MCP call is waiting. */
	threadId: Schema.String,
	/** The MCP server's name (as in the thread's mcp.json). */
	server: Schema.String,
	mode: ElicitationMode,
}).annotate({ identifier: "DigestElicitation" });
export interface DigestElicitation extends Schema.Schema.Type<typeof DigestElicitation> {}

/**
 * Where a needs-you item was asked (`DigestItem.source`), set by helmd when an agent or threads
 * thread adds it: the thread whose turn added it and the newest entry of its session then (the
 * assistant message that called the tool), so the app can open the conversation at that point,
 * and the feed reply that turn produced.
 */
export const NeedsYouSource = MutableStruct({
	threadId: Schema.String,
	/** Pi session entry id (`TranscriptItem.entryId`). Absent when the session could not be read. */
	entryId: Schema.optionalKey(Schema.String),
	/**
	 * Agent threads only: the event seq of the `agent.reply` the asking turn ended with
	 * (`HelmReplyDetails.seq`), stamped by helmd when that reply is published, so the app can flag
	 * the feed exchange that raised the item. Absent until then, and when the turn sent no reply.
	 */
	replySeq: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "NeedsYouSource" });
export interface NeedsYouSource extends Schema.Schema.Type<typeof NeedsYouSource> {}

export const DigestItem = MutableStruct({
	id: Schema.String,
	text: Schema.String,
	threadId: Schema.optionalKey(Schema.String),
	link: Schema.optionalKey(Schema.String),
	/**
	 * Needs-you items only: why this is asked, what each choice changes, and what the agent
	 * recommends; a few sentences of Markdown, at most `NEEDS_YOU_CONTEXT_MAX` characters. Kept from
	 * the open item with the same id when a later input leaves it out.
	 */
	context: Schema.optionalKey(Schema.String),
	/** Needs-you items only: where it was asked (set by helmd; see `NeedsYouSource`). */
	source: Schema.optionalKey(NeedsYouSource),
	/**
	 * Needs-you items only: choices the agent offers (the user picks one, like a question dialog).
	 * At most `NEEDS_YOU_OPTIONS_MAX`, labels unique (case-insensitive).
	 */
	options: Schema.optionalKey(Schema.mutable(Schema.Array(NeedsYouOption))),
	/**
	 * Needs-you items only: whether the user may answer in their own words. Default true; false
	 * needs `options` (the user must pick one).
	 */
	allowText: Schema.optionalKey(Schema.Boolean),
	/** Needs-you items only: when the item was first added (set by helmd). */
	askedAt: Schema.optionalKey(Schema.String),
	/**
	 * Needs-you items only: when the user parked the item (`needsYou.park`), set by helmd. A parked
	 * item is set aside: still open and answerable, but out of the counts, notifications and the
	 * "waiting on you" status. Kept when the agent updates or re-adds the item.
	 */
	parkedAt: Schema.optionalKey(Schema.String),
	/**
	 * Needs-you items only: the user's answer (`needsYou.answer`), set by helmd. The item stays open
	 * ("answered, waiting for the agent") until the agent resolves it. Cleared when the agent
	 * rewords the item (a new question).
	 */
	answer: Schema.optionalKey(NeedsYouAnswer),
	/**
	 * Needs-you items only: a shell command an agent or thread proposes for the user to run
	 * (`command.propose`, DESIGN.md "Proposed commands"), set by helmd. Such an item is a command
	 * card (Run, Copy, Decline) instead of a question; it resolves by itself when the run ends.
	 */
	command: Schema.optionalKey(CommandProposal),
	/** Needs-you items only: the MCP elicitation it stands for (`elicitation.open`), set by helmd. */
	elicitation: Schema.optionalKey(DigestElicitation),
	/** Needs-you items only: the pull request that raised it (`src/daemon/pulls`), set by helmd. */
	pullRequest: Schema.optionalKey(DigestPullRequest),
	/**
	 * Needs-you items only: a thread asks to use the computer (`computer.acquire`, DESIGN.md
	 * "Computer use"), set by helmd. Only the user answers it; the answer grants or denies the
	 * screen lease and goes to no agent.
	 */
	computer: Schema.optionalKey(DigestComputer),
	/**
	 * Needs-you items only: the merge that one of the options does (`MergeOffer`, DESIGN.md "Merge on
	 * pick"), checked and set by helmd. Only the user's pick starts it.
	 */
	merge: Schema.optionalKey(DigestMerge),
}).annotate({ identifier: "DigestItem" });
export interface DigestItem extends Schema.Schema.Type<typeof DigestItem> {}
export const COMMAND_SHELLS: readonly CommandShell[] = ["zsh", "bash", "sh"];

/** Limits of a proposed command. */
export const COMMAND_MAX_CHARS = 8000;
export const COMMAND_WHY_MAX_CHARS = 2000;
/** How much output goes back to the proposer: at most this many lines, and characters. */
export const COMMAND_TAIL_LINES = 40;
export const COMMAND_TAIL_CHARS = 3000;

export const NeedsYouOutcome = Schema.Literals(["resolved", "dropped"]).annotate({ identifier: "NeedsYouOutcome" });
export type NeedsYouOutcome = typeof NeedsYouOutcome.Type;

/**
 * A needs-you item that left the agent's open list, kept by helmd (`needsYou.history`,
 * `DigestChangedEvent.resolved`) so a card shown in Orchestrator earlier still knows how it ended,
 * after the 10-item `done` list moved on and across restarts. helmd keeps the newest
 * `NEEDS_YOU_HISTORY_MAX` per agent in `agents/<slug>/needs-you-history.json`.
 */
export const NeedsYouRecord = MutableStruct({
	agentId: Schema.String,
	itemId: Schema.String,
	/** The item's text when it left the list. */
	text: Schema.String,
	/**
	 * - `resolved`: the agent dealt with it (`needs_you resolve`, or a `digest_set` that moved it to
	 *   `done` or left out an answered item).
	 * - `dropped`: no longer needed (`needs_you resolve` with `drop`, or a `digest_set` that left out
	 *   an unanswered item without listing it as done).
	 */
	outcome: NeedsYouOutcome,
	/** How it left: the `needs_you` tool (`digest.needsYou`) or a whole-digest `digest_set`. */
	via: Schema.Literals(["needsYou", "digest"]),
	/** The user's answer, when they had answered it. */
	answer: Schema.optionalKey(NeedsYouAnswer),
	/** A proposed command's item: the proposal as it ended (with its run, or declined). */
	command: Schema.optionalKey(CommandProposal),
	askedAt: Schema.optionalKey(Schema.String),
	resolvedAt: Schema.String,
}).annotate({ identifier: "NeedsYouRecord" });
export interface NeedsYouRecord extends Schema.Schema.Type<typeof NeedsYouRecord> {}

export const NEEDS_YOU_HISTORY_MAX = 200;

export const NEEDS_YOU_OPTIONS_MAX = 6;
export const NEEDS_YOU_LABEL_MAX = 60;
export const NEEDS_YOU_DESCRIPTION_MAX = 400;
export const NEEDS_YOU_CONTEXT_MAX = 2000;

/**
 * One place an agent's project is deployed. Keyed by `label` (case-insensitive), or by `url`
 * when it has no label: setting "prod" again replaces the old prod entry instead of adding one.
 */
export const Deployment = MutableStruct({
	/** An absolute http(s) URL. */
	url: Schema.String,
	/** Short name, e.g. "prod", "staging", "docs". */
	label: Schema.optionalKey(Schema.String),
	/** Where it runs, e.g. "Cloudflare Workers (devtools-fm)". */
	env: Schema.optionalKey(Schema.String),
	/** One line, e.g. "deployed from main at 1a2b3c". */
	note: Schema.optionalKey(Schema.String),
	updatedAt: Schema.String,
}).annotate({ identifier: "Deployment" });
export interface Deployment extends Schema.Schema.Type<typeof Deployment> {}

/**
 * A pull request an agent's work opened (`Digest.pullRequests`, helmd-owned: `digest.pullRequest`
 * and the poller write it). Keyed by `repo` + `number`. The GitHub fields are absent until the
 * first poll.
 */
export const PullRequest = MutableStruct({
	/** "owner/name". */
	repo: Schema.String,
	number: Schema.Finite,
	/** https://github.com/<owner>/<name>/pull/<number> */
	url: Schema.String,
	title: Schema.optionalKey(Schema.String),
	/** The thread whose work it is (its review guide is `helm://review/<threadId>`). */
	threadId: Schema.optionalKey(Schema.String),
	taskId: Schema.optionalKey(Schema.String),
	/** One line from the agent. */
	note: Schema.optionalKey(Schema.String),
	via: PullRequestVia,
	state: PullRequestState,
	draft: Schema.optionalKey(Schema.Boolean),
	checks: Schema.optionalKey(PullRequestChecks),
	review: Schema.optionalKey(PullRequestReview),
	mergeable: Schema.optionalKey(PullRequestMergeable),
	/** Unresolved review threads started by someone other than the user or a bot. */
	unresolvedThreads: Schema.optionalKey(Schema.Finite),
	attention: PullRequestAttention,
	registeredAt: Schema.String,
	/** GitHub's `updatedAt` at the last poll. */
	ghUpdatedAt: Schema.optionalKey(Schema.String),
	/** When a poll last changed it. */
	polledAt: Schema.optionalKey(Schema.String),
	/** When it was merged or closed (helmd prunes such entries after `PULL_REQUEST_KEEP_DAYS`). */
	closedAt: Schema.optionalKey(Schema.String),
	/** Why the last poll failed ("gh is not logged in"); cleared by the next good one. */
	error: Schema.optionalKey(Schema.String),
	/** The open needs-you item it raised (`changes` or `merge`). */
	itemId: Schema.optionalKey(Schema.String),
	/**
	 * What last raised an item ("merge", or "changes:<newest review activity>"): the same signal
	 * does not raise one again once its item was resolved. Cleared when the PR leaves that state.
	 */
	notified: Schema.optionalKey(Schema.String),
	/** The commits whose failing CI the agent was told about, newest last (`CI_FAILED_COMMITS_MAX`). */
	ciFailedCommits: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "PullRequest" });
export interface PullRequest extends Schema.Schema.Type<typeof PullRequest> {}

/** Per-agent structured digest; the source of truth for DIGEST.md. */
export const Digest = MutableStruct({
	/** One line, at most `DIGEST_HEADLINE_MAX` characters. */
	headline: Schema.String,
	/** Decisions and blockers that are the user's. */
	needsYou: Schema.mutable(Schema.Array(DigestItem)),
	inProgress: Schema.mutable(Schema.Array(DigestItem)),
	/**
	 * Recent outcomes without a task, newest first (`digest.done` puts new ones on top); helmd
	 * keeps the first (newest) `DIGEST_DONE_MAX`. Done tasks carry their own `outcome`. Resolved
	 * needs-you items do not come here (older files may hold some; helmd filters them out on load).
	 */
	done: Schema.mutable(Schema.Array(DigestItem)),
	updatedAt: Schema.String,
	/**
	 * Where the agent's project is live (helmd-owned: set with `digest.deployment`, never by
	 * `digest.set`, which keeps the stored list). Omitted when there are none.
	 */
	deployments: Schema.optionalKey(Schema.mutable(Schema.Array(Deployment))),
	/**
	 * Pull requests the agent's work opened, newest first (helmd-owned: `digest.pullRequest`, the
	 * `gh pr create` detector and the poller; never `digest.set`). Omitted when there are none.
	 */
	pullRequests: Schema.optionalKey(Schema.mutable(Schema.Array(PullRequest))),
}).annotate({ identifier: "Digest" });
export interface Digest extends Schema.Schema.Type<typeof Digest> {}

export const DIGEST_HEADLINE_MAX = 100;
export const DIGEST_DONE_MAX = 10;
export const DeploymentInput = MutableStruct(Struct.omit(Deployment.fields, ["updatedAt"])).annotate({
	identifier: "DeploymentInput",
});
export type DeploymentInput = typeof DeploymentInput.Type;
/** At most this many deployments per agent; setting one more drops the oldest. */
export const DEPLOYMENTS_MAX = 8;
export const DEPLOYMENT_LABEL_MAX = 24;
export const DEPLOYMENT_URL_MAX = 2000;
export const DEPLOYMENT_TEXT_MAX = 200;
/** At most this many pull requests per agent; registering one more drops the oldest merged or closed one. */
export const PULL_REQUESTS_MAX = 20;
/** At most this many commits per pull request in `PullRequest.ciFailedCommits`; the oldest go first. */
export const CI_FAILED_COMMITS_MAX = 20;
/** Merged and closed pull requests stay this long, then helmd prunes them. */
export const PULL_REQUEST_KEEP_DAYS = 30;
export const PullRequestInput = MutableStruct({
	/** https://github.com/<owner>/<name>/pull/<number>; or pass `repo` and `number`. */
	url: Schema.optionalKey(Schema.String),
	repo: Schema.optionalKey(Schema.String),
	number: Schema.optionalKey(Schema.Finite),
	threadId: Schema.optionalKey(Schema.String),
	taskId: Schema.optionalKey(Schema.String),
	note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "PullRequestInput" });
export interface PullRequestInput extends Schema.Schema.Type<typeof PullRequestInput> {}
export const DigestItemInput = MutableStruct({
	id: Schema.optionalKey(Schema.String),
	text: Schema.String,
	threadId: Schema.optionalKey(Schema.String),
	link: Schema.optionalKey(Schema.String),
	/** Needs-you items only (see `DigestItem.options`). Kept from the open item with the same id when omitted. */
	options: Schema.optionalKey(Schema.mutable(Schema.Array(NeedsYouOption))),
	allowText: Schema.optionalKey(Schema.Boolean),
	/** Needs-you items only (see `DigestItem.context`). Kept from the open item with the same id when omitted. */
	context: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DigestItemInput" });
export interface DigestItemInput extends Schema.Schema.Type<typeof DigestItemInput> {}

/** A digest as an agent submits it: item ids are optional and assigned by helmd. */
export const DigestInput = MutableStruct({
	headline: Schema.String,
	needsYou: Schema.optionalKey(Schema.mutable(Schema.Array(DigestItemInput))),
	inProgress: Schema.optionalKey(Schema.mutable(Schema.Array(DigestItemInput))),
	done: Schema.optionalKey(Schema.mutable(Schema.Array(DigestItemInput))),
}).annotate({ identifier: "DigestInput" });
export interface DigestInput extends Schema.Schema.Type<typeof DigestInput> {}

/**
 * What a task is doing, derived:
 * - `blocked` / `ready`: pending, with / without an unfinished blocker;
 * - `running`, `needs_input`, `stopped`: active, from its thread (`interrupted` counts as running);
 * - `reported`: active, its thread is idle after a run: the agent should review and accept it;
 * - `failed`: active, its thread is in `error`;
 * - `delivered`: finished, waiting for the user to accept it (it does not unblock dependents);
 * - `done`, `cancelled`: the stored status.
 */
export const TASK_PHASES = [
	"needs_input",
	"failed",
	"reported",
	"delivered",
	"stopped",
	"running",
	"ready",
	"blocked",
	"done",
	"cancelled",
] as const;
export const TaskPhase = Schema.Literals(TASK_PHASES).annotate({ identifier: "TaskPhase" });
export type TaskPhase = typeof TaskPhase.Type;

/** Counts by phase, for the sidebar and status lines. */
export const TaskCounts = Schema.Record(TaskPhase, Schema.mutableKey(Schema.optionalKey(Schema.Finite))).annotate({
	identifier: "TaskCounts",
});
export type TaskCounts = typeof TaskCounts.Type;

/**
 * The costume of a procedural avatar: a hat, a chest item and the outfit hue (degrees), and what
 * the app's character creator adds: the hair colour, face, body and palette (absent: the seed's
 * hair, the plain face, the regular body, the classic palette). Unknown names draw nothing.
 */
export const AgentAvatarTraits = MutableStruct({
	hat: Schema.String,
	item: Schema.String,
	hue: Schema.Finite,
	hair: Schema.optionalKey(Schema.String),
	face: Schema.optionalKey(Schema.String),
	body: Schema.optionalKey(Schema.String),
	palette: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentAvatarTraits" });
export interface AgentAvatarTraits extends Schema.Schema.Type<typeof AgentAvatarTraits> {}

/**
 * An agent's avatar, `agents/<id>/avatar.json`: a 16×16 pixel character drawn by the app from the
 * agent's name, `seed` (a reroll adds one) and `traits` (absent: derived from the name and purpose).
 */
export const AgentAvatar = MutableStruct({
	kind: Schema.Literal("procedural"),
	seed: Schema.Finite,
	traits: Schema.optionalKey(AgentAvatarTraits),
}).annotate({ identifier: "AgentAvatar" });
export interface AgentAvatar extends Schema.Schema.Type<typeof AgentAvatar> {}

/** A quiet thread as the app's quiet-work line shows it (docs/DESIGN.md "Quiet threads"). */
export const QuietThread = MutableStruct({
	threadId: Schema.String,
	name: Schema.String,
	/** ISO time of its last activity. */
	since: Schema.String,
	/** It did not answer helmd's status check (a needs-you item says so). */
	graduated: Schema.optionalKey(Schema.Literal(true)),
}).annotate({ identifier: "QuietThread" });
export interface QuietThread extends Schema.Schema.Type<typeof QuietThread> {}

/** One agent's line in the global roll-up. */
export const AgentDigest = MutableStruct({
	agentId: Schema.String,
	name: Schema.String,
	alias: Schema.optionalKey(Schema.String),
	/**
	 * Prefixes its task and thread ids use besides its id (`telos` for `telos-157` once plato was
	 * renamed telos), from its stored records, oldest first. Absent when it has none.
	 */
	idPrefixes: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	state: AgentState,
	digest: Digest,
	/** Thread + agent threads currently `running`. */
	running: Schema.Finite,
	/** Threads currently `needs_input`. */
	needsInput: Schema.Finite,
	/** State of the agent's own thread. */
	agentThreadState: ThreadState,
	/** The agent's own thread is `interrupted` waiting for the network (`Thread.waitingForNetwork`). */
	agentWaitingForNetwork: Schema.optionalKey(Schema.Literal(true)),
	/** The agent's own thread is in `error`: its `Thread.error` (e.g. "Pi refused the message: …"). */
	agentThreadError: Schema.optionalKey(Schema.String),
	/** The agent's tasks by phase, done and cancelled left out (docs/design/tasks.md). Absent when it has none. */
	taskCounts: Schema.optionalKey(TaskCounts),
	/** Latest of the agent's thread turns, thread updates and digest change (ISO time). Absent when none is known. */
	lastActivityAt: Schema.optionalKey(Schema.String),
	/** The avatar to draw: `avatar.json` (seed 0 when missing), its traits filled in from the name and purpose. */
	avatar: Schema.optionalKey(AgentAvatar),
	/** Its quiet threads the app's quiet-work line shows (`quietShows`), quiet longest first. Absent when none. */
	quietThreads: Schema.optionalKey(Schema.mutable(Schema.Array(QuietThread))),
}).annotate({ identifier: "AgentDigest" });
export interface AgentDigest extends Schema.Schema.Type<typeof AgentDigest> {}

/** How a message is delivered to a thread (see DESIGN.md "Delivery"). */
export const DeliveryMode = Schema.Literals(["queue", "steer", "interrupt"]).annotate({ identifier: "DeliveryMode" });
export type DeliveryMode = typeof DeliveryMode.Type;
export const DELIVERY_MODES: readonly DeliveryMode[] = ["queue", "steer", "interrupt"];

/**
 * What happened to a delivered message.
 * - `started`: the thread was idle (or had no process) and a turn started.
 * - `queued`: Pi `follow_up` on a running thread.
 * - `steered`: Pi `steer` on a running thread.
 * - `interrupted`: the run was aborted and a new turn started with the message.
 * - `waiting`: `limits.maxRunningThreads` was reached; the turn starts when a slot frees up.
 */
export const DeliveryOutcome = Schema.Literals(["started", "queued", "steered", "interrupted", "waiting"]).annotate({
	identifier: "DeliveryOutcome",
});
export type DeliveryOutcome = typeof DeliveryOutcome.Type;

export const Weekday = Schema.Literals(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]).annotate({
	identifier: "Weekday",
});
export type Weekday = typeof Weekday.Type;

export const ScheduleSpec = Schema.Union([
	MutableStruct({
		kind: Schema.Literal("interval"),
		everyMinutes: Schema.Finite,
		startAt: Schema.optionalKey(Schema.String),
	}),
	MutableStruct({
		kind: Schema.Literal("daily"),
		time: Schema.String,
		days: Schema.optionalKey(Schema.mutable(Schema.Array(Weekday))),
	}),
	MutableStruct({
		kind: Schema.Literal("once"),
		at: Schema.String,
	}),
]).annotate({ identifier: "ScheduleSpec" });
export type ScheduleSpec = typeof ScheduleSpec.Type;

export const Schedule = MutableStruct({
	id: Schema.String,
	agentId: Schema.String,
	/** Message sent to the agent when it fires. */
	task: Schema.String,
	spec: ScheduleSpec,
	enabled: Schema.Boolean,
	nextRunAt: Schema.optionalKey(Schema.String),
	lastRunAt: Schema.optionalKey(Schema.String),
	createdAt: Schema.String,
	updatedAt: Schema.String,
}).annotate({ identifier: "Schedule" });
export interface Schedule extends Schema.Schema.Type<typeof Schedule> {}

/** Which router step decided (DESIGN.md "The router"). */
/** `router`: helmd's one-call router decided (`router.mode` "direct" or "hybrid", `routing.suggest`). */
export const RoutingStep = Schema.Literals(["command", "address", "classifier", "escalation", "router"]).annotate({
	identifier: "RoutingStep",
});
export type RoutingStep = typeof RoutingStep.Type;

/** Target of a routing decision: an agent id, `helm` (Helm itself), or `unclear`. */
export const RouteTarget = Schema.String.annotate({ identifier: "RouteTarget" });
export type RouteTarget = typeof RouteTarget.Type;
export const ROUTE_HELM = "helm";
export const ROUTE_UNCLEAR = "unclear";

export const RoutingDecisionRecord = MutableStruct({
	kind: Schema.Literal("decision"),
	time: Schema.String,
	/** Id of the user message (also used by `agent.send` and `agent.reply`). */
	messageId: Schema.String,
	text: Schema.String,
	step: RoutingStep,
	/** Agent id, `helm`, or `unclear`. For escalation: what the Orchestrator model decided, if anything. */
	target: Schema.optionalKey(RouteTarget),
	mode: Schema.optionalKey(DeliveryMode),
	/** Classifier probabilities by label, when the classifier ran. */
	scores: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Finite))),
	/** Classifier label and model, e.g. "clef" and "cloudflare-workers-ai/@cf/cloudflare/clef-flash". */
	classifier: Schema.optionalKey(
		MutableStruct({
			label: Schema.String,
			model: Schema.optionalKey(Schema.String),
			latencyMs: Schema.optionalKey(Schema.Finite),
			error: Schema.optionalKey(Schema.String),
		}),
	),
	note: Schema.optionalKey(Schema.String),
	/** Images of the message (references), so `routing.correct` resends them too. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
	/**
	 * Split messages (src/protocol/split.ts): this record is part `part` (1-based) of `parts`, all
	 * under the same `messageId`. `text` is the part (shared preamble and segment), `message` the
	 * whole message the agent also got for context.
	 */
	part: Schema.optionalKey(Schema.Finite),
	parts: Schema.optionalKey(Schema.Finite),
	message: Schema.optionalKey(Schema.String),
	/**
	 * The router did not know and sent the message to the agent the user last wrote to (step
	 * "router", `routing.suggest`'s sticky fallback). The feed marks it and offers a move.
	 */
	guessed: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "RoutingDecisionRecord" });
export interface RoutingDecisionRecord extends Schema.Schema.Type<typeof RoutingDecisionRecord> {}

/**
 * What helmd's one-call router (`routing.suggest`) answered for a message, written by helmd on every
 * call: in `router.mode` "shadow" it is only a comparison (`helm routing report` matches it against
 * where the message went), in "direct" and "hybrid" the Orchestrator extension also routes by it and logs
 * a decision (in "hybrid" only an agent id is routed; anything else goes to the Orchestrator agent).
 */
export const RoutingSuggestionRecord = MutableStruct({
	kind: Schema.Literal("suggestion"),
	time: Schema.String,
	messageId: Schema.String,
	text: Schema.String,
	/** `router.mode` when it was asked. */
	mode: Schema.Literals(["shadow", "direct", "hybrid"]),
	/**
	 * Final answer: an agent id (the model's or, in "shadow" and "direct", the sticky one), `helm`
	 * (for the Orchestrator agent: create an agent, a question about Helm or all agents, or no agents),
	 * or `unclear`.
	 */
	target: RouteTarget,
	/** What the model said, before the fallback: an agent id, `unclear`, or absent when the call failed. */
	modelTarget: Schema.optionalKey(RouteTarget),
	/** `target` is the sticky agent, not the model's pick. */
	guessed: Schema.optionalKey(Schema.Boolean),
	/**
	 * `helm` in `target` means the Orchestrator agent (the model answered `new` or `dispatch`, or there
	 * are no agents), not an agent whose id is `helm`. Records written before it existed leave it out.
	 */
	forDispatch: Schema.optionalKey(Schema.Boolean),
	/** "provider/id". */
	model: Schema.String,
	/** Wall time of the call, Pi start included. */
	latencyMs: Schema.Finite,
	costUsd: Schema.optionalKey(Schema.Finite),
	error: Schema.optionalKey(Schema.String),
	/** The model's few words of why. */
	why: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "RoutingSuggestionRecord" });
export interface RoutingSuggestionRecord extends Schema.Schema.Type<typeof RoutingSuggestionRecord> {}

export const RoutingCorrectionRecord = MutableStruct({
	kind: Schema.Literal("correction"),
	time: Schema.String,
	messageId: Schema.optionalKey(Schema.String),
	text: Schema.String,
	fromAgentId: Schema.optionalKey(Schema.String),
	toAgentId: Schema.String,
	/** The part of a split message that moved (`RoutingDecisionRecord.part`). */
	part: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "RoutingCorrectionRecord" });
export interface RoutingCorrectionRecord extends Schema.Schema.Type<typeof RoutingCorrectionRecord> {}

export const RoutingRecord = Schema.Union([
	RoutingDecisionRecord,
	RoutingCorrectionRecord,
	RoutingSuggestionRecord,
]).annotate({ identifier: "RoutingRecord" });
export type RoutingRecord = typeof RoutingRecord.Type;

export const TranscriptToolCall = MutableStruct({
	id: Schema.String,
	name: Schema.String,
	args: Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown)),
}).annotate({ identifier: "TranscriptToolCall" });
export interface TranscriptToolCall extends Schema.Schema.Type<typeof TranscriptToolCall> {}

export const TranscriptUsage = MutableStruct({
	input: Schema.Finite,
	output: Schema.Finite,
	cacheRead: Schema.Finite,
	cacheWrite: Schema.Finite,
	costUsd: Schema.Finite,
}).annotate({ identifier: "TranscriptUsage" });
export interface TranscriptUsage extends Schema.Schema.Type<typeof TranscriptUsage> {}

/** One item of a thread transcript, read from the Pi session file. */
export const TranscriptItem = MutableStruct({
	/** Pi session entry id; a durable cursor (`thread.read` `sinceEntryId`). */
	entryId: Schema.String,
	timestamp: Schema.String,
	role: Schema.Literals(["user", "assistant", "tool", "custom", "summary"]),
	text: Schema.String,
	/**
	 * Set when `text` was cut (it then ends with `…`): the length of the full text. The reader
	 * caps items (`thread.read` `maxItemChars`), so a long message must say it is incomplete.
	 */
	textChars: Schema.optionalKey(Schema.Finite),
	toolName: Schema.optionalKey(Schema.String),
	isError: Schema.optionalKey(Schema.Boolean),
	/** Custom messages: Pi's `customType`. */
	customType: Schema.optionalKey(Schema.String),
	/** Tool results: the call it answers (`TranscriptToolCall.id`). */
	toolCallId: Schema.optionalKey(Schema.String),
	/** Tool results: how long the tool ran. Assistant messages: how long the model took. */
	durationMs: Schema.optionalKey(Schema.Finite),
	/** Tool results of `edit`: the unified diff Pi produced. */
	diff: Schema.optionalKey(Schema.String),
	/** Tool results: the images the tool returned (Read of a PNG, a screenshot), stored once by helmd. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
	/** Assistant messages: the model's thinking text, when it wrote any. */
	thinking: Schema.optionalKey(Schema.String),
	/** Assistant messages: the tool calls it made, with their arguments (long strings cut). */
	toolCalls: Schema.optionalKey(Schema.mutable(Schema.Array(TranscriptToolCall))),
	model: Schema.optionalKey(Schema.String),
	/** Assistant messages: tokens and cost of that one model call. */
	usage: Schema.optionalKey(TranscriptUsage),
	/** Assistant messages: `stop`, `toolUse`, `error`, `aborted`, … */
	stopReason: Schema.optionalKey(Schema.String),
	errorMessage: Schema.optionalKey(Schema.String),
	/** Compaction summaries: the context size before compacting. */
	tokensBefore: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "TranscriptItem" });
export interface TranscriptItem extends Schema.Schema.Type<typeof TranscriptItem> {}
