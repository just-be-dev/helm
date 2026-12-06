/**
 * Replays real Pi session files through Helm's compaction controller and reports the context size
 * after each swap, the number of swaps and a prompt-cache cost estimate. Dev tool, not a test.
 *
 *   node test/compaction/replay.ts [--start 110000 --swap 140000 --keep 15000 --min-growth 40000] [--latency 1] \
 *     ~/.helm/agents/<agent>/sessions/<thread>.jsonl...
 *
 * The session's messages are taken in file order (the full history: Pi appends compactions, it does
 * not delete). Boundaries: a `turn_end` before every assistant message that follows a tool result,
 * and a settled run before every user message. Summaries are fake (about 2.8k tokens, the median of
 * real ones) and get ready after `latency x (25 s + 1 s per 1000 summarised tokens)` of the
 * session's own clock. Prompt tokens are the planner's estimate plus the session's fixed overhead
 * (system prompt and tools), calibrated on its first calls. Cost: Opus input $5/M, cache write 1.25x,
 * read 0.1x; a swap rewrites the whole prompt.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type BoundaryDraft, CompactionController } from "../../src/extension/compaction/controller.ts";
import {
	estimateEntriesTokens,
	estimateMessageTokens,
	type ProjectedLike,
	tokenScale,
} from "../../src/extension/compaction/plan.ts";
import { capToolOutputs } from "../../src/extension/compaction/tool-cap.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		start: { type: "string", default: "110000" },
		swap: { type: "string", default: "140000" },
		keep: { type: "string", default: "15000" },
		"min-growth": { type: "string", default: "40000" },
		latency: { type: "string", default: "1" },
		/** Tokens of each fake summary (2800: the median of the old full summaries). */
		"summary-tokens": { type: "string", default: "2800" },
		/** Cap tool results in the projection as the context hook does (tool-cap.ts). */
		"tool-cap": { type: "boolean", default: false },
		verbose: { type: "boolean", default: false },
	},
});

type Projected = ProjectedLike;
interface Entry {
	type: string;
	timestamp?: string | number;
	message?: Message;
}
interface Message {
	role: string;
	stopReason?: string;
	usage?: Record<string, number>;
	timestamp?: number;
}

const SUMMARY_TOKENS = Number(values["summary-tokens"]);
const PRICE = 5 / 1e6;

function seconds(entry: Entry | undefined, message?: Message): number {
	const t = entry?.timestamp ?? message?.timestamp;
	return typeof t === "number" ? t / 1000 : Date.parse(String(t)) / 1000;
}

