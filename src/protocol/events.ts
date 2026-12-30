/**
 * Helm events: the lines of `events.jsonl` and the payload of `event` notifications.
 * helmd assigns `seq` (monotonic, starting at 1, never reused) and `time` when it appends.
 */

import * as Schema from "effect/Schema";
import {
	Artifact,
	ArtifactComment,
	ArtifactVersion,
	DecisionAnswer,
	DecisionsCancelled,
	OutputFile,
} from "./artifacts.ts";
import { ImageRef } from "./attachments.ts";
import { PendingRestart } from "./config.ts";
import { Handoff } from "./handoffs.ts";
import { ComputerChange, ScreenLease } from "./computer.ts";
import { LeaseView } from "./lease.ts";
import { MergePhase } from "./merge.ts";
import {
	Agent,
	ThreadModelChoice,
	CommandProposal,
	DeliveryMode,
	DeliveryOutcome,
	Digest,
	ElicitationAction,
	NeedsYouRecord,
	Schedule,
	Thread,
	ThreadPause,
	ThreadProgress,
	ThreadBackground,
	ThreadQuiet,
	ThreadState,
	ThreadUsage,
} from "./model.ts";
import { NetworkStatus } from "./network.ts";
import { MutableStruct } from "./schema.ts";
import { Task } from "./tasks.ts";
import { TransferDirection, TransferOffer } from "./transfer.ts";

const EventBase = MutableStruct({
	seq: Schema.Finite,
	/** ISO 8601. */
	time: Schema.String,
	/** Set on every event about an agent or one of its threads; used by subscription filters. */
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
});

/** helmd started; `interrupted` lists threads that were running when it last stopped. */
export const DaemonStartedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("daemon.started"),
	pid: Schema.Finite,
	version: Schema.String,
	interrupted: Schema.mutable(Schema.Array(Schema.String)),
	/**
	 * Threads a draining restart paused (`Thread.pausedForRestart`): they resume by themselves now,
	 * with a `[helm]` note, and their agents get no report about it. Absent from older helmd.
	 */
	resumed: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "DaemonStartedEvent" });
export interface DaemonStartedEvent extends Schema.Schema.Type<typeof DaemonStartedEvent> {}

/**
 * A restart was asked for, moved on, or was dropped (`daemon.restart`, live reload; `PendingRestart`
 * has the timeline). Published when it is scheduled, when it starts pausing threads, when what it
 * waits for changes, and when it is cancelled or happens. `waiting` and `draining` come only from
 * a helmd before first-class pauses.
 */
export const DaemonRestartEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("daemon.restart"),
	phase: Schema.Literals(["scheduled", "waiting", "draining", "pausing", "cancelled", "restarting"]),
	/** The restart as `status.daemon.pendingRestart` shows it; absent once cancelled or restarting. */
	pending: Schema.optionalKey(PendingRestart),
	reason: Schema.String,
}).annotate({ identifier: "DaemonRestartEvent" });
export interface DaemonRestartEvent extends Schema.Schema.Type<typeof DaemonRestartEvent> {}

export const DaemonStoppingEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("daemon.stopping"),
	reason: Schema.String,
}).annotate({ identifier: "DaemonStoppingEvent" });
export interface DaemonStoppingEvent extends Schema.Schema.Type<typeof DaemonStoppingEvent> {}

export const AgentChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("agent.changed"),
	agentId: Schema.String,
	change: Schema.Literals(["created", "updated", "archived", "unarchived", "deleted"]),
	/** The agent after the change (before it, for `deleted`). */
	agent: Agent,
	/** Set on an `updated` that changed the name or alias: what they were before. */
	renamedFrom: Schema.optionalKey(
		MutableStruct({
			name: Schema.String,
			alias: Schema.optionalKey(Schema.String),
		}),
	),
	/** Set on an `updated` where the agent allowed a model for its threads itself (`thread_model_allow`). */
	threadModelAllowed: Schema.optionalKey(ThreadModelChoice),
}).annotate({ identifier: "AgentChangedEvent" });
export interface AgentChangedEvent extends Schema.Schema.Type<typeof AgentChangedEvent> {}

