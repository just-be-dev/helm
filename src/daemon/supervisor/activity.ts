/**
 * Live activity of running threads (`activity.*`, see `src/protocol/activity.ts`).
 *
 * `ActivityTracker` is fed every Pi child event the supervisor sees and keeps, per thread, what
 * it is doing now in plain words (`describeTool`), when its run started, its cost so far, and its
 * last steps. It holds no timers: it tells listeners that something changed, and subscribers
 * throttle (`Throttle`). Nothing here is persisted; a helmd restart starts empty.
 */

import { homedir } from "node:os";
import { isAbsolute, relative } from "node:path";
import type { PiChildEvent } from "../../pi-child/types.ts";
import {
	ACTIVITY_COMPACTING,
	ACTIVITY_MAX_STEPS,
	ACTIVITY_RECENT_STEPS,
	type ActivityStep,
	type ActivitySummary,
	COMPACTION_STATUS_KEY,
	type ThreadActivity,
} from "../../protocol/activity.ts";
import type { Agent, Thread } from "../../protocol/model.ts";

/** Longest "doing" text. */
export const DOING_MAX = 80;

function clip(text: string, max = DOING_MAX): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A path as the user would say it: relative to the thread's directory, else with `~` for home. */
export function shortPath(path: string, cwd?: string, home = homedir()): string {
	if (cwd && isAbsolute(path)) {
		const rel = relative(cwd, path);
		if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
		if (rel === "") return ".";
	}
	if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
	return path;
}

/** A shell command in plain words: "running mise run check", "committing", "merging helm/x". */
export function describeCommand(command: string): string {
	let cmd = command.split("\n").find((line) => line.trim() && !line.trim().startsWith("#")) ?? command;
	cmd = cmd.trim();
	// Leading `cd somewhere &&` / `cd somewhere;` says nothing about what runs.
	for (;;) {
		const m = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/u.exec(cmd);
		if (!m) break;
		cmd = cmd.slice(m[0].length);
	}
	const git = /^git\s+(?:-C\s+\S+\s+)?(\S+)(.*)$/u.exec(cmd);
	if (git) {
		const [, sub, rest = ""] = git;
		const args = rest
			.trim()
			.split(/\s+/u)
			.filter((a) => a && !a.startsWith("-"));
		if (sub === "commit") return "committing";
		if (sub === "merge" && args[0]) return clip(`merging ${args[0]}`);
		if (sub === "rebase" && args[0]) return clip(`rebasing onto ${args[0]}`);
		if (sub === "push") return "pushing";
		if (sub === "worktree" && args[0] === "add") return "creating a worktree";
	}
	const sleep = /^sleep\s+(\d+(?:\.\d+)?)\s*$/u.exec(cmd);
	if (sleep) return `waiting ${sleep[1]}s`;
	return clip(`running ${cmd || command.trim()}`);
}

type Args = Record<string, unknown>;

/** The thread id or name an agent tool call is about. */
function target(args: Args): string {
	return str(args.threadId) ?? str(args.thread) ?? str(args.agentId) ?? str(args.agent) ?? "";
}

/**
 * A tool call in plain words, e.g. `bash {command: "mise run check"}` → "running mise run check",
 * `edit {path: "/repo/src/x.ts"}` (cwd /repo) → "editing src/x.ts". Unknown tools: "using <name>".
 */
