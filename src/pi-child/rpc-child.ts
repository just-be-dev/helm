/**
 * RpcPiChild: one thread as a `pi --mode rpc` process, speaking Pi's JSONL protocol directly.
 *
 * Why not Pi's exported `RpcClient`: it spawns `node <cliPath>`, so it cannot run the installed
 * `pi` (a compiled binary), it has no extension-UI responses, it pipes the child's stderr into
 * ours, and its `stop()` sends SIGTERM with a 1 s SIGKILL deadline instead of the orderly
 * stdin-EOF shutdown Pi documents. The wire format is the same; only `import type` is used from
 * Pi, so helmd has no runtime dependency on the Pi package.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { formatModelRef, parseModelRef } from "../protocol/config.ts";
import { ENV, withoutGitRepoEnv } from "../protocol/env.ts";
import { LineReader } from "../protocol/jsonrpc.ts";
import { explainModelError } from "../protocol/provider-map.ts";
import type {
	DialogAnswer,
	DialogHandler,
	PiChild,
	PiChildEvent,
	PiChildListener,
	PiChildOptions,
	PiChildStatus,
	PiDialogRequest,
	PiSessionInfo,
	PiUiNotice,
	PromptDisposition,
	PromptImage,
	RunUsage,
	SettledRun,
} from "./types.ts";

/** Pi's `ImageContent`: only the fields Pi reads. */
function toImageContent(image: PromptImage): PromptImage {
	return { type: "image", mimeType: image.mimeType, data: image.data };
}

const STDERR_TAIL_BYTES = 8192;

/** The message of a `[helm] …` stderr line from Helm's extension, or undefined for any other line. */
export function helmLogLine(line: string): string | undefined {
	const trimmed = line.trimEnd();
	return trimmed.startsWith("[helm] ") ? trimmed.slice(7).slice(0, 2000) : undefined;
}
/**
 * Pi rejects a prompt while a compaction runs ("Cannot submit a prompt while compaction is in
 * progress"). The Helm extension compacts while idle (applying a background summary takes
 * milliseconds; Pi's own fallback compaction a minute or two), so a prompt that races it waits and
 * is sent again.
 */
const COMPACTING_ERROR = /while compaction is in progress/i;
const COMPACTING_RETRY_MS = 500;
const COMPACTING_MAX_WAIT_MS = 5 * 60_000;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

interface Pending {
	command: string;
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
}

interface RawRecord {
	type: string;
	[key: string]: unknown;
}

interface AssistantLike {
	role: "assistant";
	content?: Array<{ type: string; text?: string }>;
	stopReason?: string;
	errorMessage?: string;
	provider?: string;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
}

export const cancelDialog: DialogHandler = () => ({ cancelled: true });

