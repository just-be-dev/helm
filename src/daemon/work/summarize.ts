/**
 * Folding the work log into the rolling summary: the prompt, the model call (a short-lived Pi
 * child with no tools, no extensions, no session history), and reading the reply back into a
 * `WorkSummary`. One model call per batch of new log entries, never per event.
 */

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiChildFactory } from "../../pi-child/types.ts";
import { parseModelRef } from "../../protocol/config.ts";
import { ENV } from "../../protocol/env.ts";
import { formatLocalDateTime } from "../../protocol/time.ts";
import {
	WORK_EARLIER_MAX,
	WORK_OUTCOME_MAX,
	WORK_RECAP_MAX,
	WORK_STATUSES,
	WORK_SUMMARY_MAX,
	WORK_TITLE_MAX,
	type WorkEntry,
	type WorkLogEntry,
	type WorkSources,
	type WorkStatus,
	type WorkSummary,
} from "../../protocol/work.ts";
import { settleWithin, withTimeout } from "../supervisor/util.ts";
import { excerpt } from "./log.ts";

/** Characters of log text per batch (about 12k tokens). Larger backlogs take several calls. */
export const BATCH_CHARS = 48_000;
/** Batches per summary run; older entries beyond them are skipped (they fall under "earlier"). */
export const MAX_BATCHES = 6;

/** How much of each kind of log entry the model sees (the log keeps more, for the views). */
const PROMPT_TEXT_MAX: Record<WorkLogEntry["kind"], number> = {
	ask: 1200,
	answer: 400,
	schedule: 200,
	reply: 400,
	thread_start: 600,
	thread_report: 600,
	thread_end: 120,
	needs_you: 300,
	resolved: 300,
	done: 300,
};

export const SUMMARY_SYSTEM_PROMPT = `You keep the "Recent work" summary of a Helm agent: one short paragraph for the user about what shipped lately (the recap), and behind it the pieces of work the agent did, newest first, which the agent reads as its memory. An agent is an agent that owns one purpose for the user; it answers the user's messages, starts threads (other agents) with a brief, reads their reports, asks the user to decide things (needs-you items) and lists finished things in its digest.

You get the current summary (JSON) and the new entries of the agent's work log. Update the summary so it covers the new entries too, and reply with JSON only (no prose, no code fence):

{"entries":[ENTRY, ...],"earlier":"...","recap":"..."}

ENTRY is either {"id":"w-3"} to keep an existing entry unchanged, or a full entry:
{"id":"w-3" or "new","title":"...","summary":"...","status":"done|in_progress|waiting|abandoned","outcome":"...","logIds":["e123","e140"],"commits":["9a134ec"]}

Rules:
- One entry per piece of work, not per thread or message: group the user's requests, follow-ups, threads, decisions and results that belong to the same goal (e.g. "Text wrapping in the app": the user reported overflow in the transcript, then in modals, then asked for a holistic fix; root cause found, shared helpers, overflow guard; merged 9a134ec).
- title: a few words naming the work (at most ${WORK_TITLE_MAX} characters).
- summary: 1 to 3 plain sentences (at most ${WORK_SUMMARY_MAX} characters): what the user asked and why, what was done (threads, decisions the user made), and how it ended. Name commits and thread ids when the log has them. No Markdown.
- status: done (finished or merged), in_progress, waiting (on the user or something else), abandoned (dropped, superseded, failed and given up).
- outcome: at most a few words, e.g. "merged 9a134ec", "waiting for merge approval", "answered: no change needed".
- commits: every commit that this piece of work produced (its merge, its branch's commits), as named in the log; not commits of other work that a log entry happens to mention, and not the main branch a thread started from. [] when none. For an existing entry give the full list again.
- logIds: the ids (in brackets in the log) of the entries this piece of work covers, at least the user's requests and the thread briefs. For an existing entry give only the new ids; the old ones are kept.
- Questions the user asked that needed no work can be one short entry, or folded into "earlier" when minor. Leave out Helm's own housekeeping (restarts, empty turns).
- Order newest activity first. Keep at most MAX_ENTRIES entries; fold the oldest into "earlier": one short paragraph (at most ${WORK_EARLIER_MAX} characters) that compresses older work, updated rather than replaced.
- recap: what the user reads. One short paragraph of plain prose, 2 to 4 sentences and under 80 words (at most ${WORK_RECAP_MAX} characters), about what shipped: draw it from ALL your entries with status "done" (not only the ones these log entries touched), newest first, and name the three to five most notable (merged, deployed, released, a decision taken), each in a few plain words. Mention nothing in progress or waiting: the user sees that elsewhere. Only when no entry is done, say so in one sentence, optionally naming what is underway. No list, no headings, no Markdown, no statuses, no thread ids, costs, commit hashes or build instructions, no questions that needed no work, no Helm housekeeping. Write it anew each time.
- Use only what the log and the current summary say. Do not invent outcomes.`;

