/**
 * Helm data model. These are the shapes stored on disk (captain.json, threads/<id>.json,
 * digest.json, schedules.json, routing.jsonl) and sent over the helmd socket.
 *
 * Contract shared by every work package. Add optional fields only; never change or remove
 * existing ones without updating every consumer.
 */

import type { ImageRef } from "./attachments.ts";
import type { CharterChoice } from "./charters.ts";
import type { CrewModelChoice } from "./crew-models.ts";
import type { TaskCounts } from "./tasks.ts";

/** Pi thinking levels (mirrors `ThinkingLevel` in @earendil-works/pi-agent-core 1.5.2). */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** A model reference. Serialized in config files as the string "provider/id". */
export interface ModelRef {
	provider: string;
	id: string;
}

/** Which model a captain uses for each kind of crew work. */
export interface CrewModelPolicy {
	coding: ModelRef;
	simple: ModelRef;
	trivial: ModelRef;
}

export type CrewKind = keyof CrewModelPolicy;
export const CREW_KINDS: readonly CrewKind[] = ["coding", "simple", "trivial"];

/** Roles a socket connection can take in `hello`. `cli` is the `helm` command; `dispatch` also hosts the UI. */
export type HelmRole = "dispatch" | "captain" | "crew" | "cli";
export const HELM_ROLES: readonly HelmRole[] = ["dispatch", "captain", "crew", "cli"];

/** Roles the Pi extension can run in (`HELM_ROLE`). */
export type ExtensionRole = "dispatch" | "captain" | "crew";

/**
 * Role names from before Dispatch was renamed (it was "the bridge"), still accepted in `hello`
 * and in `HELM_ROLE`: a Dispatch started by an older `helm` or helmd keeps its environment, and
 * old extension code may still be loaded while a live reload is under way.
 */