/** Text of an assistant message: its text blocks joined by blank lines. */
export function assistantText(message: { content?: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("\n\n")
		.trim();
}

/** Text of a user message as it stood in Pi's queue (`queue_update`): untrimmed, blocks joined as Pi does. */
function queuedText(message: { content?: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content.map((block) => (block?.type === "text" ? String(block.text) : "")).join("");
}

export function emptyRunUsage(): RunUsage {
	return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

/** Build the `pi` argument list for a child. Exported for tests and `helm doctor`. */
export function piArgs(options: PiChildOptions): string[] {
	const args = ["--mode", "rpc", "--session", options.sessionFile];
	if (options.model) args.push("--model", formatModelRef(options.model));
	if (options.thinking) args.push("--thinking", options.thinking);
	if (options.name) args.push("--name", options.name);
	for (const value of options.appendSystemPrompt ?? []) args.push("--append-system-prompt", value);
	for (const path of options.extensions ?? []) args.push("-e", path);
	args.push(...(options.extraArgs ?? []));
	return args;
}

export function resolvePiCommand(options: Pick<PiChildOptions, "command">): string {
	return options.command ?? process.env[ENV.piBin] ?? "pi";
}

class RunTracker {
	usage = emptyRunUsage();
	lastText = "";
	stopReason: string | undefined;
	errorMessage: string | undefined;
	assistantMessages = 0;
	/** Text since the last `answer_end`. */
	private tailText = "";
	/** The last assistant message ended with an answer, not with tool calls or a failure. */
	private finished = false;
	private answersEnded = 0;

	addAssistant(message: AssistantLike, provider?: string): void {
		this.assistantMessages++;
		const text = assistantText(message);
		if (text.length > 0) this.lastText = this.tailText = text;
		this.finished = message.stopReason === "stop" || message.stopReason === "length";
		this.stopReason = message.stopReason;
		this.errorMessage =
			message.stopReason === "error" ? explainModelError(message.errorMessage ?? "model error", provider) : undefined;
		const u = message.usage;
		if (u) {
			this.usage.inputTokens += u.input ?? 0;
			this.usage.outputTokens += u.output ?? 0;
			this.usage.cacheReadTokens += u.cacheRead ?? 0;
			this.usage.cacheWriteTokens += u.cacheWrite ?? 0;
			this.usage.costUsd += u.cost?.total ?? 0;
		}
	}

	/** A user message starts: the answer it follows, if the model had finished one. */
	endAnswer(): string | undefined {
		if (!this.finished || this.tailText.length === 0) return undefined;
		const text = this.tailText;
		this.tailText = "";
		this.finished = false;
		this.answersEnded++;
		return text;
	}

	finish(aborted: boolean): SettledRun {
		const run: SettledRun = {
			text: this.lastText,
			aborted,
			usage: this.usage,
			assistantMessages: this.assistantMessages,
		};
		if (this.stopReason !== undefined) run.stopReason = this.stopReason;
		if (this.errorMessage !== undefined) run.errorMessage = this.errorMessage;
		if (this.answersEnded > 0) run.tailText = this.tailText;
		return run;
	}
}

export class RpcPiChild implements PiChild {
	readonly options: Readonly<PiChildOptions>;
	private proc: ChildProcessWithoutNullStreams | undefined;
	private _status: PiChildStatus = "new";
	private readonly listeners = new Set<PiChildListener>();
	private readonly pending = new Map<string, Pending>();
	private nextId = 1;
	private stderrTail = "";
	private running = false;
	private pendingStart = false;
	private run = new RunTracker();
	private settleWaiters: Array<(run: SettledRun | undefined) => void> = [];
	private exitPromise: Promise<void> | undefined;
	private stopRequested = false;
	private readonly dialogHandler: DialogHandler;

	constructor(options: PiChildOptions) {
		this.options = { ...options };
		this.dialogHandler = options.dialogHandler ?? cancelDialog;
	}

	get status(): PiChildStatus {
		return this._status;
	}

	get pid(): number | undefined {
		return this.proc?.pid;
	}

	get busy(): boolean {
		return this.running || this.pendingStart;
	}

	on(listener: PiChildListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(event: PiChildEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// a listener's failure must not break the protocol loop
			}
		}
	}

	async start(): Promise<PiSessionInfo> {
		if (this._status !== "new") throw new Error(`pi child already ${this._status}`);
		this._status = "starting";
		mkdirSync(dirname(this.options.sessionFile), { recursive: true });
		const command = resolvePiCommand(this.options);
		const proc = spawn(command, piArgs(this.options), {
			cwd: this.options.cwd,
			env: { ...withoutGitRepoEnv(process.env), ...this.options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;

		const reader = new LineReader((line) => this.handleLine(line));
		proc.stdout.on("data", (chunk: Buffer) => {
			try {
				reader.push(chunk);
			} catch (error) {
				this.emit({ type: "error", source: "protocol", message: (error as Error).message });
			}
		});
		proc.stdout.on("end", () => reader.end());
		let stderrLine = "";
		proc.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
			// Helm's extension logs `[helm] …` lines (compaction decisions): hand them to helmd's log.
			const lines = (stderrLine + text).split("\n");
			stderrLine = (lines.pop() ?? "").slice(-STDERR_TAIL_BYTES);
			for (const line of lines) {
				const message = helmLogLine(line);
				if (message) this.emit({ type: "log", message });
			}
		});
		proc.stdin.on("error", () => {
			// EPIPE after the child died; the exit handler reports it
		});

		this.exitPromise = new Promise<void>((resolve) => {
			let done = false;
			const finish = (code: number | null, signal: string | null, spawnError?: string): void => {
				if (done) return;
				done = true;
				this._status = "exited";
				// A spawn failure (no such binary, not executable) never ran pi: say so, not "exited".
				const error = new Error(
					spawnError ??
						`pi exited (code=${code} signal=${signal})${this.stderrTail ? `: ${this.stderrTail.trim().slice(-500)}` : ""}`,
				);
				for (const p of this.pending.values()) p.reject(error);
				this.pending.clear();
				if (this.running || this.pendingStart) {
					this.running = false;
					this.pendingStart = false;
					this.resolveSettleWaiters(undefined);
				}
				this.emit({ type: "exit", code, signal, expected: this.stopRequested, stderrTail: this.stderrTail });
				resolve();
			};
			proc.once("exit", (code, signal) => finish(code, signal));
			proc.once("error", (error) => {
				const message = `failed to run "${command}": ${error.message}`;
				this.emit({ type: "error", source: "process", message });
				finish(null, null, message);
			});
		});

		try {
			const info = await withTimeout(
				this.getSessionInfo(),
				this.options.startTimeoutMs ?? 60_000,
				`pi did not answer within ${this.options.startTimeoutMs ?? 60_000} ms`,
			);
			if (this._status === "starting") this._status = "ready";
			return info;
		} catch (error) {
			await this.stop({ timeoutMs: 2000 });
			throw error;
		}
	}

	async prompt(
		text: string,
		behavior?: "steer" | "followUp",
		images?: readonly PromptImage[],
	): Promise<PromptDisposition> {
		const wasBusy = this.busy;
		if (!wasBusy) this.pendingStart = true;
		try {
			const command: Record<string, unknown> = { type: "prompt", message: text };
			if (behavior) command.streamingBehavior = behavior;
			if (images && images.length > 0) command.images = images.map(toImageContent);
			const data = await this.retryWhileCompacting(() =>
				this.command<{ disposition: PromptDisposition }>(command as { type: string }),
			);
			if (!wasBusy && data.disposition !== "started") this.pendingStart = false;
			return data.disposition;
		} catch (error) {
			if (!wasBusy) this.pendingStart = false;
			throw error;
		}
	}

	private compactingWaits = 0;

	get compacting(): boolean {
		return this.compactingWaits > 0;
	}

	private async retryWhileCompacting<T>(send: () => Promise<T>): Promise<T> {
		const deadline = Date.now() + COMPACTING_MAX_WAIT_MS;
		let waiting = false;
		try {
			for (;;) {
				try {
					return await send();
				} catch (error) {
					const retry =
						error instanceof Error &&
						COMPACTING_ERROR.test(error.message) &&
						Date.now() < deadline &&
						this.status === "ready";
					if (!retry) throw error;
					if (!waiting) {
						waiting = true;
						this.compactingWaits++;
					}
					await new Promise((resolve) => setTimeout(resolve, COMPACTING_RETRY_MS));
				}
			}
		} finally {
			if (waiting) this.compactingWaits--;
		}
	}

	async steer(text: string, images?: readonly PromptImage[]): Promise<PromptDisposition> {
		const command = { type: "steer", message: text, ...(images?.length ? { images: images.map(toImageContent) } : {}) };
		return (await this.command<{ disposition: PromptDisposition }>(command)).disposition;
	}

	async followUp(text: string, images?: readonly PromptImage[]): Promise<PromptDisposition> {
		const command = {
			type: "follow_up",
			message: text,
			...(images?.length ? { images: images.map(toImageContent) } : {}),
		};
		return (await this.command<{ disposition: PromptDisposition }>(command)).disposition;
	}

	async abort(): Promise<void> {
		await this.command({ type: "abort" });
	}

	waitForSettled(timeoutMs?: number): Promise<SettledRun | undefined> {
		if (!this.busy) return Promise.resolve(undefined);
		const promise = new Promise<SettledRun | undefined>((resolve) => this.settleWaiters.push(resolve));
		return timeoutMs === undefined
			? promise
			: withTimeout(promise, timeoutMs, `run did not settle within ${timeoutMs} ms`);
	}

	async getSessionInfo(): Promise<PiSessionInfo> {
		const data = await this.command<{
			sessionFile?: string;
			sessionId: string;
			model?: { provider: string; id: string };
			thinkingLevel: string;
			isStreaming: boolean;
			messageCount: number;
			pendingMessageCount: number;
		}>({ type: "get_state" });
		const info: PiSessionInfo = {
			sessionId: data.sessionId,
			thinkingLevel: data.thinkingLevel,
			isStreaming: data.isStreaming,
			messageCount: data.messageCount,
			pendingMessageCount: data.pendingMessageCount,
		};
		if (data.sessionFile) info.sessionFile = data.sessionFile;
		if (data.model) info.model = parseModelRef(`${data.model.provider}/${data.model.id}`) ?? data.model;
		return info;
	}

	async stop(options: { timeoutMs?: number } = {}): Promise<void> {
		const proc = this.proc;
		if (!proc || !this.exitPromise) {
			this._status = "exited";
			return;
		}
		if (this._status === "exited") return;
		this.stopRequested = true;
		this._status = "stopping";
		const timeoutMs = options.timeoutMs ?? 10_000;
		const exited = this.exitPromise;
		proc.stdin.end();
		if (await settlesWithin(exited, timeoutMs)) return;
		proc.kill("SIGTERM");
		if (await settlesWithin(exited, 3000)) return;
		proc.kill("SIGKILL");
		await exited;
	}

	command<T = unknown>(command: { type: string; [key: string]: unknown }): Promise<T> {
		const proc = this.proc;
		if (!proc || this._status === "exited" || this._status === "new") {
			return Promise.reject(new Error(`pi child is not running (${this._status})`));
		}
		const id = `h${this.nextId++}`;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { command: command.type, resolve: resolve as (d: unknown) => void, reject });
			this.write({ ...command, id });
		});
	}

	private write(record: unknown): void {
		const proc = this.proc;
		if (!proc || proc.stdin.destroyed || proc.stdin.writableEnded) return;
		proc.stdin.write(`${JSON.stringify(record)}\n`);
	}

	private handleLine(line: string): void {
		let record: RawRecord;
		try {
			record = JSON.parse(line) as RawRecord;
		} catch {
			this.emit({ type: "error", source: "protocol", message: `non-JSON line from pi: ${line.slice(0, 200)}` });
			return;
		}
		if (typeof record !== "object" || record === null || typeof record.type !== "string") return;

		switch (record.type) {
			case "response":
				this.handleResponse(record);
				return;
			case "extension_ui_request":
				this.handleUiRequest(record);
				return;
			case "extension_error":
				this.emit({
					type: "error",
					source: "extension",
					message: `${String(record.extensionPath ?? "extension")} (${String(record.event ?? "?")}): ${String(record.error ?? "")}`,
				});
				return;
			default:
				this.handleSessionEvent(record);
		}
	}

	private handleResponse(record: RawRecord): void {
		const id = typeof record.id === "string" ? record.id : undefined;
		const pending = id ? this.pending.get(id) : undefined;
		if (!pending || !id) {
			if (record.success === false) {
				this.emit({
					type: "error",
					source: "protocol",
					message: String(record.error ?? "uncorrelated error response"),
				});
			}
			return;
		}
		this.pending.delete(id);
		if (record.success === false) pending.reject(new Error(`pi ${pending.command}: ${String(record.error)}`));
		else pending.resolve(record.data);
	}

	private handleUiRequest(record: RawRecord): void {
		const method = String(record.method);
		if (!DIALOG_METHODS.has(method)) {
			// SAFETY: Pi only emits extension_ui_request records with the shapes of RpcExtensionUIRequest;
			// non-dialog methods are exactly the PiUiNotice members.
			this.emit({ type: "ui", request: record as unknown as PiUiNotice });
			return;
		}
		// SAFETY: method is one of select/confirm/input/editor (checked above), the PiDialogRequest members.
		const request = record as unknown as PiDialogRequest;
		void Promise.resolve()
			.then(() => this.dialogHandler(request))
			.catch((): DialogAnswer => ({ cancelled: true }))
			.then((answer) => {
				this.write({ type: "extension_ui_response", id: request.id, ...answer });
				this.emit({ type: "dialog", request, answer });
			});
	}

	private handleSessionEvent(record: RawRecord): void {
		switch (record.type) {
			case "agent_start":
				this.pendingStart = false;
				if (!this.running) {
					this.running = true;
					this.run = new RunTracker();
					this.emit({ type: "run_start" });
				}
				break;
			case "message_start": {
				const message = record.message as { role?: string; content?: unknown } | undefined;
				const text = message?.role === "user" ? this.run.endAnswer() : undefined;
				if (message && text !== undefined) this.emit({ type: "answer_end", text, next: queuedText(message) });
				break;
			}
			case "message_end": {
				const message = record.message as AssistantLike | undefined;
				if (message?.role === "assistant") {
					const provider = message.provider ?? this.options.model?.provider;
					this.run.addAssistant(message, provider);
					if (message.stopReason === "error") {
						const text = explainModelError(message.errorMessage ?? "model error", provider);
						this.emit({ type: "error", source: "model", message: text });
					}
				}
				break;
			}
		}
		// SAFETY: every stdout record that is not a response, UI request, or extension_error is a
		// session event in Pi's JSON event format (docs/json.md); it is passed through unmodified.
		this.emit({ type: "pi_event", event: record as unknown as JsonAgentSessionEvent });
		if (record.type === "agent_settled") {
			const run = this.run.finish(record.aborted === true);
			this.running = false;
			this.pendingStart = false;
			this.run = new RunTracker();
			this.emit({ type: "settled", run });
			this.resolveSettleWaiters(run);
		}
	}

	private resolveSettleWaiters(run: SettledRun | undefined): void {
		const waiters = this.settleWaiters;
		this.settleWaiters = [];
		for (const resolve of waiters) resolve(run);
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	const result = await Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), ms);
		}),
	]);
	clearTimeout(timer);
	return result;
}

export const createPiChild = (options: PiChildOptions): PiChild => new RpcPiChild(options);