/** A message was delivered to an agent (from the user via Orchestrator or CLI, a schedule, or a report). */
export const AgentMessageEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("agent.message"),
	agentId: Schema.String,
	threadId: Schema.String,
	messageId: Schema.String,
	text: Schema.String,
	source: Schema.Literals(["user", "schedule", "report", "system"]),
	mode: DeliveryMode,
	delivery: DeliveryOutcome,
	/** Images that went with the message: references only, the bytes are in `<HELM_HOME>/attachments/`. */
	images: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
	/**
	 * The agent runs on another machine (its lease holder): the message went to its inbox in the state
	 * repo for that machine to deliver (`delivery` is then "queued"). The machine id, or "its next
	 * machine" during a handover from here.
	 */
	forwardedTo: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "AgentMessageEvent" });
export interface AgentMessageEvent extends Schema.Schema.Type<typeof AgentMessageEvent> {}

/**
 * An open question (DESIGN.md "Open questions"): a user message whose reply deferred the answer
 * (the agent started or messaged threads in that turn), until the agent answers it.
 */
export const ReplyQuestion = MutableStruct({
	/** The user message it is about (`agent.message.messageId`, Orchestrator's `helm-routed` id). */
	messageId: Schema.String,
	/** `open`: this reply deferred the answer. `answered`: this reply is the answer. */
	status: Schema.Literals(["open", "answered"]),
	/** The user's message, truncated. */
	text: Schema.String,
	/** When the user asked (ISO 8601). */
	askedAt: Schema.String,
	/** The threads the answer waits on (started or messaged while it was open). */
	threadIds: Schema.mutable(Schema.Array(Schema.String)),
	/** `answered`: the reply that deferred it, truncated. */
	ack: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReplyQuestion" });
export interface ReplyQuestion extends Schema.Schema.Type<typeof ReplyQuestion> {}

/**
 * An agent's turn settled with a reply. Orchestrator shows it when `inReplyToUser` is true,
 * `needsYouChanged` is true, or it answers an open question (`question.status` "answered"); other
 * agent turns only move the digest. Also published, with `question` "answered", when an agent
 * delivers an answer with its `answer_user` tool (`agent.answer`) in the middle of a turn.
 */
export const AgentReplyEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("agent.reply"),
	agentId: Schema.String,
	threadId: Schema.String,
	/** Final assistant text, truncated to LAST_REPLY_MAX_CHARS. */
	text: Schema.String,
	/** The turn answered a message the user sent. */
	inReplyToUser: Schema.Boolean,
	/** `messageId` of the (latest) user message it answers, when `inReplyToUser`. */
	inReplyTo: Schema.optionalKey(Schema.String),
	/** Every user message the run answered, oldest first, when several were queued into one run. */
	inReplyToAll: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** The agent's needs-you list changed during the turn. */
	needsYouChanged: Schema.Boolean,
	/**
	 * Set when the run ended with an error (a provider error after some text): `text` is what the
	 * agent wrote before it failed, and the thread is now in `error`.
	 */
	error: Schema.optionalKey(Schema.String),
	/**
	 * Set when the run was stopped (`thread.stop`) or timed out before it answered: `text` is what
	 * the agent wrote before that (often empty). Published only when it answered user messages, so
	 * their wait ends ("stopped") instead of staying open.
	 */
	stopped: Schema.optionalKey(Schema.Boolean),
	/**
	 * The reply opened a question (it answered a user message and deferred: the agent started or
	 * messaged threads in the turn) or answers one (a later turn, typically on a thread report).
	 */
	question: Schema.optionalKey(ReplyQuestion),
}).annotate({ identifier: "AgentReplyEvent" });

/**
 * An open question closed without a reply that answers it: answered by a reply to a newer user
 * message (`answered`), superseded by a newer question answered directly while none of its threads
 * threads still works (`superseded`), or left open too long (`expired`).
 */
export const QuestionClosedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("question.closed"),
	agentId: Schema.String,
	threadId: Schema.String,
	messageId: Schema.String,
	reason: Schema.Literals(["answered", "superseded", "expired"]),
	/** The user's message, truncated. */
	text: Schema.String,
}).annotate({ identifier: "QuestionClosedEvent" });
export interface QuestionClosedEvent extends Schema.Schema.Type<typeof QuestionClosedEvent> {}
export interface AgentReplyEvent extends Schema.Schema.Type<typeof AgentReplyEvent> {}

