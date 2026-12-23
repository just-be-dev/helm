/**
 * Activity summaries: a cheap model (`models.activity`, default Haiku, thinking off) says in a few
 * words what each running thread is doing, for the activity box, where the raw live step
 * ("thinking", "running python3 - <<'E'") says little.
 *
 * A timer looks at running threads every `tickMs`. A thread gets a call only when its steps or
 * assistant text changed since its last summary (`ActivityTracker.summaryInput().rev`) and its
 * last call is at least `intervalMs` old; idle threads never. At most `maxConcurrent` calls run at
 * once. The summary lands on the thread's activity (`ThreadActivity.summary`), pushed with the
 * rest of the picture. Each call's session is kept in `activity/sessions/` for a day so the usage
 * ledger counts it under role `activity`.
 */

import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "../../store/fs.ts";
import { SideModelFallback } from "../side-models.ts";
import type { ModelRunner } from "../work/summarize.ts";
import type { ActivityTracker } from "./activity.ts";

export const ACTIVITY_SUMMARY_SYSTEM =
	"You watch a coding agent at work and say what it is doing. In at most 8 words, present tense, say what this agent is doing right now. No ids, no filler. Reply with the words only.";

/** Default: at most one call per thread per this long. */
export const ACTIVITY_SUMMARY_INTERVAL_MS = 50_000;
/** Kept this long so the usage ledger has scanned them. */
const SESSION_KEEP_MS = 86_400_000;
/** Rough cap of the prompt (about 2k tokens). */
const PROMPT_MAX_CHARS = 8000;

export interface ActivitySummarizerOptions {
	tracker: Pick<ActivityTracker, "runningIds" | "summaryInput" | "setSummary">;
	/** "provider/id", read on every tick; empty: off. */
	model: () => string;
	/** Runs one call; `env` is the thread's profile environment. */
	run: ModelRunner;
	/** The models to use, in order, when `model` has no credentials in the thread's profile. Absent: none. */
	fallbackModels?: (threadId: string) => (string | undefined)[];
	/** Whether the thread's profile has a login for a model. Absent: only the call's own error says. */
	hasLogin?: (threadId: string) => (model: string) => boolean;
	/** Extra environment for a thread's call (its agent's profile). */
	env?: (threadId: string) => Record<string, string>;
	/** Where call sessions go (kept a day, for the usage ledger); absent: temporary files. */
	sessionsDir?: string;
	intervalMs?: number;
	maxConcurrent?: number;
	now?: () => number;
	log?: { info(message: string): void; warn(message: string): void };
}

interface PerThread {
	/** `rev` the last call (or the one running) read. */
	rev: number;
	lastCallMs: number;
}

/** The prompt for one thread: title, newest steps, latest assistant text, cut to about 2k tokens. */
export function activityPrompt(input: { title: string; steps: string[]; lastText?: string }): string {
	const parts = [`Task title: ${input.title}`];
	if (input.lastText) parts.push(`Its latest message:\n${input.lastText.slice(-3000)}`);
	if (input.steps.length > 0)
		parts.push(`Its recent steps, oldest first:\n${input.steps.map((s) => `- ${s}`).join("\n")}`);
	parts.push("What is it doing right now? At most 8 words.");
	const text = parts.join("\n\n");
	return text.length > PROMPT_MAX_CHARS ? text.slice(-PROMPT_MAX_CHARS) : text;
}