export function describeTool(name: string, rawArgs: unknown, cwd?: string, home?: string): string {
	const args: Args = rawArgs && typeof rawArgs === "object" ? (rawArgs as Args) : {};
	const path = str(args.path) ?? str(args.file_path) ?? str(args.filePath) ?? str(args.file);
	const p = path ? shortPath(path, cwd, home) : undefined;
	switch (name) {
		case "bash": {
			const command = str(args.command);
			return command ? describeCommand(command) : "running a command";
		}
		case "read":
			return clip(p ? `reading ${p}` : "reading a file");
		case "edit":
			return clip(p ? `editing ${p}` : "editing a file");
		case "write":
			return clip(p ? `writing ${p}` : "writing a file");
		case "ls":
			return clip(p ? `listing ${p}` : "listing files");
		case "grep":
		case "find":
		case "glob": {
			const pattern = str(args.pattern) ?? str(args.query);
			return clip(pattern ? `searching for ${pattern}` : "searching files");
		}
		// Agent tools (src/extension/agent/tools.ts).
		// The old names (`crew_*`, `captain_*`, `ask_captain`) are a resumed pre-rename session's.
		case "thread_start":
		case "crew_start": {
			const n = str(args.name);
			return clip(n ? `starting thread "${n}"` : "starting a thread");
		}
		case "thread_send":
		case "crew_send":
			return clip(target(args) ? `messaging ${target(args)}` : "messaging a thread");
		case "thread_read":
		case "crew_read":
			return clip(target(args) ? `checking on ${target(args)}` : "checking on a thread");
		case "thread_list":
		case "crew_list":
			return "checking its threads";
		case "thread_stop":
		case "crew_stop":
			return clip(target(args) ? `stopping ${target(args)}` : "stopping a thread");
		case "thread_archive":
		case "crew_archive":
			return clip(target(args) ? `archiving ${target(args)}` : "archiving a thread");
		case "digest_set":
			return "updating its digest";
		case "needs_you":
			return "updating what needs you";
		case "deployment":
			return "recording a deployment link";
		case "schedule":
			return "setting a schedule";
		case "agent_set_purpose":
			return "setting its purpose";
		case "agent_list":
		case "agent_digest":
		case "captain_list":
		case "captain_digest":
			return "looking at other agents";
		// Thread tools (src/extension/thread/tools.ts).
		case "report": {
			const title = str(args.title);
			return clip(title ? `writing a report: ${title}` : "writing a report");
		}
		case "ask_agent":
		case "ask_captain":
			return "asking its agent";
		// Common extras.
		case "todo":
			return "updating its task list";
		case "codemode":
			return "running a script";
		case "web_search":
		case "search": {
			const q = str(args.query) ?? str(args.q);
			return clip(q ? `searching the web for ${q}` : "searching the web");
		}
		case "fetch":
		case "web_fetch": {
			const url = str(args.url);
			return clip(url ? `fetching ${url}` : "fetching a page");
		}
	}
	const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/u.exec(name);
	if (mcp) return clip(`using ${mcp[1]}: ${mcp[2]!.replace(/_/gu, " ")}`);
	if (p) return clip(`${name.replace(/_/gu, " ")} ${p}`);
	return clip(`using ${name.replace(/_/gu, " ")}`);
}

// ------------------------------------------------------------------ tracker

interface ActiveTool {
	id: string;
	text: string;
	step: ActivityStep;
	startedMs: number;
}

interface Track {
	threadId: string;
	runStartedAt?: string;
	runEndedAt?: string;
	doing: string;
	doingSince: string;
	toolCalls: number;
	costUsd: number;
	steps: ActivityStep[];
	tools: ActiveTool[];
	/** Bumped on every new step or assistant text: the activity summarizer's "changed since". */
	rev: number;
	/** The latest assistant text of this run (clipped). */
	lastText?: string;
	/** The model-written summary of this run (`models.activity`). */
	summary?: ActivitySummary;
	/** The open "summarising context in the background" step (Helm's compaction status). */
	summarising?: { step: ActivityStep; startedMs: number };
	/** A compaction_start without its compaction_end yet. */
	compacting?: { step: ActivityStep; startedMs: number };
}

/** What the tracker reads from the store. */
export interface ActivityStore {
	getThread(threadId: string): Thread | undefined;
	listThreads(filter?: { agentId?: string }): Thread[];
	getAgent(agentId: string): Agent | undefined;
}

export interface ActivityTrackerOptions {
	now?: () => number;
	home?: string;
}

export class ActivityTracker {
	private readonly store: ActivityStore;
	private readonly tracks = new Map<string, Track>();
	private readonly listeners = new Set<() => void>();
	private readonly now: () => number;
	private readonly home: string | undefined;