function promptTokens(u: Record<string, number> | undefined): number {
	if (!u) return 0;
	return (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

async function replay(file: string) {
	const raw = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l): Entry => JSON.parse(l));
	const messages = raw.filter((e) => e.type === "message" && e.message && e.message.role !== "system");
	// Real tokens per estimated token, measured on the whole session (as the planner does on its
	// projection). The simulated prompt is `overhead + scale x estimate`; the planner sees messages
	// without usage (so it plans in estimated tokens) and gets `keep / scale`: the same cut it makes
	// with the session's own usage.
	const scale = tokenScale(
		messages.map((e, i) => ({ sourceEntry: { type: "message", id: `s${i}` }, messages: [e.message] })),
	);
	// Overhead: real prompt tokens minus the scaled estimate of the conversation before the call,
	// median of the first calls (before any compaction).
	const samples: number[] = [];
	for (let i = 0; i < messages.length && samples.length < 15; i++) {
		const m = messages[i]!.message as Message;
		if (m.role !== "assistant" || !m.usage) continue;
		const before = scale * messages.slice(0, i).reduce((n: number, e) => n + estimateMessageTokens(e.message), 0);
		const real = promptTokens(m.usage);
		if (real > 0) samples.push(real - before);
	}
	samples.sort((a, b) => a - b);
	const overhead = samples[Math.floor(samples.length / 2)] ?? 25_000;

	const settings = {
		enabled: true,
		model: "anthropic/claude-haiku-4-5",
		startTokens: Number(values.start),
		swapTokens: Number(values.swap),
		keepRecentTokens: Math.round(Number(values.keep) / scale),
		minGrowthTokens: Number(values["min-growth"]),
		maxFailures: 2,
		waitMs: 60_000,
		idleCompactMinutes: 0,
		idleCompactMinTokens: 60_000,
	};
	let now = seconds(messages[0]);
	let projection: Projected[] = [];
	const custom: Projected["sourceEntry"][] = [];
	let idle = false;
	let seq = 0;
	const pending: Array<{ at: number; resolve: () => void }> = [];
	const swaps: Array<{ before: number; after: number }> = [];
	let summaryInput = 0;
	let summaryCalls = 0;
	const tokens = () => Math.round(overhead + scale * estimateEntriesTokens(projection));
	const ctx = {
		hasUI: false,
		ui: { setStatus() {} },
		getContextUsage: () => ({ tokens: tokens() }),
		isIdle: () => idle,
		sessionManager: {
			buildSessionProjection: () => ({ entries: projection }),
			getBranch: () => [...projection.map((e) => e.sourceEntry), ...custom],
		},
		compact: () => {
			queueMicrotask(async () => {
				const result = await c.onBeforeCompact(ctx, { reason: "manual" });
				if (!result) return;
				apply(result.compaction.summary, result.compaction.firstKeptEntryId);
				c.onCompacted({ fromExtension: true, compactionEntry: { details: result.compaction.details } });
			});
		},
	};
	function apply(summary: string, firstKept: string) {
		const before = tokens();
		const index = projection.findIndex((e) => e.sourceEntry.id === firstKept);
		if (index < 0) throw new Error(`cut ${firstKept} not in the projection`);
		projection = [
			{
				sourceEntry: { type: "compaction", id: `c${++seq}`, summary },
				messages: [{ role: "compactionSummary", summary }],
			},
			...projection.slice(index),
		];
		custom.length = 0;
		swaps.push({ before, after: tokens() });
		swapTurns.push(turns);
	}
	const c = new CompactionController({
		role: "thread",
		settings: async () => settings,
		appendEntry: (customType: string, data: unknown) => {
			custom.push({ type: "custom", id: `x${++seq}`, customType, data } as never);
		},
		summarize: (request: { messages: unknown[]; signal: AbortSignal }) => {
			const input = request.messages.reduce((n: number, m) => n + estimateMessageTokens(m), 0);
			summaryInput += input;
			summaryCalls++;
			const latency = Number(values.latency) * (25 + input / 1000);
			return new Promise((res, rej) => {
				pending.push({
					at: now + latency,
					resolve: () => res({ summary: "s".repeat(SUMMARY_TOKENS * 4), model: "fake/haiku" }),
				});
				request.signal.addEventListener("abort", () =>
					rej(Object.assign(new Error("aborted"), { name: "AbortError" })),
				);
			});
		},
		log: values.verbose ? (m: string) => console.error(`  ${m}`) : undefined,
	});
	c.onSessionStart(ctx);

	async function advance(to: number) {
		now = Math.max(now, to);
		pending.sort((a, b) => a.at - b.at);
		while (pending.length && pending[0]!.at <= now) {
			pending.shift()!.resolve();
			// Not c.idle(): a summary started meanwhile is resolved by a later advance.
			for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
		}
	}
	function commit(drafts: BoundaryDraft[]) {
		for (const d of drafts) {
			if (d.type === "compaction") apply(d.summary, d.firstKeptEntryId ?? "");
			else custom.push({ type: "custom", id: `x${++seq}`, customType: d.customType, data: d.data } as never);
		}
	}

	let cost = 0;
	let writeCost = 0;
	let readCost = 0;
	let turns = 0;
	const swapTurns: number[] = [];
	let lastPrompt = 0;
	let prev: Message | undefined;
	let prevTime = now;
	for (const entry of messages) {
		const m = entry.message as Message;
		const t = seconds(entry, m);
		if (m.role === "user" && prev?.role === "assistant") {
			// The run ended at the previous assistant message: settle, then idle until this message.
			await advance(prevTime);
			commit(await c.onBeforeSettle(ctx, "completed"));
			idle = true;
			await c.onSettled(ctx);
			await new Promise((r) => setTimeout(r, 0));
			await advance(t);
			await new Promise((r) => setTimeout(r, 0));
			idle = false;
		} else if (m.role === "assistant" && prev?.role === "toolResult") {
			await advance(t);
			commit(await c.onTurnEnd(ctx));
		} else await advance(t);
		if (m.role === "assistant") {
			const prompt = tokens();
			const written = swaps.length && lastPrompt > prompt ? prompt : Math.max(0, prompt - lastPrompt);
			cost += PRICE * (1.25 * written + 0.1 * (prompt - written));
			writeCost += PRICE * 1.25 * written;
			readCost += PRICE * 0.1 * (prompt - written);
			turns++;
			lastPrompt = prompt;
		}
		const visible = values["tool-cap"]
			? capToolOutputs([{ ...m, usage: undefined }], () => "t:e").messages[0]
			: { ...m, usage: undefined };
		projection.push({
			sourceEntry: { type: "message", id: `m${++seq}`, message: { role: m.role } },
			messages: [visible],
		});
		prev = m;
		prevTime = t;
	}
	c.dispose();
	const gaps = swapTurns.slice(1).map((t, i) => t - swapTurns[i]!);
	return { overhead, scale, swaps, cost, writeCost, readCost, turns, gaps, summaryCalls, summaryInput };
}