/** The model's answer as one short line. */
export function cleanSummary(text: string): string {
	const line = (text.trim().split("\n")[0] ?? "").trim().replace(/^["'`*]+|["'`*.]+$/g, "");
	const words = line.split(/\s+/).filter(Boolean);
	return words.slice(0, 12).join(" ");
}

export class ActivitySummarizer {
	private readonly o: ActivitySummarizerOptions;
	private readonly state = new Map<string, PerThread>();
	private inFlight = 0;
	private readonly controller = new AbortController();
	private totalCostUsd = 0;
	private lastError = "";
	private readonly fallback: SideModelFallback;

	constructor(options: ActivitySummarizerOptions) {
		this.o = options;
		this.fallback = new SideModelFallback({
			warn: (m) => this.o.log?.warn(m),
			...(options.now ? { now: options.now } : {}),
		});
	}

	private now(): number {
		return (this.o.now ?? Date.now)();
	}

	/** Start the calls due now; resolves when they are done. */
	async tick(): Promise<void> {
		const model = this.o.model();
		if (!model || this.controller.signal.aborted) return;
		const running = new Set(this.o.tracker.runningIds());
		for (const id of this.state.keys()) if (!running.has(id)) this.state.delete(id);
		const interval = this.o.intervalMs ?? ACTIVITY_SUMMARY_INTERVAL_MS;
		const max = this.o.maxConcurrent ?? 1;
		const calls: Promise<void>[] = [];
		const due = [...running]
			.map((id) => ({ id, input: this.o.tracker.summaryInput(id), s: this.state.get(id) }))
			.filter(
				({ input, s }) =>
					input && input.rev > 0 && (!s || (s.rev !== input.rev && this.now() - s.lastCallMs >= interval)),
			)
			// The longest waiting first.
			.sort((a, b) => (a.s?.lastCallMs ?? 0) - (b.s?.lastCallMs ?? 0));
		for (const { id, input } of due) {
			if (this.inFlight >= max) break;
			if (!input) continue;
			this.state.set(id, { rev: input.rev, lastCallMs: this.now() });
			calls.push(this.call(id, model, input));
		}
		await Promise.all(calls);
	}

	private async call(threadId: string, model: string, input: { title: string; steps: string[]; lastText?: string }) {
		this.inFlight++;
		try {
			let sessionFile: string | undefined;
			if (this.o.sessionsDir) {
				prune(this.o.sessionsDir, this.now());
				sessionFile = join(
					this.o.sessionsDir,
					`${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}-${threadId}.jsonl`,
				);
			}
			const env = this.o.env ? this.o.env(threadId) : undefined;
			const answer = await this.fallback.run(
				"models.activity",
				env?.PI_CODING_AGENT_DIR ?? "main",
				model,
				this.o.fallbackModels?.(threadId) ?? [],
				(m) =>
					this.o.run(
						{
							system: ACTIVITY_SUMMARY_SYSTEM,
							prompt: activityPrompt(input),
							model: m,
							...(env ? { env } : {}),
							...(sessionFile ? { sessionFile } : {}),
						},
						this.controller.signal,
					),
				this.o.hasLogin?.(threadId),
			);
			this.totalCostUsd += answer.costUsd;
			const text = cleanSummary(answer.text);
			this.o.log?.info(
				`activity summary ${threadId}: "${text}" ($${answer.costUsd.toFixed(5)}, $${this.totalCostUsd.toFixed(4)} since start)`,
			);
			if (text) this.o.tracker.setSummary(threadId, text);
			this.lastError = "";
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// One line per new error, not one per call.
			if (message !== this.lastError && !this.controller.signal.aborted)
				this.o.log?.warn(`activity summary ${threadId} failed: ${message}`);
			this.lastError = message;
		} finally {
			this.inFlight--;
		}
	}

	/** Total cost of the calls since start, USD. */
	costUsd(): number {
		return this.totalCostUsd;
	}

	/** Run `tick` every `tickMs` until the returned function is called. */
	start(tickMs = 10_000): () => void {
		let busy = false;
		const timer = setInterval(() => {
			if (busy) return;
			busy = true;
			void this.tick().finally(() => {
				busy = false;
			});
		}, tickMs);
		timer.unref();
		return () => {
			clearInterval(timer);
			this.controller.abort();
		};
	}
}

function prune(dir: string, now: number): void {
	ensureDir(dir);
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".jsonl")) continue;
		const path = join(dir, name);
		try {
			if (now - statSync(path).mtimeMs > SESSION_KEEP_MS) rmSync(path, { force: true });
		} catch {
			// gone already
		}
	}
}
