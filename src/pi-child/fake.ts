/**
 * A fake Pi child for tests. Same interface as RpcPiChild, no process, no model.
 *
 * ```ts
 * const world = new FakePiWorld({ respond: ({ text }) => `echo: ${text}` });
 * const supervisor = new Supervisor({ piChildFactory: world.factory });
 * // … later
 * assert.equal(world.children.length, 1);
 * assert.deepEqual(world.history("/path/session.jsonl").map((m) => m.text), ["hi", "echo: hi"]);
 * ```
 *
 * Semantics mirror Pi: a prompt on an idle child starts a run; while busy, `prompt` needs a
 * behavior (`steer`/`followUp`), and queued messages are answered inside the same run before it
 * settles. History is kept per session file in the world, so a second child on the same
 * session file "remembers" (like `pi --session <file>`).
 */

import type { ModelRef } from "../protocol/model.ts";
import { ENV } from "../protocol/env.ts";
import { helmPaths } from "../store/paths.ts";
import { threadPaused } from "../store/thread-pause.ts";
import { emptyRunUsage } from "./rpc-child.ts";
import type {
	DialogAnswer,
	PiChild,
	PiChildEvent,
	PiChildFactory,
	PiChildListener,
	PiChildOptions,
	PiChildStatus,
	PiDialogRequest,
	PiSessionInfo,
	PromptDisposition,
	PromptImage,
	RunUsage,
	SettledRun,
} from "./types.ts";

export interface FakeHistoryItem {
	role: "user" | "assistant";
	text: string;
}

export interface FakeTurnInput {
	text: string;
	/** History of the session before this message. */
	history: FakeHistoryItem[];
	child: FakePiChild;
}

export interface FakeReplySpec {
	text: string;
	/** Simulated latency before the reply, in ms. Default: the world's `delayMs`. */
	delayMs?: number;
	/** Fail the run like a provider error (stopReason "error"). */
	error?: string;
	usage?: Partial<RunUsage>;
	/** Ask a dialog before replying; the child's dialog handler answers it. */
	dialog?: PiDialogRequest;
	/**
	 * Model steps with a tool call before the reply, each taking the reply's latency. After each,
	 * the run stops (aborted) when the thread's record holds a pause, as Helm's extension does at
	 * Pi's `turn_end` (`src/extension/pause-gate`).
	 */
	toolSteps?: number;
	/**
	 * Each tool step also runs a tool for this long after its model step, between Pi's
	 * `tool_execution_start` and `tool_execution_end` events. Default: no tool events.
	 */
	toolMs?: number;
	/**
	 * Awaited at the end of each tool step (`step` from 0), before the step counts and the pause gate
	 * looks: a test holds a run between two known steps instead of sleeping into one.
	 */
	hold?: (step: number) => Promise<void> | void;
}

export type FakeReply = string | FakeReplySpec;
export type FakeResponder = (input: FakeTurnInput) => FakeReply | Promise<FakeReply>;

export interface FakePiWorldOptions {
	respond?: FakeResponder;
	/** Default reply latency. Default 0 (next macrotask). */
	delayMs?: number;
	/** Make `start()` fail for children whose options match. */
	failStart?: (options: PiChildOptions) => string | undefined;
}

export class FakePiWorld {
	readonly children: FakePiChild[] = [];
	readonly sessions = new Map<string, FakeHistoryItem[]>();
	respond: FakeResponder;
	delayMs: number;
	/** Context size per session file, answered by `get_session_stats` (tests of idle compaction). */
	readonly contextTokens = new Map<string, number>();
	/** Tool steps finished, per session file (`FakeReplySpec.toolSteps`). */
	readonly toolSteps = new Map<string, number>();
	/** Pi commands other than the common ones that children received (`compact`). */
	readonly commands: Array<{ sessionFile: string; type: string }> = [];
	/** Answer `clear_queue` like Pi does. Off: queued messages are not given back, and an abort drops them. */
	clearsQueue = false;
	/** How long a `compact` command takes. */
	compactMs = 0;
	failStart: ((options: PiChildOptions) => string | undefined) | undefined;
	private nextPid = 90000;