export const LEGACY_ROLE_ALIASES = { bridge: "dispatch" } as const satisfies Record<string, HelmRole>;
export type LegacyHelmRole = keyof typeof LEGACY_ROLE_ALIASES;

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
 *   slot under `limits.maxRunningThreads` keeps `idle` and sets `Thread.queuedSince`.
 * - `running`: a run is in progress (from the prompt until Pi's `agent_settled`).
 * - `needs_input`: the crew thread asked its captain (`crew.ask`); `Thread.needs` says what.
 *   A message to it starts a run and clears `needs`.
 * - `interrupted`: it was `running` when helmd stopped; its captain is told. A message resumes it.
 *   Also a thread a draining restart paused (`Thread.pausedForRestart` set): it resumes by itself
 *   after the restart, and its captain is not told. Also a thread whose run failed on a network
 *   error (`Thread.waitingForNetwork` set): helmd resumes it once the network is back, with a
 *   `[helm]` note, and its captain is not told about the failed attempt.
 * - `error`: the last run failed (provider error after retries, or the child crashed);
 *   `Thread.error` says why. A message starts a new run.
 * - `stopped`: `thread.stop` aborted the run, or `thread.release` handed the session file to
 *   another program (then `Thread.heldBy` is set and nothing starts until `thread.reclaim`).
 *   A message to a stopped thread without `heldBy` starts a run.
 * - `archived`: finished; hidden from lists by default; messages are rejected (`InvalidState`).
 */
export type ThreadState = "idle" | "running" | "needs_input" | "interrupted" | "error" | "stopped" | "archived";
export const THREAD_STATES: readonly ThreadState[] = [
	"idle",
	"running",
	"needs_input",
	"interrupted",
	"error",
	"stopped",
	"archived",
];

export type CaptainState = "active" | "archived";

/** Per-captain overrides of the global `limits` config. */
export interface CaptainLimits {
	maxCrew?: number;
}

export interface Captain {
	/** Slug, unique, also the directory name under captains/. */
	id: string;
	/** Display name. */
	name: string;
	/** Short name for addressing, e.g. "mob". */
	alias?: string;
	/**
	 * Names and aliases it had before a rename, newest first: hidden handles that still resolve an
	 * exact `@old` after every current handle (`src/protocol/captain-names.ts`). Never completed.
	 */
	formerAliases?: string[];
	/** One or two sentences; the router's main signal. */
	purpose: string;
	/** Crew threads start from this directory. */
	projectDir?: string;
	/** The captain's own model. */
	model: ModelRef;
	/** Thinking level of the captain's own thread. */
	thinking?: ThinkingLevel;
	crewModels: CrewModelPolicy;
	/**
	 * The models its crew may run on (`src/protocol/crew-models.ts`). Absent: config's
	 * `models.crewAllowed`. The `crewModels` are allowed either way.
	 */
	crewAllowed?: CrewModelChoice[];
	limits?: CaptainLimits;
	/**
	 * The charter it sails under (`src/protocol/charters.ts`): whose credentials it, its crew, their
	 * summaries and side calls use. Absent: `main`, Pi's own login (as before charters existed).
	 */
	charter?: string;
	/** How `charter` was chosen and why. */
	charterChoice?: CharterChoice;
	/** The captain's own thread id (`<slug>-captain`). */
	threadId: string;
	state: CaptainState;
	createdAt: string;
	updatedAt: string;
	archivedAt?: string;
}

export interface ThreadUsage {
	/** Settled runs (one prompt and everything Pi did until `agent_settled`). */
	turns: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	/** At API prices: real spend plus the API-equivalent of calls on a subscription login. */
	costUsd: number;
	/** Part of `costUsd` covered by a subscription login (not billed). Absent: none, or an older helmd. */
	subscriptionUsd?: number;
}

export interface WorktreeInfo {
	path: string;
	branch: string;
	baseBranch: string;
	/** Root of the repository the worktree was created from. */
	repo: string;
}

export interface Thread {
	/** e.g. "board-12" for crew, "board-captain" for the captain's own thread. */
	id: string;
	captainId: string;
	role: "captain" | "crew";
	/** Short, human. */
	name: string;
	/** The first message (crew). */
	task?: string;
	/** Crew kind the model was chosen by, when it was chosen by kind. */
	kind?: CrewKind;
	cwd: string;
	worktree?: WorktreeInfo;
	model: ModelRef;
	thinking: ThinkingLevel;
	/** Absolute path of the Pi session file (`captains/<slug>/sessions/<thread-id>.jsonl`). */
	sessionFile: string;
	state: ThreadState;
	/** Final assistant text of the last turn, truncated (see `LAST_REPLY_MAX_CHARS`). */
	lastReply?: string;
	/** What it waits on, when `needs_input`. */
	needs?: string;
	/** Error message, when `error`. */
	error?: string;
	/** Set while a turn waits for a slot under `limits.maxRunningThreads` (ISO time it started waiting). */
	queuedSince?: string;
	/**
	 * Set while another program owns the session file (`thread.release`), e.g. "helm open (pid 4242)".
	 * helmd starts no child for the thread until `thread.reclaim`; deliveries wait (`waiting`).
	 */
	heldBy?: string;
	/**
	 * ISO time a draining restart paused the thread's run at a tool boundary (state `interrupted`).
	 * The next helmd resumes it with a `[helm]` note and clears this.
	 */
	pausedForRestart?: string;
	/** ISO time the thread's latest run began as the resume after such a pause; cleared when another run starts. */
	resumedAfterRestart?: string;
	/**
	 * ISO time the thread's last run failed on a network error (state `interrupted`): helmd resumes
	 * it by itself once the network is back (docs/DESIGN.md "Offline"). Cleared when a run starts.
	 */
	waitingForNetwork?: string;
	/** The network error that stopped it, one line (with `waitingForNetwork`). */
	networkError?: string;
	usage: ThreadUsage;
	createdAt: string;
	updatedAt: string;
	lastTurnAt?: string;
	archivedAt?: string;
}

/** Maximum length of `Thread.lastReply` and of reply text in events. */
export const LAST_REPLY_MAX_CHARS = 4000;

export interface DigestItem {
	id: string;
	text: string;
	threadId?: string;
	link?: string;
	/**
	 * Needs-you items only: choices the captain offers (the user picks one, like a question dialog).
	 * At most `NEEDS_YOU_OPTIONS_MAX`, labels unique (case-insensitive).
	 */
	options?: NeedsYouOption[];
	/**
	 * Needs-you items only: whether the user may answer in their own words. Default true; false
	 * needs `options` (the user must pick one).
	 */
	allowText?: boolean;
	/** Needs-you items only: when the item was first added (set by helmd). */
	askedAt?: string;
	/**
	 * Needs-you items only: the user's answer (`needsYou.answer`), set by helmd. The item stays open
	 * ("answered, waiting for the captain") until the captain resolves it. Cleared when the captain
	 * rewords the item (a new question).
	 */
	answer?: NeedsYouAnswer;
	/**
	 * Needs-you items only: a shell command a captain or crew thread proposes for the user to run
	 * (`command.propose`, DESIGN.md "Proposed commands"), set by helmd. Such an item is a command
	 * card (Run, Copy, Decline) instead of a question; it resolves by itself when the run ends.
	 */
	command?: CommandProposal;
}

/** A command proposed to the user (`DigestItem.command`). helmd owns every field. */
export interface CommandProposal {
	/** Exactly what runs, shown verbatim (one script; may span lines). */
	command: string;
	/** Why the proposer needs it run. */
	why: string;
	/** The interpreter that runs it (found on the terminal's PATH). */
	shell: CommandShell;
	/** The absolute directory it runs in (checked to exist when proposed). */
	cwd: string;
	/** Set when the proposed directory did not exist and `cwd` fell back to the home directory. */
	cwdNote?: string;
	/**
	 * Whether the last lines of its output go back to the proposer with the exit status (default
	 * true). False for commands that print secrets: only the exit status goes back.
	 */
	shareOutput: boolean;
	/** The thread that proposed it (the captain's own thread or one of its crew). */
	proposedBy: string;
	proposedAt: string;
	/** Set once the user clicked Run (`command.run`); `exitCode` once it ended. */
	run?: CommandRun;
	/** Set when the user declined it (`command.decline`). */
	declined?: { at: string; by?: string; text?: string };
}

export interface CommandRun {
	startedAt: string;
	/** Who clicked Run: the connection's client name (e.g. "helm-app"). */
	by?: string;
	/** The directory it actually ran in (the proposal's, or the home directory when that was gone). */
	cwd: string;
	/**
	 * The private directory where the terminal's wrapper writes `exit` (the status) and `output.log`
	 * (a transcript, when output is shared); helmd watches it and removes those files.
	 */
	resultDir: string;
	/** The exit status; 129/130/143 when the window was closed or the run interrupted. */
	exitCode?: number;
	endedAt?: string;
	/** The last lines of output (ANSI and control characters removed), when shared. */
	outputTail?: string;
	/** Set when the run could not be followed (its result directory vanished without a status). */
	lost?: boolean;
}

export type CommandShell = "zsh" | "bash" | "sh";
export const COMMAND_SHELLS: readonly CommandShell[] = ["zsh", "bash", "sh"];

/** Limits of a proposed command. */
export const COMMAND_MAX_CHARS = 8000;
export const COMMAND_WHY_MAX_CHARS = 2000;
/** How much output goes back to the proposer: at most this many lines, and characters. */
export const COMMAND_TAIL_LINES = 40;
export const COMMAND_TAIL_CHARS = 3000;

export interface NeedsYouOption {
	/** Short, at most `NEEDS_YOU_LABEL_MAX` characters. */
	label: string;
	description?: string;
}

export interface NeedsYouAnswer {
	/** Label of the option the user picked. */
	option?: string;
	/** What the user wrote (with or without an option). */
	text?: string;
	answeredAt: string;
	/** The `messageId` the answer was delivered to the captain with. */
	messageId: string;
	/** Who answered: the connection's client name (e.g. "helm-dispatch", "helm-app", "helm-cli"). */
	by?: string;
}

/**
 * A needs-you item that left the captain's open list, kept by helmd (`needsYou.history`,
 * `DigestChangedEvent.resolved`) so a card shown in Dispatch earlier still knows how it ended,
 * after the 10-item `done` list moved on and across restarts. helmd keeps the newest
 * `NEEDS_YOU_HISTORY_MAX` per captain in `captains/<slug>/needs-you-history.json`.
 */
export interface NeedsYouRecord {
	captainId: string;
	itemId: string;
	/** The item's text when it left the list. */
	text: string;
	/**
	 * - `resolved`: the captain dealt with it (`needs_you resolve`, or a `digest_set` that moved it to
	 *   `done` or left out an answered item).
	 * - `dropped`: no longer needed (`needs_you resolve` with `drop`, or a `digest_set` that left out
	 *   an unanswered item without listing it as done).
	 */
	outcome: NeedsYouOutcome;
	/** How it left: the `needs_you` tool (`digest.needsYou`) or a whole-digest `digest_set`. */
	via: "needsYou" | "digest";
	/** The user's answer, when they had answered it. */
	answer?: NeedsYouAnswer;
	/** A proposed command's item: the proposal as it ended (with its run, or declined). */
	command?: CommandProposal;
	askedAt?: string;
	resolvedAt: string;
}

export type NeedsYouOutcome = "resolved" | "dropped";

export const NEEDS_YOU_HISTORY_MAX = 200;

export const NEEDS_YOU_OPTIONS_MAX = 6;
export const NEEDS_YOU_LABEL_MAX = 60;
export const NEEDS_YOU_DESCRIPTION_MAX = 200;

/** Per-captain structured digest; the source of truth for DIGEST.md. */
export interface Digest {
	/** One line, at most `DIGEST_HEADLINE_MAX` characters. */
	headline: string;
	/** Decisions and blockers that are the user's. */
	needsYou: DigestItem[];
	inProgress: DigestItem[];
	/**
	 * Recent outcomes, newest first; helmd keeps the first (newest) `DIGEST_DONE_MAX`.
	 * `digest.done` and resolved needs-you items go on top.
	 */
	done: DigestItem[];
	updatedAt: string;
	/**
	 * Where the captain's project is live (helmd-owned: set with `digest.deployment`, never by
	 * `digest.set`, which keeps the stored list). Omitted when there are none.
	 */
	deployments?: Deployment[];
}

export const DIGEST_HEADLINE_MAX = 100;
export const DIGEST_DONE_MAX = 10;

/**
 * One place a captain's project is deployed. Keyed by `label` (case-insensitive), or by `url`
 * when it has no label: setting "prod" again replaces the old prod entry instead of adding one.
 */
export interface Deployment {
	/** An absolute http(s) URL. */
	url: string;
	/** Short name, e.g. "prod", "staging", "docs". */
	label?: string;
	/** Where it runs, e.g. "Cloudflare Workers (devtools-fm)". */
	env?: string;
	/** One line, e.g. "deployed from main at 1a2b3c". */
	note?: string;
	updatedAt: string;
}
export type DeploymentInput = Omit<Deployment, "updatedAt">;
/** At most this many deployments per captain; setting one more drops the oldest. */
export const DEPLOYMENTS_MAX = 8;
export const DEPLOYMENT_LABEL_MAX = 24;
export const DEPLOYMENT_URL_MAX = 2000;
export const DEPLOYMENT_TEXT_MAX = 200;

/** A digest as a captain submits it: item ids are optional and assigned by helmd. */
export interface DigestInput {
	headline: string;
	needsYou?: DigestItemInput[];
	inProgress?: DigestItemInput[];
	done?: DigestItemInput[];
}
export interface DigestItemInput {
	id?: string;
	text: string;
	threadId?: string;
	link?: string;
	/** Needs-you items only (see `DigestItem.options`). Kept from the open item with the same id when omitted. */
	options?: NeedsYouOption[];
	allowText?: boolean;
}

/** One captain's line in the global roll-up. */
export interface CaptainDigest {
	captainId: string;
	name: string;
	alias?: string;
	state: CaptainState;
	digest: Digest;
	/** Crew + captain threads currently `running`. */
	running: number;
	/** Threads currently `needs_input`. */
	needsInput: number;
	/** State of the captain's own thread. */
	captainThreadState: ThreadState;
	/** The captain's own thread is `interrupted` waiting for the network (`Thread.waitingForNetwork`). */
	captainWaitingForNetwork?: true;
	/** The captain's tasks by phase, done and cancelled left out (docs/design/tasks.md). Absent when it has none. */
	taskCounts?: TaskCounts;
}

/** How a message is delivered to a thread (see DESIGN.md "Delivery"). */
export type DeliveryMode = "queue" | "steer" | "interrupt";
export const DELIVERY_MODES: readonly DeliveryMode[] = ["queue", "steer", "interrupt"];

/**
 * What happened to a delivered message.
 * - `started`: the thread was idle (or had no process) and a turn started.
 * - `queued`: Pi `follow_up` on a running thread.
 * - `steered`: Pi `steer` on a running thread.
 * - `interrupted`: the run was aborted and a new turn started with the message.
 * - `waiting`: `limits.maxRunningThreads` was reached; the turn starts when a slot frees up.
 */
export type DeliveryOutcome = "started" | "queued" | "steered" | "interrupted" | "waiting";

export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export type ScheduleSpec =
	| { kind: "interval"; everyMinutes: number; startAt?: string }
	| { kind: "daily"; time: string /* "HH:MM", local time of the helmd machine */; days?: Weekday[] }
	| { kind: "once"; at: string /* ISO 8601 */ };

export interface Schedule {
	id: string;
	captainId: string;
	/** Message sent to the captain when it fires. */
	task: string;
	spec: ScheduleSpec;
	enabled: boolean;
	nextRunAt?: string;
	lastRunAt?: string;
	createdAt: string;
	updatedAt: string;
}

/** Which router step decided (DESIGN.md "The router"). */
/** `router`: helmd's one-call router decided (`router.mode` "direct", `routing.suggest`). */
export type RoutingStep = "command" | "address" | "classifier" | "escalation" | "router";

/** Target of a routing decision: a captain id, `helm` (Helm itself), or `unclear`. */
export type RouteTarget = string;
export const ROUTE_HELM = "helm";
export const ROUTE_UNCLEAR = "unclear";

export interface RoutingDecisionRecord {
	kind: "decision";
	time: string;
	/** Id of the user message (also used by `captain.send` and `captain.reply`). */
	messageId: string;
	text: string;
	step: RoutingStep;
	/** Captain id, `helm`, or `unclear`. For escalation: what the Dispatch model decided, if anything. */
	target?: RouteTarget;
	mode?: DeliveryMode;
	/** Classifier probabilities by label, when the classifier ran. */
	scores?: Record<string, number>;
	/** Classifier label and model, e.g. "clef" and "cloudflare-workers-ai/@cf/cloudflare/clef-flash". */
	classifier?: { label: string; model?: string; latencyMs?: number; error?: string };
	note?: string;
	/** Images of the message (references), so `routing.correct` resends them too. */
	images?: ImageRef[];
	/**
	 * Split messages (src/protocol/split.ts): this record is part `part` (1-based) of `parts`, all
	 * under the same `messageId`. `text` is the part (shared preamble and segment), `message` the
	 * whole message the captain also got for context.
	 */
	part?: number;
	parts?: number;
	message?: string;
	/**
	 * The router did not know and sent the message to the captain the user last wrote to (step
	 * "router", `routing.suggest`'s sticky fallback). The feed marks it and offers a move.
	 */
	guessed?: boolean;
}

/**
 * What helmd's one-call router (`routing.suggest`) answered for a message, written by helmd on every
 * call: in `router.mode` "shadow" it is only a comparison (`helm routing report` matches it against
 * where the message went), in "direct" the Dispatch extension also routes by it and logs a decision.
 */
export interface RoutingSuggestionRecord {
	kind: "suggestion";
	time: string;
	messageId: string;
	text: string;
	/** `router.mode` when it was asked. */
	mode: "shadow" | "direct";
	/** Final answer: a captain id (the model's or the sticky one), or `unclear` (the user has to pick). */
	target: RouteTarget;
	/** What the model said, before the fallback: a captain id, `unclear`, or absent when the call failed. */
	modelTarget?: RouteTarget;
	/** `target` is the sticky captain, not the model's pick. */
	guessed?: boolean;
	/** "provider/id". */
	model: string;
	/** Wall time of the call, Pi start included. */
	latencyMs: number;
	costUsd?: number;
	error?: string;
	/** The model's few words of why. */
	why?: string;
}

export interface RoutingCorrectionRecord {
	kind: "correction";
	time: string;
	messageId?: string;
	text: string;
	fromCaptainId?: string;
	toCaptainId: string;
	/** The part of a split message that moved (`RoutingDecisionRecord.part`). */
	part?: number;
}

export type RoutingRecord = RoutingDecisionRecord | RoutingCorrectionRecord | RoutingSuggestionRecord;

/** One item of a thread transcript, read from the Pi session file. */
export interface TranscriptItem {
	/** Pi session entry id; a durable cursor (`thread.read` `sinceEntryId`). */
	entryId: string;
	timestamp: string;
	role: "user" | "assistant" | "tool" | "custom" | "summary";
	text: string;
	toolName?: string;
	isError?: boolean;
	/** Custom messages: Pi's `customType`. */
	customType?: string;
	/** Tool results: the call it answers (`TranscriptToolCall.id`). */
	toolCallId?: string;
	/** Tool results: how long the tool ran. Assistant messages: how long the model took. */
	durationMs?: number;
	/** Tool results of `edit`: the unified diff Pi produced. */
	diff?: string;
	/** Assistant messages: the model's thinking text, when it wrote any. */
	thinking?: string;
	/** Assistant messages: the tool calls it made, with their arguments (long strings cut). */
	toolCalls?: TranscriptToolCall[];
	model?: string;
	/** Assistant messages: tokens and cost of that one model call. */
	usage?: TranscriptUsage;
	/** Assistant messages: `stop`, `toolUse`, `error`, `aborted`, … */
	stopReason?: string;
	errorMessage?: string;
	/** Compaction summaries: the context size before compacting. */
	tokensBefore?: number;
}

export interface TranscriptToolCall {
	id: string;
	name: string;
	args: Record<string, unknown>;
}

export interface TranscriptUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
}