export const ThreadCreatedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.created"),
	agentId: Schema.String,
	threadId: Schema.String,
	thread: Thread,
}).annotate({ identifier: "ThreadCreatedEvent" });
export interface ThreadCreatedEvent extends Schema.Schema.Type<typeof ThreadCreatedEvent> {}

/**
 * A thread's state changed. Also published with `state` equal to `prev` ("error") when a thread
 * already in `error` failed to start again, so a message that waited for it is not silent.
 */
export const ThreadStateEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.state"),
	agentId: Schema.String,
	threadId: Schema.String,
	state: ThreadState,
	prev: ThreadState,
	needs: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	/**
	 * helmd's restart paused the thread (`paused`, `pause.reason` `restart`; `interrupted` from a
	 * helmd before first-class pauses), or it resumed after one (`running`).
	 */
	restart: Schema.optionalKey(Schema.Literals(["paused", "resumed"])),
	/** State `paused`: why and since when (`Thread.pause`). */
	pause: Schema.optionalKey(ThreadPause),
	/**
	 * The run failed on a network error and the thread now waits for the network (`interrupted`,
	 * `Thread.waitingForNetwork`), or its resume after that started (`running`).
	 */
	networkWait: Schema.optionalKey(Schema.Literals(["waiting", "resumed"])),
	/** The thread's background commands, when it has any: state `idle` then means it waits on them. */
	background: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadBackground))),
}).annotate({ identifier: "ThreadStateEvent" });
export interface ThreadStateEvent extends Schema.Schema.Type<typeof ThreadStateEvent> {}

/** Any thread's turn settled (agent or thread). For agents, `agent.reply` follows. */
export const ThreadReplyEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.reply"),
	agentId: Schema.String,
	threadId: Schema.String,
	role: Schema.Literals(["agent", "thread"]),
	/** Final assistant text, truncated to LAST_REPLY_MAX_CHARS. */
	text: Schema.String,
	aborted: Schema.Boolean,
	/** Usage of this turn only. */
	usage: ThreadUsage,
}).annotate({ identifier: "ThreadReplyEvent" });
export interface ThreadReplyEvent extends Schema.Schema.Type<typeof ThreadReplyEvent> {}

export const ThreadReportEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.report"),
	agentId: Schema.String,
	threadId: Schema.String,
	title: Schema.String,
	path: Schema.String,
}).annotate({ identifier: "ThreadReportEvent" });
export interface ThreadReportEvent extends Schema.Schema.Type<typeof ThreadReportEvent> {}

/** A thread set its progress line (`thread.progress`). For the user: agents are not woken by it. */
export const ThreadProgressEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.progress"),
	agentId: Schema.String,
	threadId: Schema.String,
	progress: ThreadProgress,
}).annotate({ identifier: "ThreadProgressEvent" });
export interface ThreadProgressEvent extends Schema.Schema.Type<typeof ThreadProgressEvent> {}

/**
 * A work thread went quiet, its status check changed, or it is no longer quiet (`quiet` absent):
 * `Thread.quiet` (docs/DESIGN.md "Quiet threads").
 */
export const ThreadQuietEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.quiet"),
	agentId: Schema.String,
	threadId: Schema.String,
	quiet: Schema.optionalKey(ThreadQuiet),
}).annotate({ identifier: "ThreadQuietEvent" });
export interface ThreadQuietEvent extends Schema.Schema.Type<typeof ThreadQuietEvent> {}

/**
 * The thread's background commands changed: one started, ended, was stopped or was started again.
 * `background` is the new `Thread.background` (absent: none left).
 */
export const ThreadBackgroundEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.background"),
	agentId: Schema.String,
	threadId: Schema.String,
	background: Schema.optionalKey(Schema.mutable(Schema.Array(ThreadBackground))),
}).annotate({ identifier: "ThreadBackgroundEvent" });
export interface ThreadBackgroundEvent extends Schema.Schema.Type<typeof ThreadBackgroundEvent> {}

/**
 * An agent handed something off to another (DESIGN.md "Handoffs"): helmd wrote `handoff.path` in
 * the receiving agent's Drive and delivered it. `agentId` is the receiving agent.
 */
export const AgentHandoffEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("agent.handoff"),
	agentId: Schema.String,
	fromAgentId: Schema.String,
	handoff: Handoff,
}).annotate({ identifier: "AgentHandoffEvent" });
export interface AgentHandoffEvent extends Schema.Schema.Type<typeof AgentHandoffEvent> {}