	constructor(options: FakePiWorldOptions = {}) {
		this.respond = options.respond ?? (({ text }) => `ok: ${text}`);
		this.delayMs = options.delayMs ?? 0;
		this.failStart = options.failStart;
	}

	/** Create a child (typed as FakePiChild, for tests that call `crash()` or read `events`). */
	spawn(options: PiChildOptions): FakePiChild {
		const child = new FakePiChild(this, options, this.nextPid++);
		this.children.push(child);
		return child;
	}

	/** Pass this where a PiChildFactory is expected (startDaemon's `piChildFactory`). */
	readonly factory: PiChildFactory = (options) => this.spawn(options);

	history(sessionFile: string): FakeHistoryItem[] {
		let items = this.sessions.get(sessionFile);
		if (!items) {
			items = [];
			this.sessions.set(sessionFile, items);
		}
		return items;
	}

	/** Children that are started and not exited. */
	live(): FakePiChild[] {
		return this.children.filter((c) => c.status === "ready");
	}
}

export class FakePiChild implements PiChild {
	readonly options: Readonly<PiChildOptions>;
	readonly world: FakePiWorld;
	/** Every message this child received, with how it was delivered. */
	readonly received: Array<{ text: string; via: "prompt" | "steer" | "followUp"; images?: PromptImage[] }> = [];
	readonly events: PiChildEvent[] = [];
	private _status: PiChildStatus = "new";
	private readonly _pid: number;
	private readonly listeners = new Set<PiChildListener>();
	private running = false;
	private queue: string[] = [];
	private aborted = false;
	private timer: NodeJS.Timeout | undefined;
	private wake: (() => void) | undefined;
	private settleWaiters: Array<(run: SettledRun | undefined) => void> = [];

	constructor(world: FakePiWorld, options: PiChildOptions, pid: number) {
		this.world = world;
		this.options = { ...options };
		this._pid = pid;
	}

	get status(): PiChildStatus {
		return this._status;
	}
	get pid(): number | undefined {
		return this._status === "new" ? undefined : this._pid;
	}
	get busy(): boolean {
		return this.running;
	}