	constructor(store: ActivityStore, options: ActivityTrackerOptions = {}) {
		this.store = store;
		this.now = options.now ?? Date.now;
		this.home = options.home;
	}

	/** Called (synchronously) after every visible change. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// a subscriber's problem
			}
		}
	}

	private iso(): string {
		return new Date(this.now()).toISOString();
	}

	private setDoing(t: Track, doing: string): boolean {
		if (t.doing === doing) return false;
		t.doing = doing;
		t.doingSince = this.iso();
		return true;
	}

	private addStep(t: Track, step: ActivityStep): void {
		t.steps.push(step);
		t.rev++;
		if (t.steps.length > ACTIVITY_MAX_STEPS) t.steps.splice(0, t.steps.length - ACTIVITY_MAX_STEPS);
	}

	private begin(threadId: string): Track {
		const at = this.iso();
		const t: Track = {
			threadId,
			runStartedAt: at,
			doing: "thinking",
			doingSince: at,
			toolCalls: 0,
			costUsd: 0,
			steps: [],
			tools: [],
			rev: 0,
		};
		this.tracks.set(threadId, t);
		return t;
	}

	/** The run in progress, starting one if Pi is working and we missed `run_start`. */
	private running(threadId: string): Track {
		const t = this.tracks.get(threadId);
		return t && !t.runEndedAt ? t : this.begin(threadId);
	}

	/** Feed one child event (the supervisor calls this for every event of a current child). */
	onChildEvent(threadId: string, event: PiChildEvent): void {
		switch (event.type) {
			case "run_start":
				this.begin(threadId);
				this.changed();
				return;
			case "settled":
			case "exit": {
				const t = this.tracks.get(threadId);
				if (!t || t.runEndedAt) return;
				t.runEndedAt = this.iso();
				const failed = event.type === "exit" || event.run.stopReason === "error";
				const aborted = event.type === "settled" && event.run.aborted;
				for (const tool of t.tools.splice(0)) tool.step.durationMs = this.now() - tool.startedMs;
				this.setDoing(t, failed ? "stopped with an error" : aborted ? "stopped" : "finished");
				this.changed();
				return;
			}
			case "pi_event":
				if (this.onPiEvent(threadId, piEventLike(event.event))) this.changed();
				return;
			case "ui":
				if (this.onUi(threadId, event.request)) this.changed();
				return;
			default:
				return;
		}
	}

	/**
	 * The track to note a step on: the run in progress, else the last run (a step that happens
	 * while the thread is idle, like a compaction after the run settled, must not start a run).
	 */
	private current(threadId: string): Track {
		const t = this.tracks.get(threadId);
		if (t) return t;
		const fresh = this.begin(threadId);
		fresh.runEndedAt = fresh.runStartedAt;
		return fresh;
	}

	/** Helm's compaction status (`ctx.ui.setStatus`). Returns whether anything visible changed. */
	private onUi(threadId: string, request: { method: string; statusKey?: unknown; statusText?: unknown }): boolean {
		if (request.method !== "setStatus" || request.statusKey !== COMPACTION_STATUS_KEY) return false;
		const text = str(request.statusText);
		const t = this.current(threadId);
		if (t.summarising) {
			t.summarising.step.durationMs = this.now() - t.summarising.startedMs;
			t.summarising = undefined;
		}
		if (!text) return true;
		const step: ActivityStep = { at: this.iso(), text: clip(text) };
		this.addStep(t, step);
		t.summarising = { step, startedMs: this.now() };
		return true;
	}