/** A thread published an artifact version (`artifact.publish`). */
export const ArtifactPublishedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("artifact.published"),
	agentId: Schema.String,
	threadId: Schema.String,
	artifact: Artifact,
	version: ArtifactVersion,
	link: Schema.String,
}).annotate({ identifier: "ArtifactPublishedEvent" });
export interface ArtifactPublishedEvent extends Schema.Schema.Type<typeof ArtifactPublishedEvent> {}

/**
 * helmd finished rendering an HTML artifact version's preview (`ArtifactVersion.preview`): `preview`
 * is the PNG's absolute path, or `failed` is set when it could not render one.
 */
export const ArtifactPreviewEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("artifact.preview"),
	agentId: Schema.String,
	artifactId: Schema.String,
	version: Schema.Finite,
	preview: Schema.optionalKey(Schema.String),
	failed: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ArtifactPreviewEvent" });
export interface ArtifactPreviewEvent extends Schema.Schema.Type<typeof ArtifactPreviewEvent> {}

/**
 * A question on an artifact changed (DESIGN.md "Artifacts", Comments): an agent answered it
 * (`artifact.reply`) or the user followed it up (`artifact.followUp`). `comment` is the whole
 * comment as stored, its replies included. Drafts and revision comments publish no event.
 */
export const ArtifactCommentEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("artifact.comment"),
	agentId: Schema.String,
	artifactId: Schema.String,
	comment: ArtifactComment,
	/** The thread that answered (an `artifact.reply`); absent for the user's follow-up. */
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactCommentEvent" });
export interface ArtifactCommentEvent extends Schema.Schema.Type<typeof ArtifactCommentEvent> {}

/**
 * The user's answer to a `::decision` block changed (DESIGN.md "Artifacts", Decisions):
 * `artifact.decide` saved or took back a draft, or a send delivered it. `answer` is absent when a
 * never-sent draft was taken back. `open` is how many of the latest version's blocks are open.
 */
export const ArtifactDecisionEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("artifact.decision"),
	agentId: Schema.String,
	artifactId: Schema.String,
	blockId: Schema.String,
	answer: Schema.optionalKey(DecisionAnswer),
	open: Schema.Finite,
}).annotate({ identifier: "ArtifactDecisionEvent" });
export interface ArtifactDecisionEvent extends Schema.Schema.Type<typeof ArtifactDecisionEvent> {}

/**
 * The user cancelled the plan in an artifact (`artifact.cancelDecisions`; `cancelled` set) or
 * reopened it (`artifact.reopenDecisions`; no `cancelled`). `open`: the latest version's open
 * blocks now.
 */
export const ArtifactPlanEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("artifact.plan"),
	agentId: Schema.String,
	artifactId: Schema.String,
	cancelled: Schema.optionalKey(DecisionsCancelled),
	open: Schema.Finite,
}).annotate({ identifier: "ArtifactPlanEvent" });
export interface ArtifactPlanEvent extends Schema.Schema.Type<typeof ArtifactPlanEvent> {}

/** A thread declared a file it produced (`output.add`). */
export const OutputAddedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("output.added"),
	agentId: Schema.String,
	threadId: Schema.String,
	file: OutputFile,
}).annotate({ identifier: "OutputAddedEvent" });
export interface OutputAddedEvent extends Schema.Schema.Type<typeof OutputAddedEvent> {}

export const ThreadArchivedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("thread.archived"),
	agentId: Schema.String,
	threadId: Schema.String,
	thread: Thread,
}).annotate({ identifier: "ThreadArchivedEvent" });
export interface ThreadArchivedEvent extends Schema.Schema.Type<typeof ThreadArchivedEvent> {}

export const DigestChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("digest.changed"),
	agentId: Schema.String,
	digest: Digest,
	needsYouChanged: Schema.Boolean,
	/**
	 * Needs-you items this change took off the open list, as helmd recorded them (see
	 * `NeedsYouRecord`). Absent when none left (and from a helmd before the record existed).
	 */
	resolved: Schema.optionalKey(Schema.mutable(Schema.Array(NeedsYouRecord))),
}).annotate({ identifier: "DigestChangedEvent" });
export interface DigestChangedEvent extends Schema.Schema.Type<typeof DigestChangedEvent> {}

