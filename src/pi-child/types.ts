/**
 * The interface helmd uses to run one thread as a Pi child. `RpcPiChild` implements it with a
 * real `pi --mode rpc` process; `FakePiChild` (./fake.ts) implements it for tests.
 *
 * Vocabulary: a *run* is everything Pi does for one prompt until `agent_settled` (several model
 * turns, tool calls, retries, queued steer/follow-up messages). Helm calls a settled run a
 * "turn" of the thread (`ThreadUsage.turns`).
 */

import type {
	JsonAgentSessionEvent,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import type { ModelRef, ThinkingLevel } from "../protocol/model.ts";

export interface PiChildOptions {
	/** Absolute path of the session file. Created by Pi on the first message if missing; continued if present. */
	sessionFile: string;
	/** Working directory of the child (project resources, AGENTS.md, tool paths). */
	cwd: string;
	model?: ModelRef;
	thinking?: ThinkingLevel;
	/** Extra environment on top of `process.env` (HELM_ROLE, HELM_TOKEN, …). */
	env?: Record<string, string>;
	/** Pi command. Default `HELM_PI_BIN` or "pi". */
	command?: string;
	/** Appended to the command line after Helm's own arguments. */
	extraArgs?: string[];
	/** `--append-system-prompt` values (text or file paths), in order. */
	appendSystemPrompt?: string[];
	/** `-e` extension paths to load in addition to the user's. */
	extensions?: string[];
	/** `--name`: session display name. */
	name?: string;
	/** How long `start()` waits for Pi to answer its first command. Default 60 s. */
	startTimeoutMs?: number;
	/** Answers extension UI dialogs (select/confirm/input/editor). Default: cancel. */
	dialogHandler?: DialogHandler;
}

/** An image of a prompt: Pi's `ImageContent` (base64 data). */
export interface PromptImage {
	type: "image";
	mimeType: string;
	data: string;
}

/** Disposition of a prompt as Pi reports it (`started`, `queued`, or `handled` by an extension). */
export type PromptDisposition = "started" | "queued" | "handled";

export interface RunUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
}

export interface SettledRun {
	/** Final assistant text of the run (text blocks of the last assistant message that has text). */
	text: string;
	aborted: boolean;
	/** Stop reason of the last assistant message ("stop", "length", "error", "aborted", "toolUse", …). */
	stopReason?: string;
	/** Provider error message when the last assistant message failed. */
	errorMessage?: string;
	/** Usage summed over every assistant message of the run. */
	usage: RunUsage;
	/** Assistant messages in the run. */
	assistantMessages: number;
	/** `text` of what came after the last `answer_end` only (maybe empty). Set when the run had one. */
	tailText?: string;
}

export type PiDialogRequest = Extract<RpcExtensionUIRequest, { method: "select" | "confirm" | "input" | "editor" }>;
export type PiUiNotice = Exclude<RpcExtensionUIRequest, PiDialogRequest>;
/** The answer to a dialog without its envelope: `{ value }`, `{ confirmed }`, or `{ cancelled: true }`. */
export type DialogAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };
export type DialogHandler = (request: PiDialogRequest) => DialogAnswer | Promise<DialogAnswer>;

export type PiChildEvent =
	/** A run started (first `agent_start` after being idle). */
	| { type: "run_start" }
	/**
	 * The model finished an answer (`text`) and Pi goes on in the same run with a message that was
	 * queued (`next`). Not sent for a message Pi takes up between tool calls: no answer ended there.
	 */
	| { type: "answer_end"; text: string; next: string }
	/** The run settled (`agent_settled`). */
	| { type: "settled"; run: SettledRun }
	/** Something went wrong that the run itself may not report. The child may still be alive. */
	| { type: "error"; source: "process" | "protocol" | "model" | "extension"; message: string }
	/** The process exited. `expected` is true after `stop()`. */
	| { type: "exit"; code: number | null; signal: string | null; expected: boolean; stderrTail: string }
	/** An extension asked for a dialog; `answer` is what the dialog handler replied. */
	| { type: "dialog"; request: PiDialogRequest; answer: DialogAnswer }
	/** A line Helm's extension wrote to stderr for helmd's log (`[helm] …`, prefix removed). */
	| { type: "log"; message: string }
	/** A fire-and-forget extension UI record (notify, setStatus, setWidget, …). */
	| { type: "ui"; request: PiUiNotice }
	/** Every Pi session event, unmodified, for streaming displays and logs. */
	| { type: "pi_event"; event: JsonAgentSessionEvent };

export type PiChildListener = (event: PiChildEvent) => void;

export type PiChildStatus = "new" | "starting" | "ready" | "stopping" | "exited";

export interface PiSessionInfo {
	sessionFile?: string;
	sessionId: string;
	model?: ModelRef;
	thinkingLevel: string;
	isStreaming: boolean;
	messageCount: number;
	pendingMessageCount: number;
}

export interface PiChild {
	readonly options: Readonly<PiChildOptions>;
	readonly status: PiChildStatus;
	/** Process id once started (undefined for fakes). */
	readonly pid: number | undefined;
	/** True from sending a prompt that starts a run until that run settles. */
	readonly busy: boolean;
	/**
	 * True while a `prompt` is held back because Pi is compacting (the child retries it until the
	 * compaction ends or its wait limit passes). Callers' deadlines should not run meanwhile.
	 */
	readonly compacting?: boolean;

	/** Start the process and wait until Pi answers. Rejects if it exits or does not answer in time. */
	start(): Promise<PiSessionInfo>;
	/**
	 * Send a prompt. When the child is busy, `behavior` decides how Pi queues it (Pi rejects a
	 * prompt during a run without one). Resolves with Pi's disposition, not when the run ends.
	 * `images` go with the text as image content of the user message.
	 */
	prompt(text: string, behavior?: "steer" | "followUp", images?: readonly PromptImage[]): Promise<PromptDisposition>;
	/** Pi `steer`: delivered after the current assistant turn and its tool calls. */
	steer(text: string, images?: readonly PromptImage[]): Promise<PromptDisposition>;
	/** Pi `follow_up`: delivered when the current run has nothing else to do. */
	followUp(text: string, images?: readonly PromptImage[]): Promise<PromptDisposition>;
	/** Abort the current run; resolves once Pi is idle. */
	abort(): Promise<void>;
	/** Resolve when the current run settles (immediately when not busy). */
	waitForSettled(timeoutMs?: number): Promise<SettledRun | undefined>;
	getSessionInfo(): Promise<PiSessionInfo>;
	/** Close stdin and wait; SIGTERM, then SIGKILL after `timeoutMs` (default 10 s). Idempotent. */
	stop(options?: { timeoutMs?: number }): Promise<void>;
	/** Subscribe to events; returns an unsubscribe function. */
	on(listener: PiChildListener): () => void;
	/** Escape hatch: send any Pi RPC command and return its `data`. */
	command<T = unknown>(command: { type: string; [key: string]: unknown }): Promise<T>;
}

export type PiChildFactory = (options: PiChildOptions) => PiChild;

export type { RpcExtensionUIResponse };