	/** Returns whether anything visible changed. */
	private onPiEvent(threadId: string, e: PiEventLike): boolean {
		switch (e.type) {
			case "tool_execution_start": {
				const t = this.running(threadId);
				const thread = this.store.getThread(threadId);
				const text = describeTool(String(e.toolName ?? "tool"), e.args, thread?.cwd, this.home);
				const step: ActivityStep = { at: this.iso(), text, tool: String(e.toolName ?? "tool") };
				if (e.toolCallId) step.toolCallId = String(e.toolCallId);
				this.addStep(t, step);
				t.tools.push({ id: String(e.toolCallId ?? ""), text, step, startedMs: this.now() });
				t.toolCalls++;
				this.setDoing(t, text);
				return true;
			}
			case "tool_execution_end": {
				const t = this.tracks.get(threadId);
				if (!t) return false;
				const index = t.tools.findIndex((tool) => tool.id === String(e.toolCallId ?? ""));
				if (index < 0) return false;
				const [tool] = t.tools.splice(index, 1);
				tool!.step.durationMs = typeof e.durationMs === "number" ? e.durationMs : this.now() - tool!.startedMs;
				if (e.isError === true) tool!.step.error = true;
				const still = t.tools[t.tools.length - 1];
				this.setDoing(t, still ? still.text : "thinking");
				return true;
			}
			case "message_update": {
				const t = this.tracks.get(threadId);
				if (!t || t.runEndedAt || t.tools.length > 0) return false;
				const kind = e.assistantMessageEvent?.type ?? "";
				if (kind.startsWith("thinking")) return this.setDoing(t, "thinking");
				if (kind.startsWith("text")) return this.setDoing(t, "writing");
				return false;
			}
			case "message_end": {
				const t = this.tracks.get(threadId);
				const m = e.message;
				if (!t || m?.role !== "assistant") return false;
				const said = assistantText(m.content);
				if (said && !t.runEndedAt) {
					t.lastText = said.length > 1500 ? `${said.slice(0, 1500)}…` : said;
					t.rev++;
				}
				const cost = m.usage?.cost?.total;
				if (typeof cost !== "number" || !Number.isFinite(cost) || cost === 0) return false;
				t.costUsd += cost;
				return true;
			}
			case "auto_retry_start": {
				const t = this.running(threadId);
				const n = typeof e.attempt === "number" ? e.attempt : undefined;
				const of = typeof e.maxAttempts === "number" ? e.maxAttempts : undefined;
				const text = n && of ? `retrying after a provider error (${n} of ${of})` : "retrying after a provider error";
				this.addStep(t, { at: this.iso(), text });
				this.setDoing(t, text);
				return true;
			}
			case "compaction_start": {
				// Pi compacts inside a run (threshold, overflow) or while idle (Helm's own swap, `/compact`).
				const live = this.tracks.get(threadId);
				const t = live && !live.runEndedAt ? live : this.current(threadId);
				const step: ActivityStep = { at: this.iso(), text: ACTIVITY_COMPACTING };
				this.addStep(t, step);
				t.compacting = { step, startedMs: this.now() };
				if (!t.runEndedAt) this.setDoing(t, ACTIVITY_COMPACTING);
				return true;
			}
			case "entry_appended": {
				// Helm's compaction at a turn boundary appends the entry directly (no compaction_start).
				const entry = e.entry;
				if (entry?.type !== "compaction") return false;
				const t = this.current(threadId);
				if (t.compacting) return false; // compaction_start/end report it
				this.addStep(t, { at: this.iso(), text: ACTIVITY_COMPACTING, durationMs: 0 });
				return true;
			}
			case "compaction_end": {
				const t = this.tracks.get(threadId);
				if (!t) return false;
				if (t.compacting) {
					t.compacting.step.durationMs = this.now() - t.compacting.startedMs;
					if (e.aborted === true || (e.result === undefined && e.errorMessage)) t.compacting.step.error = true;
					t.compacting = undefined;
				}
				if (t.runEndedAt) return true;
				return this.setDoing(t, t.tools[t.tools.length - 1]?.text ?? "thinking") || true;
			}
			case "auto_retry_end": {
				const t = this.tracks.get(threadId);
				if (!t || t.runEndedAt) return false;
				return this.setDoing(t, t.tools[t.tools.length - 1]?.text ?? "thinking");
			}
			default:
				return false;
		}
	}

	/** The thread changed state (a `thread.state` event): show it, drop it when archived. */
	onThreadState(threadId: string, state: string): void {
		if (state === "archived") this.tracks.delete(threadId);
		this.changed();
	}