/** The model's job, as one prompt: the current summary and the new log entries. */
export function buildPrompt(
	previous: WorkSummary | undefined,
	batch: readonly WorkLogEntry[],
	maxEntries: number,
): string {
	const current = previous
		? {
				entries: previous.entries.map((e) => ({
					id: e.id,
					title: e.title,
					summary: e.summary,
					status: e.status,
					...(e.outcome ? { outcome: e.outcome } : {}),
					...(e.sources.commits.length > 0 ? { commits: e.sources.commits } : {}),
					updatedAt: e.updatedAt.slice(0, 16),
				})),
				earlier: previous.earlier,
				...(previous.recap ? { recap: previous.recap } : {}),
			}
		: { entries: [], earlier: "" };
	const lines = batch.map(formatLogLine);
	return [
		`Keep at most ${maxEntries} entries (MAX_ENTRIES = ${maxEntries}).`,
		"",
		"<current-summary>",
		JSON.stringify(current, null, 1),
		"</current-summary>",
		"",
		"<new-log-entries>",
		...(lines.length > 0 ? lines : ["(none: keep the entries and write the recap)"]),
		"</new-log-entries>",
		"",
		'Reply with the updated summary as JSON only. Write "recap" last, from the entries you just wrote whose status is "done": what shipped, not what is in progress.',
	].join("\n");
}

/** One log entry as the model sees it. */
export function formatLogLine(e: WorkLogEntry): string {
	const when = formatLocalDateTime(e.time);
	const who: string[] = [];
	if (e.threadId) who.push(e.threadName ? `${e.threadId} "${e.threadName}"` : e.threadId);
	if (e.itemId) who.push(`item ${e.itemId}`);
	if (e.outcome) who.push(e.outcome);
	if (e.answer) who.push(`answer: ${e.answer}`);
	if (e.costUsd !== undefined) who.push(`$${e.costUsd.toFixed(2)}`);
	const text = excerpt(e.text, PROMPT_TEXT_MAX[e.kind]).replace(/\s*\n\s*/g, " / ");
	return `[${e.id}] ${when} ${e.kind}${who.length ? ` (${who.join(", ")})` : ""}: ${text}`;
}

/** Split new entries into batches of about `BATCH_CHARS`, oldest first; at most `MAX_BATCHES` (the newest). */
export function batches(entries: readonly WorkLogEntry[], chars = BATCH_CHARS, max = MAX_BATCHES): WorkLogEntry[][] {
	const out: WorkLogEntry[][] = [];
	let current: WorkLogEntry[] = [];
	let size = 0;
	for (const e of entries) {
		const n = formatLogLine(e).length + 1;
		if (current.length > 0 && size + n > chars) {
			out.push(current);
			current = [];
			size = 0;
		}
		current.push(e);
		size += n;
	}
	if (current.length > 0) out.push(current);
	return out.length > max ? out.slice(out.length - max) : out;
}

/** What the model may return. */
interface ReplyEntry {
	id?: unknown;
	title?: unknown;
	summary?: unknown;
	status?: unknown;
	outcome?: unknown;
	logIds?: unknown;
	commits?: unknown;
}

/** The first JSON object in a reply (the model may wrap it in a fence or add a word). */
export function parseJsonObject(text: string): Record<string, unknown> {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error("the reply holds no JSON object");
	const value: unknown = JSON.parse(text.slice(start, end + 1));
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("the reply is not a JSON object");
	return value as Record<string, unknown>;
}