	on(listener: PiChildListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(event: PiChildEvent): void {
		this.events.push(event);
		for (const listener of [...this.listeners]) listener(event);
	}

	async start(): Promise<PiSessionInfo> {
		if (this._status !== "new") throw new Error(`pi child already ${this._status}`);
		const failure = this.world.failStart?.(this.options);
		if (failure) {
			this._status = "exited";
			throw new Error(failure);
		}
		this._status = "ready";
		return this.getSessionInfo();
	}

	async getSessionInfo(): Promise<PiSessionInfo> {
		this.assertReady();
		const info: PiSessionInfo = {
			sessionFile: this.options.sessionFile,
			sessionId: `fake-${this._pid}`,
			thinkingLevel: this.options.thinking ?? "medium",
			isStreaming: this.running,
			messageCount: this.world.history(this.options.sessionFile).length,
			pendingMessageCount: this.queue.length,
		};
		const model: ModelRef | undefined = this.options.model;
		if (model) info.model = model;
		return info;
	}

	private record(text: string, via: "prompt" | "steer" | "followUp", images?: readonly PromptImage[]): void {
		this.received.push(images && images.length > 0 ? { text, via, images: [...images] } : { text, via });
	}

	private compactingUntil = 0;
	private compactingWaiters = 0;

	/** Simulate Pi compacting for `ms`: `prompt` is held back (as RpcPiChild retries) until it ends. */
	compactFor(ms: number): void {
		this.compactingUntil = Date.now() + ms;
	}

	get compacting(): boolean {
		return this.compactingWaiters > 0;
	}

	async prompt(
		text: string,
		behavior?: "steer" | "followUp",
		images?: readonly PromptImage[],
	): Promise<PromptDisposition> {
		this.assertReady();
		if (Date.now() < this.compactingUntil) {
			this.compactingWaiters++;
			try {
				while (Date.now() < this.compactingUntil && this._status === "ready") {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			} finally {
				this.compactingWaiters--;
			}
			this.assertReady();
		}
		if (this.running) {
			if (!behavior) throw new Error("pi prompt: Agent is already processing. Specify streamingBehavior.");
			return behavior === "steer" ? this.steer(text, images) : this.followUp(text, images);
		}
		this.record(text, "prompt", images);
		this.running = true;
		this.aborted = false;
		void this.runLoop(text);
		return "started";
	}

	async steer(text: string, images?: readonly PromptImage[]): Promise<PromptDisposition> {
		this.assertReady();
		this.record(text, "steer", images);
		if (!this.running) return this.prompt(text, undefined, images);
		this.queue.push(text);
		return "queued";
	}

	async followUp(text: string, images?: readonly PromptImage[]): Promise<PromptDisposition> {
		this.assertReady();
		this.record(text, "followUp", images);
		if (!this.running) return this.prompt(text, undefined, images);
		this.queue.push(text);
		return "queued";
	}

	async abort(): Promise<void> {
		if (!this.running) return;
		this.aborted = true;
		this.queue = [];
		if (this.timer) clearTimeout(this.timer);
		this.wake?.();
		await this.waitForSettled();
	}

	waitForSettled(timeoutMs?: number): Promise<SettledRun | undefined> {
		if (!this.running) return Promise.resolve(undefined);
		return new Promise((resolve, reject) => {
			this.settleWaiters.push(resolve);
			if (timeoutMs !== undefined) setTimeout(() => reject(new Error("fake run did not settle")), timeoutMs).unref();
		});
	}

	async stop(): Promise<void> {
		if (this._status === "exited") return;
		if (this.running) await this.abort();
		this._status = "exited";
		this.emit({ type: "exit", code: 0, signal: null, expected: true, stderrTail: "" });
	}

	/** Test helper: emit an event as if Pi had sent it (a `ui` notice, a `pi_event` stream update). */
	inject(event: PiChildEvent): void {
		this.emit(event);
	}

	/** Test helper: simulate the process dying unexpectedly. */
	crash(code = 1): void {
		if (this._status === "exited") return;
		if (this.timer) clearTimeout(this.timer);
		this._status = "exited";
		const wasRunning = this.running;
		this.running = false;
		this.queue = [];
		this.emit({ type: "exit", code, signal: null, expected: false, stderrTail: "fake crash" });
		if (wasRunning) this.resolveWaiters(undefined);
	}

	async command<T = unknown>(command: { type: string; [key: string]: unknown }): Promise<T> {
		this.assertReady();
		switch (command.type) {
			case "get_state":
				return (await this.getSessionInfo()) as T;
			case "get_last_assistant_text": {
				const last = [...this.world.history(this.options.sessionFile)].reverse().find((m) => m.role === "assistant");
				return { text: last?.text ?? null } as T;
			}
			case "get_session_stats": {
				const tokens = this.world.contextTokens.get(this.options.sessionFile);
				return { contextUsage: tokens === undefined ? undefined : { tokens } } as T;
			}
			case "compact": {
				this.world.commands.push({ sessionFile: this.options.sessionFile, type: "compact" });
				if (this.world.compactMs > 0) await new Promise((resolve) => setTimeout(resolve, this.world.compactMs));
				return {} as T;
			}
			case "clear_queue":
				if (!this.world.clearsQueue) return undefined as T;
				return { steering: this.queue.splice(0), followUp: [] } as T;
			default:
				return undefined as T;
		}
	}

	/** The pause gate of Helm's extension: the thread's record holds a pause. */
	private pausedHere(): boolean {
		const env = this.options.env ?? {};
		const home = env[ENV.home];
		const agentId = env[ENV.agentId];
		const threadId = env[ENV.threadId];
		return (
			home !== undefined &&
			agentId !== undefined &&
			threadId !== undefined &&
			threadPaused(helmPaths(home, env), agentId, threadId)
		);
	}

	private assertReady(): void {
		if (this._status !== "ready") throw new Error(`pi child is not running (${this._status})`);
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.wake = resolve;
			this.timer = setTimeout(resolve, ms);
		});
	}