	/** Something the picture reads from the store changed (an agent's name). */
	refresh(): void {
		this.changed();
	}

	/** Forget a thread (archived or deleted). */
	forget(threadId: string): void {
		if (this.tracks.delete(threadId)) this.changed();
	}

	private view(thread: Thread, t: Track | undefined, steps: number): ThreadActivity {
		const name = thread.role === "agent" ? (this.store.getAgent(thread.agentId)?.name ?? thread.name) : thread.name;
		const out: ThreadActivity = {
			threadId: thread.id,
			agentId: thread.agentId,
			role: thread.role,
			name,
			state: thread.state,
			doing: "",
			doingSince: thread.updatedAt,
			toolCalls: t?.toolCalls ?? 0,
			costUsd: t ? Math.round(t.costUsd * 1e6) / 1e6 : 0,
			recent: t ? t.steps.slice(-steps).map((s) => ({ ...s })) : [],
		};
		// The progress line of this run only: one from an earlier run would be stale.
		const since = t?.runStartedAt;
		if (thread.progress && (!since || thread.progress.at >= since)) out.progress = { ...thread.progress };
		const live = t && !t.runEndedAt && thread.state === "running";
		if (live && t.summary) out.summary = { ...t.summary };
		if (t?.runStartedAt) out.runStartedAt = t.runStartedAt;
		if (t?.runEndedAt) out.runEndedAt = t.runEndedAt;
		if (thread.background?.length) out.background = thread.background.map((b) => ({ ...b }));
		if (live) {
			out.doing = t.doing;
			out.doingSince = t.doingSince;
		} else if (thread.state === "paused") {
			// Stopped at a step boundary; the resume continues the run (docs/DESIGN.md "Pause").
			out.doing = "paused";
			out.doingSince = thread.pause?.since ?? thread.updatedAt;
		} else if (thread.worktreePending && thread.state === "idle") {
			out.doing = "making its worktree";
			out.doingSince = thread.worktreePending;
		} else if (thread.queuedSince) {
			out.doing = "waiting for a free slot";
			out.doingSince = thread.queuedSince;
			delete out.runStartedAt;
			delete out.runEndedAt;
		} else if (thread.background?.length && thread.state !== "running") {
			const waits = thread.background.map((b) => b.waitingOn).join(", ");
			out.doing = thread.state === "idle" ? `waiting on ${waits}` : `${thread.state}; in the background: ${waits}`;
			const since = thread.background[0]!.startedAt;
			out.doingSince = t?.runEndedAt && t.runEndedAt > since ? t.runEndedAt : since;
		} else if (t?.runEndedAt) {
			out.doing = t.doing;
			out.doingSince = t.doingSince;
		} else if (thread.state === "running") {
			out.doing = "starting";
		} else {
			// Never seen running, or its run ended without a settle we saw (stopped, killed).
			out.doing = thread.state;
		}
		return out;
	}

	/**
	 * Threads that run, have a background command, wait for a slot, or are paused in the middle of a run, agents first, then by
	 * when they started.
	 */
	snapshot(filter: { agentId?: string } = {}): ThreadActivity[] {
		const threads = this.store
			.listThreads(filter.agentId ? { agentId: filter.agentId } : {})
			.filter(
				(thread) =>
					thread.state === "running" ||
					thread.queuedSince !== undefined ||
					(thread.background?.length ?? 0) > 0 ||
					(thread.worktreePending !== undefined && thread.state === "idle") ||
					(thread.state === "paused" && thread.pause?.midRun === true),
			);
		return threads
			.map((thread) => this.view(thread, this.tracks.get(thread.id), ACTIVITY_RECENT_STEPS))
			.sort(
				(a, b) =>
					(a.role === "agent" ? 0 : 1) - (b.role === "agent" ? 0 : 1) ||
					(a.runStartedAt ?? a.doingSince).localeCompare(b.runStartedAt ?? b.doingSince),
			);
	}