const clean = (value: unknown, max: number): string =>
	typeof value === "string" ? excerpt(value.replace(/\s+/g, " "), max) : "";

function emptySources(): WorkSources {
	return { logIds: [], messageIds: [], threadIds: [], needsYouIds: [], commits: [] };
}

function addUnique(list: string[], value: string | undefined): void {
	if (value && !list.includes(value)) list.push(value);
}

/** Merge the sources of `logIds` (looked up in `log`) into `sources`; commits are `entryCommits`' job. */
export function addSources(
	sources: WorkSources,
	logIds: readonly string[],
	log: ReadonlyMap<string, WorkLogEntry>,
): void {
	for (const id of logIds) {
		const e = log.get(id);
		if (!e) continue;
		addUnique(sources.logIds, id);
		if ((e.kind === "ask" || e.kind === "answer") && e.messageId) addUnique(sources.messageIds, e.messageId);
		if (e.kind === "resolved" && e.messageId) addUnique(sources.messageIds, e.messageId);
		if (e.threadId) addUnique(sources.threadIds, e.threadId);
		if ((e.kind === "needs_you" || e.kind === "resolved") && e.itemId) addUnique(sources.needsYouIds, e.itemId);
	}
}

/** Commits an entry keeps. */
export const WORK_COMMITS_MAX = 10;