/**
 * Tasks of an agent were created or changed (docs/design/tasks.md). `tasks` holds each changed
 * task as it is now; `ready` the ids this change made ready to start (a last blocker became done).
 * A thread's state changes are `thread.state` events; they do not repeat here.
 */
export const TaskChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("task.changed"),
	agentId: Schema.String,
	tasks: Schema.mutable(Schema.Array(Task)),
	ready: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "TaskChangedEvent" });
export interface TaskChangedEvent extends Schema.Schema.Type<typeof TaskChangedEvent> {}

/**
 * A proposed command (`DigestItem.command`, DESIGN.md "Proposed commands") changed: proposed by a
 * thread, started (the user clicked Run), ended (the run's exit status came back), declined by
 * the user, or cancelled (the terminal could not be opened; the item is open again). The record
 * of who proposed what, when, and how it ended.
 */
export const CommandChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("command.changed"),
	agentId: Schema.String,
	/** The proposing thread. */
	threadId: Schema.String,
	itemId: Schema.String,
	phase: Schema.Literals(["proposed", "started", "ended", "declined", "cancelled"]),
	command: CommandProposal,
}).annotate({ identifier: "CommandChangedEvent" });
export interface CommandChangedEvent extends Schema.Schema.Type<typeof CommandChangedEvent> {}

export const ScheduleFiredEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("schedule.fired"),
	agentId: Schema.String,
	schedule: Schedule,
}).annotate({ identifier: "ScheduleFiredEvent" });
export interface ScheduleFiredEvent extends Schema.Schema.Type<typeof ScheduleFiredEvent> {}

/**
 * Stored classifier credentials changed (`settings.setCredentials`). Names the fields only, never
 * values. Orchestrator drops its cached classifier choice so the change applies to the next message.
 */
export const SettingsChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("settings.changed"),
	fields: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "SettingsChangedEvent" });
export interface SettingsChangedEvent extends Schema.Schema.Type<typeof SettingsChangedEvent> {}

/**
 * An agent's lease moved on this machine's view: acquired, released, taken over, lost to another
 * machine (seen by a fetch), or expired. `lease` is this machine's `LeaseView` after the change.
 */
export const LeaseChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("lease.changed"),
	agentId: Schema.String,
	lease: LeaseView,
}).annotate({ identifier: "LeaseChangedEvent" });
export interface LeaseChangedEvent extends Schema.Schema.Type<typeof LeaseChangedEvent> {}

/** What a change to Helm's checkout touches (live reload, `dev.reload`). */
export const ReloadParts = MutableStruct({
	/** Code helmd runs (its import graph from src/daemon/main.ts): helmd restarts when idle. */
	daemon: Schema.Boolean,
	/** Code the Pi extension runs: Pi processes reload or restart on it. */
	extension: Schema.Boolean,
	/** blood/: the Helm app is rebuilt and installed. */
	app: Schema.Boolean,
	/** package.json or package-lock.json: dependencies are installed first. */
	deps: Schema.Boolean,
}).annotate({ identifier: "ReloadParts" });
export interface ReloadParts extends Schema.Schema.Type<typeof ReloadParts> {}

/**
 * Live reload (docs/guide.md "Live reload"): helmd noticed new commits on the followed branch of
 * the checkout it runs from, and says how far applying them got.
 *
 * - `ready`: the new code is on disk (dependencies installed when they changed). Pi processes
 *   whose extension code changed reload now (the terminal Orchestrator with `/reload` when idle).
 * - `deps_failed`: installing dependencies failed; nothing else is applied.
 * - `app_building`, `app_installed`, `app_failed`: the Helm app's rebuild. A failed build leaves
 *   the installed app as it was.
 * - `restart_pending`: helmd restarts once nothing runs (`waitingFor` says what still does).
 * - `restarting`: helmd restarts now; clients reconnect.
 */
export const DevReloadEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("dev.reload"),
	phase: Schema.Literals([
		"ready",
		"deps_failed",
		"app_building",
		"app_installed",
		"app_failed",
		"restart_pending",
		"restarting",
	]),
	/** Commits: what helmd ran before, and the new head of the branch. */
	from: Schema.String,
	to: Schema.String,
	parts: ReloadParts,
	/** One line for people. */
	text: Schema.String,
	error: Schema.optionalKey(Schema.String),
	waitingFor: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "DevReloadEvent" });
