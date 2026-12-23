/**
 * A fake Pi session for the compaction controller: a projection that grows turn by turn, reported
 * prompt tokens, idle state, `ctx.compact()` calls, statuses, and Pi's handling of the drafts and
 * results the controller returns (a compaction keeps the entries from `firstKeptEntryId`).
 */

import type {
	BoundaryDraft,
	CompactionContext,
	SummaryRequest,
	SummaryResult,
} from "../../src/extension/compaction/controller.ts";
import type { EntryLike, ProjectedLike } from "../../src/extension/compaction/plan.ts";
import { SUMMARY_SECTIONS } from "../../src/extension/compaction/prompt.ts";
import type { CompactionSettings } from "../../src/protocol/config.ts";

/** Text of about `tokens` tokens (the planner counts characters / 4). */
export const text = (tokens: number, fill = "x"): string => fill.repeat(tokens * 4);

export const SETTINGS: CompactionSettings = {
	enabled: true,
	model: "anthropic/claude-haiku-5-5",
	startTokens: 120_000,
	swapTokens: 160_000,
	keepRecentTokens: 25_000,
	minGrowthTokens: 0,
	maxFailures: 2,
	waitMs: 1000,
	idleCompactMinutes: 50,
	idleCompactMinTokens: 60_000,
};

/** A summary that follows the template. */
export function templateSummary(note = "the work so far"): string {
	return SUMMARY_SECTIONS.map((s) => `## ${s}\n- ${note}`).join("\n\n");
}

export class FakeSession implements CompactionContext {
	entries: ProjectedLike[] = [];
	/** Custom entries (not in the projection) on the branch, after the projection's entries. */
	custom: EntryLike[] = [];
	tokens: number | null = 0;
	idle = false;
	compactCalls = 0;
	statuses: Array<[string, string | undefined]> = [];
	hasUI = true;
	private seq = 0;
	ui = {
		setStatus: (key: string, value: string | undefined) => {
			this.statuses.push([key, value]);
		},
	};
	sessionManager = {
		buildSessionProjection: () => ({ entries: this.entries }),
		getBranch: () => [...this.entries.map((e) => e.sourceEntry), ...this.custom],
	};

	getContextUsage() {
		return { tokens: this.tokens };
	}
	isIdle() {
		return this.idle;
	}
	compact() {
		this.compactCalls++;
	}

	/** Messages shaped like Pi's: text content blocks; tool results answer a call. */
	private add(role: string, body: string): string {
		const id = `e${++this.seq}`;
		const content = [{ type: "text", text: body }];
		const message =
			role === "toolResult"
				? { role, toolCallId: `call-${id}`, toolName: "grep", content, isError: false, timestamp: this.seq }
				: role === "system"
					? { role, content: body, timestamp: this.seq }
					: { role, content, timestamp: this.seq };
		this.entries.push({ sourceEntry: { type: "message", id, message: { role } }, messages: [message] });
		return id;
	}
	user(tokens: number, label = "u"): string {
		return this.add("user", `${label}:${text(tokens)}`);
	}
	assistant(tokens: number, label = "a"): string {
		return this.add("assistant", `${label}:${text(tokens)}`);
	}
	toolResult(tokens: number): string {
		return this.add("toolResult", text(tokens));
	}
	system(): string {
		return this.add("system", "system prompt");
	}
	/** One user turn: a prompt, a tool call, its result, an answer. */
	turn(tokens: number): { userId: string } {
		const userId = this.user(Math.floor(tokens * 0.1));
		this.assistant(Math.floor(tokens * 0.1));
		this.toolResult(Math.floor(tokens * 0.6));
		this.assistant(Math.floor(tokens * 0.2));
		return { userId };
	}
	/** Pi appending a compaction: the summary, then the entries from firstKeptEntryId. */
	applyCompaction(summary: string, firstKeptEntryId: string, details?: unknown): string {
		const id = `c${++this.seq}`;
		const index = this.entries.findIndex((e) => e.sourceEntry.id === firstKeptEntryId);
		const kept = index >= 0 ? this.entries.slice(index) : [];
		this.entries = [
			{
				sourceEntry: { type: "compaction", id, summary, ...(details ? { data: details } : {}) },
				messages: [{ role: "compactionSummary", summary }],
			},
			...kept,
		];
		this.custom = [];
		this.tokens = null;
		return id;
	}
	/** Pi committing boundary drafts. */
	commit(drafts: BoundaryDraft[]): void {
		for (const draft of drafts) {
			if (draft.type === "custom")
				this.custom.push({ type: "custom", id: `x${++this.seq}`, customType: draft.customType, data: draft.data });
			else this.applyCompaction(draft.summary, draft.firstKeptEntryId ?? "", draft.details);
		}
	}
}

/** A summariser whose calls the test resolves or rejects. */
export class FakeSummarizer {
	calls: Array<{
		request: SummaryRequest;
		resolve: (summary?: string) => void;
		reject: (error: Error) => void;
	}> = [];
	summarize = (request: SummaryRequest): Promise<SummaryResult> =>
		new Promise((resolve, reject) => {
			this.calls.push({
				request,
				resolve: (summary = templateSummary()) =>
					resolve({ summary, model: "anthropic/claude-haiku-5-5", usage: { input: 1, output: 2 } }),
				reject,
			});
			request.signal.addEventListener("abort", () => {
				const error = new Error("aborted");
				error.name = "AbortError";
				reject(error);
			});
		});
	last() {
		const call = this.calls.at(-1);
		if (!call) throw new Error("no summary call");
		return call;
	}
}

export const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A FakeSession that also has what the real summariser uses (`model`, `modelRegistry`), answering
 * every summary request with `reply` (default: a summary that follows the template).
 */
export function sessionWithModel(reply: () => string = () => templateSummary()): FakeSession & {
	model: unknown;
	modelRegistry: unknown;
	summaryCalls: number;
} {
	const model = (id: string) => ({ provider: "anthropic", id, contextWindow: 200_000 });
	const session = Object.assign(new FakeSession(), { model: model("claude-opus-5-5"), summaryCalls: 0 });
	const out = Object.assign(session, {
		modelRegistry: {
			find: (_provider: string, id: string) => model(id),
			hasConfiguredAuth: () => true,
			complete: async () => {
				out.summaryCalls++;
				return {
					role: "assistant",
					content: [{ type: "text", text: reply() }],
					stopReason: "stop",
					usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.001 } },
				};
			},
		},
	});
	return out;
}

/** Grow a session to about `tokens` (turns of 20k) and report that many prompt tokens. */
export function grow(s: FakeSession, tokens: number): void {
	while (s.entries.length / 4 < tokens / 20_000) s.turn(20_000);
	s.tokens = tokens;
}