const all: number[] = [];
const ratios: number[] = [];
let totalCost = 0;
let totalSwaps = 0;
let totalSummary = 0;
let totalTurns = 0;
let totalWrite = 0;
let totalRead = 0;
const allGaps: number[] = [];
for (const file of positionals) {
	const r = await replay(file);
	const after = r.swaps.map((s) => Math.round(s.after / 1000));
	const before = r.swaps.map((s) => Math.round(s.before / 1000));
	all.push(...r.swaps.map((s) => s.after));
	ratios.push(...r.swaps.map((s) => s.after / s.before));
	totalCost += r.cost;
	totalSwaps += r.swaps.length;
	totalSummary += r.summaryInput;
	totalTurns += r.turns;
	totalWrite += r.writeCost;
	totalRead += r.readCost;
	allGaps.push(...r.gaps);
	console.log(
		`${file.split("/").pop()}: overhead ${Math.round(r.overhead / 1000)}k, scale ${r.scale.toFixed(2)}, ${r.swaps.length} swaps, before ${before.join(",")}k, after ${after.join(",")}k, summaries ${r.summaryCalls}`,
	);
}
all.sort((a, b) => a - b);
const q = (p: number) => Math.round((all[Math.floor(p * (all.length - 1))] ?? 0) / 1000);
console.log(
	`TOTAL swaps ${totalSwaps}, post-swap k: min ${q(0)} p25 ${q(0.25)} median ${q(0.5)} p75 ${q(0.75)} max ${q(1)}, cache $${totalCost.toFixed(1)}, summary input ${Math.round(totalSummary / 1000)}k, after/before median ${(ratios.sort((a, b) => a - b)[Math.floor(ratios.length / 2)] ?? 0).toFixed(2)}`,
);
allGaps.sort((a, b) => a - b);
const per100 = (x: number) => ((100 * x) / Math.max(1, totalTurns)).toFixed(2);
console.log(
	`TURNS ${totalTurns}, turns between swaps median ${allGaps[Math.floor(allGaps.length / 2)] ?? "-"} (n ${allGaps.length}), per 100 turns: cache write $${per100(totalWrite)}, cache read $${per100(totalRead)}, total $${per100(totalWrite + totalRead)}`,
);