export interface DevReloadEvent extends Schema.Schema.Type<typeof DevReloadEvent> {}

/**
 * Auto-update (docs/DESIGN.md "Auto-update"): `updated` once helmd fast-forwarded its checkout
 * (live reload then applies the commits, `dev.reload`); `failed` when a fetch or merge failed, at
 * most once a day per distinct error. Nothing for a check that changed nothing or was skipped.
 */
export const DevUpdateEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("dev.update"),
	phase: Schema.Literals(["updated", "failed"]),
	/** One line for people: "Helm updated to abc1234 (3 commits)". */
	text: Schema.String,
	/** `updated`: the commits before and after, and how many came in. */
	from: Schema.optionalKey(Schema.String),
	to: Schema.optionalKey(Schema.String),
	commits: Schema.optionalKey(Schema.Finite),
	error: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DevUpdateEvent" });
export interface DevUpdateEvent extends Schema.Schema.Type<typeof DevUpdateEvent> {}

/**
 * Claude allowance (docs/DESIGN.md "Extra usage"): `allowance_out` when a login's weekly window is
 * used up, once per window reset; `extra_usage_rising` when its extra usage starts growing, once per
 * rising episode.
 */
export const UsageNoticeEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("usage.notice"),
	notice: Schema.Literals(["allowance_out", "extra_usage_rising"]),
	profileId: Schema.String,
	provider: Schema.String,
	/** One or two sentences for people, naming the profile. */
	text: Schema.String,
}).annotate({ identifier: "UsageNoticeEvent" });
export interface UsageNoticeEvent extends Schema.Schema.Type<typeof UsageNoticeEvent> {}

/** An agent's recent-work summary was rewritten (`work.recent` has it). */
export const WorkChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("work.changed"),
	agentId: Schema.String,
	updatedAt: Schema.String,
	entries: Schema.Finite,
}).annotate({ identifier: "WorkChangedEvent" });
export interface WorkChangedEvent extends Schema.Schema.Type<typeof WorkChangedEvent> {}

/** A thread's guided review changed: a guide was submitted, or the user's state (marks, comments, verdict). */
export const ReviewChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("review.changed"),
	agentId: Schema.String,
	threadId: Schema.String,
	/** The branch head the change was made against. */
	head: Schema.String,
	change: Schema.Literals(["guide", "state"]),
}).annotate({ identifier: "ReviewChangedEvent" });
export interface ReviewChangedEvent extends Schema.Schema.Type<typeof ReviewChangedEvent> {}

/** helmd's connectivity monitor saw the network go away or come back (docs/DESIGN.md "Offline"). */
export const NetworkChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("network.changed"),
	network: NetworkStatus,
	/** When it came back: since when it was offline (ISO 8601). */
	offlineSince: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "NetworkChangedEvent" });
export interface NetworkChangedEvent extends Schema.Schema.Type<typeof NetworkChangedEvent> {}

/**
 * A machine-to-machine transfer changed (DESIGN.md "Machine-to-machine transfer"): an offer arrived
 * (`direction: "in"`, `status: "offered"`), was accepted, landed, failed or was dismissed.
 */
export const TransferChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("transfer.changed"),
	direction: TransferDirection,
	offer: TransferOffer,
	/** One line for the feed ("retro sent voice me (3 files, 48 MB)"). */
	text: Schema.String,
}).annotate({ identifier: "TransferChangedEvent" });
export interface TransferChangedEvent extends Schema.Schema.Type<typeof TransferChangedEvent> {}

/**
 * The user answered an MCP elicitation's needs-you item (`DigestItem.elicitation`); the waiting
 * thread's transport turns it into the server's `ElicitResult`.
 */
export const ElicitationAnsweredEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("elicitation.answered"),
	agentId: Schema.String,
	/** The waiting thread. */
	threadId: Schema.String,
	itemId: Schema.String,
	action: ElicitationAction,
	/** Form mode with "accept": the answer, keyed by the `requestedSchema` property names. */
	content: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.Unknown))),
}).annotate({ identifier: "ElicitationAnsweredEvent" });
export interface ElicitationAnsweredEvent extends Schema.Schema.Type<typeof ElicitationAnsweredEvent> {}