/** A sentence that says something was merged ("not merged", "before merging" do not count). */
const MERGED = /^(?!.*\b(?:not|never|un|before|n't|without)\s*merg).*\bmerg/i;
/** Text just before a hash that makes it the base a branch sits on, not its merge. */
const BASE = /(?:onto|on top of|based on|from|rebased|main|head)\W*$/i;
/** Where `hash` stands in `text` as a word, or -1. */
const mentionAt = (text: string, hash: string): number => text.search(new RegExp(`(?<![\\w-])${hash}(?![\\w-])`));
const THREAD_ID = /\b[a-z0-9]+(?:-[a-z0-9]+)*-\d+\b/g;

/**
 * The commits that are clearly this entry's, never every hash in a cited log entry (an agent's
 * reply often names several merges, or the main head a branch sits on):
 * - hashes the model listed for the entry, kept only when a log entry the entry cites names them
 *   (a prefix either way matches; the log's spelling is kept) and not only as a base or as
 *   another thread's merge;
 * - merges the log ties to the entry's threads: a hash in a sentence that says "merge" and, in the
 *   part of it around the hash (split at commas and "and"), names one of the entry's threads, or
 *   names no thread at all in a log entry of one of its threads; not a negated merge ("not
 *   merged") and not a base ("rebased onto main (9a134ec)").
 * Oldest mention first, at most `WORK_COMMITS_MAX` (the newest).
 */
export function entryCommits(
	sources: WorkSources,
	modelCommits: readonly string[],
	log: ReadonlyMap<string, WorkLogEntry>,
): string[] {
	const cited = sources.logIds
		.map((id) => log.get(id))
		.filter((e): e is WorkLogEntry => e !== undefined)
		.sort((a, b) => a.seq - b.seq);
	const threads = new Set(sources.threadIds);
	const picked = new Set<string>();
	const wanted = modelCommits.map((c) => c.trim().toLowerCase()).filter((c) => /^[0-9a-f]{7,40}$/.test(c));
	for (const e of cited) {
		if (!e.commits?.length) continue;
		const own = e.threadId !== undefined && threads.has(e.threadId);
		const parts = e.text.split(/[.;!?\n]+(?:\s|$)/).flatMap((sentence) => sentence.split(/,|\band\b/));
		for (const hash of e.commits) {
			if (!wanted.some((c) => c.startsWith(hash) || hash.startsWith(c))) continue;
			// A hash the model names counts unless every mention is a base or another thread's.
			const mentions = parts.filter((part) => mentionAt(part, hash) >= 0);
			const fits = (part: string): boolean => {
				const at = mentionAt(part, hash);
				if (BASE.test(part.slice(Math.max(0, at - 30), at))) return false;
				const named = part.match(THREAD_ID) ?? [];
				return named.length === 0 || named.some((t) => threads.has(t));
			};
			if (mentions.length === 0 || mentions.some(fits)) picked.add(hash);
		}
		for (const sentence of e.text.split(/[.;!?\n]+(?:\s|$)/)) {
			if (!MERGED.test(sentence)) continue;
			for (const part of sentence.split(/,|\band\b/)) {
				const named = part.match(THREAD_ID) ?? [];
				const ours = named.length > 0 ? named.some((t) => threads.has(t)) : own;
				if (!ours) continue;
				for (const hash of e.commits) {
					const at = mentionAt(part, hash);
					if (at >= 0 && !BASE.test(part.slice(Math.max(0, at - 30), at))) picked.add(hash);
				}
			}
		}
	}
	const order = cited.flatMap((e) => e.commits ?? []);
	return [...new Set(order.filter((c) => picked.has(c)))].slice(-WORK_COMMITS_MAX);
}

export interface ApplyOptions {
	agentId: string;
	maxEntries: number;
	/** Every log entry by id (to resolve sources and times). */
	log: ReadonlyMap<string, WorkLogEntry>;
	/** Seq of the newest entry of the batch. */
	throughSeq: number;
	now: string;
}

/** Read the model's reply into the next summary. Throws when the reply is not usable. */
export function applyReply(previous: WorkSummary | undefined, reply: string, options: ApplyOptions): WorkSummary {
	const json = parseJsonObject(reply);
	if (!Array.isArray(json.entries)) throw new Error("the reply has no entries list");
	const before = new Map((previous?.entries ?? []).map((e) => [e.id, e]));
	let next = nextIdNumber(previous);
	const seen = new Set<string>();
	const entries: WorkEntry[] = [];
	for (const raw of json.entries as ReplyEntry[]) {
		if (!raw || typeof raw !== "object") continue;
		const id = typeof raw.id === "string" ? raw.id : "new";
		const old = before.get(id);
		if (old && seen.has(id)) continue;
		const title = clean(raw.title, WORK_TITLE_MAX);
		if (old && !title && raw.summary === undefined) {
			seen.add(id);
			entries.push(old);
			continue;
		}
		const summary = clean(raw.summary, WORK_SUMMARY_MAX);
		if (!title && !summary) continue;
		const status = WORK_STATUSES.includes(raw.status as WorkStatus)
			? (raw.status as WorkStatus)
			: (old?.status ?? "done");
		const sources = old ? structuredClone(old.sources) : emptySources();
		const logIds = Array.isArray(raw.logIds) ? raw.logIds.filter((x): x is string => typeof x === "string") : [];
		addSources(sources, logIds, options.log);
		const modelCommits = Array.isArray(raw.commits)
			? raw.commits.filter((x): x is string => typeof x === "string")
			: (old?.sources.commits ?? []);
		sources.commits = entryCommits(sources, modelCommits, options.log);
		const times = sources.logIds
			.map((l) => options.log.get(l)?.time)
			.filter((t): t is string => t !== undefined)
			.sort();
		const entry: WorkEntry = {
			id: old ? id : `w-${next++}`,
			title: title || old?.title || excerpt(summary, WORK_TITLE_MAX),
			summary: summary || old?.summary || "",
			status,
			updatedAt: times[times.length - 1] ?? old?.updatedAt ?? options.now,
			sources,
		};
		const startedAt = old?.startedAt ?? times[0];
		if (startedAt) entry.startedAt = startedAt;
		const outcome = raw.outcome === undefined ? old?.outcome : clean(raw.outcome, WORK_OUTCOME_MAX);
		if (outcome) entry.outcome = outcome;
		seen.add(entry.id);
		entries.push(entry);
	}
	if (entries.length === 0 && (previous?.entries.length ?? 0) > 0 && typeof json.earlier !== "string")
		throw new Error("the reply dropped every entry");
	// Newest activity first, however the model ordered them; then the bound.
	entries.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
	const earlier = typeof json.earlier === "string" ? clean(json.earlier, WORK_EARLIER_MAX) : (previous?.earlier ?? "");
	const recap = clean(json.recap, WORK_RECAP_MAX) || previous?.recap;
	return {
		agentId: options.agentId,
		...(recap ? { recap } : {}),
		entries: entries.slice(0, options.maxEntries),
		earlier,
		throughSeq: options.throughSeq,
		updatedAt: options.now,
		nextId: next,
		...(previous?.totalCostUsd !== undefined ? { totalCostUsd: previous.totalCostUsd } : {}),
	};
}

function nextIdNumber(previous: WorkSummary | undefined): number {
	let max = previous?.nextId ?? 0;
	for (const e of previous?.entries ?? []) {
		const n = Number(e.id.replace(/^w-/, ""));
		if (Number.isFinite(n) && n >= max) max = n + 1;
	}
	return Math.max(1, max);
}

// ---------------------------------------------------------------------------- the model call

export interface ModelCall {
	system: string;
	prompt: string;
	/** "provider/id". */
	model: string;
	/** Extra environment of the call (a profile's agent directory). */
	env?: Record<string, string>;
	/** Where Pi keeps the call's session; kept afterwards (the usage ledger reads it). Default: a temporary file, removed. */
	sessionFile?: string;
}

export interface ModelAnswer {
	text: string;
	costUsd: number;
}

/**
 * Pi's "Model … not found" with the Helm setting that chose the model, so the reader knows what to
 * change. Other errors pass through.
 */
export function withModelHint(message: string, model: string, setting: string): string {
	if (!/model .* not found/i.test(message)) return message;
	return `${message} (the model is "${model}" from ${setting} in Helm's config.json; set it to a model \`pi --list-models\` lists)`;
}

/** Runs one prompt on a model; helmd's default is a short-lived Pi child (`piModelRunner`). */
export type ModelRunner = (call: ModelCall, signal: AbortSignal) => Promise<ModelAnswer>;

/** Pi's flags for a one-prompt call: no tools, skills, context files, templates, themes or MCP. */
export const ONE_CALL_PI_ARGS: readonly string[] = [
	"--no-tools",
	"--no-skills",
	"--no-context-files",
	"--no-prompt-templates",
	"--no-themes",
	"--no-mcp",
];

/**
 * One prompt through a fresh `pi --mode rpc` with no tools, skills, context files or thinking, in
 * `call.sessionFile` (helmd's usage ledger counts it there), else in a temporary file removed
 * afterwards.
 *
 * Extensions stay on, like in agent and threads children: a provider can come from an extension
 * (`pi-sub-anthropic`), and with `--no-extensions` Pi does not know its models ("Model … not
 * found"). `--no-tools` keeps extension tools off; `HELM_ROLE` is cleared so a global Helm install
 * registers nothing in the call.
 */
export function piModelRunner(
	factory: PiChildFactory,
	options: { command: string; timeoutMs?: number; extraArgs?: string[]; name?: string },
): ModelRunner {
	return async (call, signal) => {
		const model = parseModelRef(call.model);
		if (!model) throw new Error(`recentWork.model "${call.model}" is not "provider/id"`);
		const temporary = call.sessionFile === undefined;
		const sessionFile =
			call.sessionFile ??
			join(tmpdir(), `helm-recent-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
		const child = factory({
			sessionFile,
			cwd: tmpdir(),
			model,
			thinking: "off",
			env: { [ENV.role]: "", ...(call.env ?? {}) },
			command: options.command,
			extraArgs: [...ONE_CALL_PI_ARGS, ...(options.extraArgs ?? [])],
			appendSystemPrompt: [call.system],
			name: options.name ?? "Helm recent work",
		});
		const timeoutMs = options.timeoutMs ?? 180_000;
		const onAbort = (): void => {
			void child.stop({ timeoutMs: 1000 }).catch(() => undefined);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await withTimeout(child.start(), timeoutMs, "Pi did not start in time");
			if (signal.aborted) throw new Error("aborted");
			await child.prompt(call.prompt);
			const run = await child.waitForSettled(timeoutMs);
			if (!run) throw new Error("the summary model did not answer in time");
			if (run.stopReason === "error" || run.aborted)
				throw new Error(run.errorMessage ?? (run.aborted ? "aborted" : "the model failed"));
			return { text: run.text, costUsd: run.usage.costUsd };
		} finally {
			signal.removeEventListener("abort", onAbort);
			await settleWithin(
				child.stop({ timeoutMs: 2000 }).catch(() => undefined),
				5000,
			);
			if (temporary) rmSync(sessionFile, { force: true });
		}
	};
}