	private async runLoop(first: string): Promise<void> {
		this.emit({ type: "run_start" });
		const usage = emptyRunUsage();
		let lastText = "";
		let tailText = "";
		let answersEnded = 0;
		let stopReason = "stop";
		let errorMessage: string | undefined;
		let assistantMessages = 0;
		let next: string | undefined = first;
		const history = this.world.history(this.options.sessionFile);

		while (next !== undefined && !this.aborted && this._status === "ready") {
			const text: string = next;
			const before = [...history];
			history.push({ role: "user", text });
			let reply: FakeReplySpec;
			try {
				const raw = await this.world.respond({ text, history: before, child: this });
				reply = typeof raw === "string" ? { text: raw } : raw;
			} catch (error) {
				reply = { text: "", error: (error as Error).message };
			}
			if (reply.dialog) {
				const answer: DialogAnswer = this.options.dialogHandler
					? await this.options.dialogHandler(reply.dialog)
					: { cancelled: true };
				this.emit({ type: "dialog", request: reply.dialog, answer });
			}
			let paused = false;
			for (let step = 0; step < (reply.toolSteps ?? 0); step++) {
				await this.sleep(reply.delayMs ?? this.world.delayMs);
				if (this.aborted || this._status !== "ready") break;
				if (reply.toolMs !== undefined) {
					const toolCallId = `tool-${assistantMessages + 1}`;
					// SAFETY: the fields Pi's tool_execution_* events carry that helmd reads (Pi docs/rpc.md).
					const ev = (type: string) =>
						({ type, toolCallId, toolName: "bash", args: {} }) as unknown as Extract<
							PiChildEvent,
							{ type: "pi_event" }
						>["event"];
					this.emit({ type: "pi_event", event: ev("tool_execution_start") });
					await this.sleep(reply.toolMs);
					if (this._status !== "ready") break;
					this.emit({ type: "pi_event", event: ev("tool_execution_end") });
					if (this.aborted) break;
				}
				if (reply.hold) await reply.hold(step);
				if (this._status !== "ready") break;
				assistantMessages++;
				history.push({ role: "assistant", text: `(tool step ${step + 1})` });
				const file = this.options.sessionFile;
				this.world.toolSteps.set(file, (this.world.toolSteps.get(file) ?? 0) + 1);
				if (this.pausedHere()) {
					paused = true;
					this.aborted = true;
					break;
				}
			}
			if (paused || this.aborted || this._status !== "ready") break;
			await this.sleep(reply.delayMs ?? this.world.delayMs);
			if (this.aborted || this._status !== "ready") break;
			assistantMessages++;
			usage.inputTokens += reply.usage?.inputTokens ?? text.length;
			usage.outputTokens += reply.usage?.outputTokens ?? reply.text.length;
			usage.cacheReadTokens += reply.usage?.cacheReadTokens ?? 0;
			usage.cacheWriteTokens += reply.usage?.cacheWriteTokens ?? 0;
			usage.costUsd += reply.usage?.costUsd ?? 0;
			if (reply.error) {
				stopReason = "error";
				errorMessage = reply.error;
				this.emit({ type: "error", source: "model", message: reply.error });
				break;
			}
			history.push({ role: "assistant", text: reply.text });
			if (reply.text.length > 0) lastText = tailText = reply.text;
			next = this.queue.shift();
			if (next !== undefined && tailText.length > 0) {
				this.emit({ type: "answer_end", text: tailText, next });
				tailText = "";
				answersEnded++;
			}
		}

		if (this._status !== "ready" && !this.running) return; // crashed: crash() already cleaned up
		const run: SettledRun = { text: lastText, aborted: this.aborted, usage, assistantMessages };
		run.stopReason = this.aborted ? "aborted" : stopReason;
		if (errorMessage !== undefined) run.errorMessage = errorMessage;
		if (answersEnded > 0) run.tailText = tailText;
		this.running = false;
		this.queue = [];
		this.emit({ type: "settled", run });
		this.resolveWaiters(run);
	}

	private resolveWaiters(run: SettledRun | undefined): void {
		const waiters = this.settleWaiters;
		this.settleWaiters = [];
		for (const resolve of waiters) resolve(run);
	}
}