/**
 * The screen lease changed (DESIGN.md "Computer use"): a card opened, the user allowed or denied
 * it, or the lease ended. `lease` is the lease now (absent: nobody holds the screen); `threadId`
 * is the thread the change is about.
 */
export const ComputerChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("computer.changed"),
	change: ComputerChange,
	threadId: Schema.String,
	agentId: Schema.optionalKey(Schema.String),
	itemId: Schema.optionalKey(Schema.String),
	lease: Schema.optionalKey(ScreenLease),
}).annotate({ identifier: "ComputerChangedEvent" });
export interface ComputerChangedEvent extends Schema.Schema.Type<typeof ComputerChangedEvent> {}

/** A merge the user picked on a needs-you item ended (`DigestItem.merge`; DESIGN.md "Merge on pick"). */
export const MergeChangedEvent = MutableStruct({
	...EventBase.fields,
	type: Schema.Literal("merge.changed"),
	phase: MergePhase,
	agentId: Schema.String,
	itemId: Schema.String,
	/** The merge commit, once `merged`. */
	commit: Schema.optionalKey(Schema.String),
	/** One line for the user. */
	text: Schema.String,
}).annotate({ identifier: "MergeChangedEvent" });
export interface MergeChangedEvent extends Schema.Schema.Type<typeof MergeChangedEvent> {}

export const HelmEvent = Schema.Union([
	DaemonStartedEvent,
	DaemonStoppingEvent,
	DaemonRestartEvent,
	AgentChangedEvent,
	AgentMessageEvent,
	AgentReplyEvent,
	AgentHandoffEvent,
	QuestionClosedEvent,
	ThreadCreatedEvent,
	ThreadStateEvent,
	ThreadReplyEvent,
	ThreadReportEvent,
	ThreadProgressEvent,
	ThreadQuietEvent,
	ThreadBackgroundEvent,
	ThreadArchivedEvent,
	DigestChangedEvent,
	TaskChangedEvent,
	ScheduleFiredEvent,
	SettingsChangedEvent,
	LeaseChangedEvent,
	DevReloadEvent,
	DevUpdateEvent,
	UsageNoticeEvent,
	WorkChangedEvent,
	ReviewChangedEvent,
	NetworkChangedEvent,
	TransferChangedEvent,
	ArtifactPublishedEvent,
	ArtifactPreviewEvent,
	ArtifactCommentEvent,
	ArtifactDecisionEvent,
	ArtifactPlanEvent,
	OutputAddedEvent,
	CommandChangedEvent,
	ElicitationAnsweredEvent,
	ComputerChangedEvent,
	MergeChangedEvent,
]).annotate({ identifier: "HelmEvent" });
export type HelmEvent = typeof HelmEvent.Type;

/** Every event `type`, taken from the union's members. */
export const HelmEventType = Schema.Union(HelmEvent.members.map((m) => m.fields.type)).annotate({
	identifier: "HelmEventType",
});
export type HelmEventType = typeof HelmEventType.Type;

export const HELM_EVENT_TYPES: readonly HelmEventType[] = [
	"daemon.started",
	"daemon.stopping",
	"daemon.restart",
	"agent.changed",
	"agent.message",
	"agent.reply",
	"agent.handoff",
	"question.closed",
	"thread.created",
	"thread.state",
	"thread.reply",
	"thread.report",
	"thread.progress",
	"thread.quiet",
	"thread.background",
	"thread.archived",
	"digest.changed",
	"task.changed",
	"schedule.fired",
	"settings.changed",
	"lease.changed",
	"dev.reload",
	"dev.update",
	"usage.notice",
	"work.changed",
	"review.changed",
	"network.changed",
	"transfer.changed",
	"artifact.published",
	"artifact.preview",
	"artifact.comment",
	"artifact.decision",
	"artifact.plan",
	"output.added",
	"command.changed",
	"elicitation.answered",
	"computer.changed",
	"merge.changed",
];

/** Distributes Omit over the union so each member keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event before helmd assigns `seq` and `time` (what publishers pass to the event log). */
export type HelmEventInput = DistributiveOmit<HelmEvent, "seq" | "time"> & { time?: string };

export type EventOfType<T extends HelmEventType> = Extract<HelmEvent, { type: T }>;