	/**
	 * What the activity summarizer reads of a running thread: its title, its newest steps and
	 * assistant text, and `rev` (changes whenever they do). Undefined when it is not running.
	 */
	summaryInput(threadId: string): { rev: number; title: string; steps: string[]; lastText?: string } | undefined {
		const thread = this.store.getThread(threadId);
		const t = this.tracks.get(threadId);
		if (!thread || !t || t.runEndedAt || thread.state !== "running") return undefined;
		const title = thread.role === "agent" ? (this.store.getAgent(thread.agentId)?.name ?? thread.name) : thread.name;
		return {
			rev: t.rev,
			title,
			steps: t.steps.slice(-10).map((s) => s.text),
			...(t.lastText ? { lastText: t.lastText } : {}),
		};
	}

	/** Running thread ids with a live run. */
	runningIds(): string[] {
		return [...this.tracks.values()].filter((t) => !t.runEndedAt).map((t) => t.threadId);
	}

	/** Store a summary for the thread's current run (ignored when the run ended). */
	setSummary(threadId: string, text: string): void {
		const t = this.tracks.get(threadId);
		if (!t || t.runEndedAt) return;
		t.summary = { text, at: this.iso() };
		this.changed();
	}

	/** One thread with all kept steps (its last run when it is not running), or undefined. */
	get(threadId: string): ThreadActivity | undefined {
		const thread = this.store.getThread(threadId);
		if (!thread) return undefined;
		return this.view(thread, this.tracks.get(threadId), ACTIVITY_MAX_STEPS);
	}
}

/** A Pi session event read through `PiEventLike`; every field is checked before use. */
function piEventLike(event: { type: string }): PiEventLike {
	return event;
}

/** The fields of Pi session events the tracker reads. */
interface PiEventLike {
	type: string;
	toolCallId?: unknown;
	toolName?: unknown;
	args?: unknown;
	isError?: unknown;
	durationMs?: unknown;
	attempt?: unknown;
	maxAttempts?: unknown;
	assistantMessageEvent?: { type?: string };
	entry?: { type?: string };
	aborted?: unknown;
	result?: unknown;
	errorMessage?: unknown;
	message?: { role?: string; content?: unknown; usage?: { cost?: { total?: number } } };
}

/** The text parts of an assistant message's content, joined. */
function assistantText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) parts.push(text.trim());
		}
	}
	return parts.join("\n");
}

// ------------------------------------------------------------------ throttling

/** Cancels a timer started by `ThrottleTimers.setTimeout`. */
export type CancelTimer = () => void;

export interface ThrottleTimers {
	setTimeout(fn: () => void, ms: number): CancelTimer;
	now(): number;
}

const REAL_TIMERS: ThrottleTimers = {
	setTimeout: (fn, ms) => {
		const handle = setTimeout(fn, ms);
		handle.unref?.();
		return () => clearTimeout(handle);
	},
	now: () => Date.now(),
};

/**
 * Calls `fn` at most once per `ms`: the first call runs at once, later calls within the window
 * coalesce into one call at its end (so the last state always gets out).
 */
export class Throttle {
	private readonly fn: () => void;
	private readonly ms: number;
	private readonly timers: ThrottleTimers;
	private last = Number.NEGATIVE_INFINITY;
	private timer: CancelTimer | undefined;
	private disposed = false;

	constructor(fn: () => void, ms: number, timers: ThrottleTimers = REAL_TIMERS) {
		this.fn = fn;
		this.ms = ms;
		this.timers = timers;
	}

	trigger(): void {
		if (this.disposed || this.timer !== undefined) return;
		const wait = this.last + this.ms - this.timers.now();
		if (wait <= 0) {
			this.run();
			return;
		}
		this.timer = this.timers.setTimeout(() => {
			this.timer = undefined;
			this.run();
		}, wait);
	}

	private run(): void {
		if (this.disposed) return;
		this.last = this.timers.now();
		this.fn();
	}

	dispose(): void {
		this.disposed = true;
		this.timer?.();
		this.timer = undefined;
	}
}
