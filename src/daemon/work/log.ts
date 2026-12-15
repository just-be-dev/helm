/**
 * The work log: what helmd records per agent from the events it publishes, and its file
 * `agents/<id>/work/log.jsonl` (one `WorkLogEntry` per line, oldest first).
 *
 * `WorkLogExtractor.extract(event)` is pure apart from the state it keeps (the previous digest of
 * each agent, thread names), so the live listener and the backfill from `events.jsonl` share it.
 */

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import type { HelmEvent } from "../../protocol/events.ts";
import type { Digest, Thread } from "../../protocol/model.ts";
import type { Task } from "../../protocol/tasks.ts";
import {
	WORK_LOG_MAX,
	WORK_LOG_MAX_DAYS,
	WORK_TEXT_MAX,
	type WorkLogEntry,
	type WorkLogKind,
} from "../../protocol/work.ts";
import { ensureDir, isNotFound, writeFileAtomic } from "../../store/fs.ts";
import { agentPaths, type HelmPaths } from "../../store/paths.ts";
import { LegacyIds } from "../../store/migrate-agents.ts";
import { isAgentThreadId } from "../../store/store.ts";

/** Cut text to `max` characters on a word boundary when one is near, marking the cut. */
export function excerpt(text: string, max: number): string {
	const t = text.trim();
	if (t.length <= max) return t;
	const cut = t.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${space > max * 0.8 ? cut.slice(0, space) : cut}…`;
}

/**
 * Commit hashes in text: 7 to 40 hex characters with a digit and a letter, not part of a longer
 * word or a uuid, and not a needs-you item id (`⚑ e65ef2c3`). At most five.
 */
export function commitsIn(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/(?<!⚑ )(?<![\w-])[0-9a-f]{7,40}(?![\w-])/g)) {
		const hash = m[0];
		if (!/\d/.test(hash) || !/[a-f]/.test(hash)) continue;
		if (!out.includes(hash)) out.push(hash);
		if (out.length >= 5) break;
	}
	return out;
}

/** A user message that delivers a needs-you answer (`needsYou.answer`, shown as "Answer to ⚑ …"). */
function isAnswer(messageId: string, text: string): boolean {
	return messageId.startsWith("a-") || text.startsWith("Answer to ⚑");
}

function answerText(answer: { option?: string; text?: string } | undefined): string | undefined {
	if (!answer) return undefined;
	const parts = [answer.option, answer.text].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
	return parts.length > 0 ? excerpt(parts.join(": "), WORK_TEXT_MAX.other) : undefined;
}

/** Work-log kinds from before crew threads became threads; read as the new kinds. */
const LEGACY_WORK_KINDS: Readonly<Record<string, WorkLogEntry["kind"]>> = {
	crew_start: "thread_start",
	crew_report: "thread_report",
	crew_end: "thread_end",
};

export class WorkLogExtractor {
	private readonly digests = new Map<string, Digest>();
	private readonly names = new Map<string, string>();
	/** The outcome last seen of each done task, so a task's outcome is logged once. */
	private readonly outcomes = new Map<string, string>();
	private readonly lookup: (threadId: string) => Thread | undefined;

	constructor(lookup: (threadId: string) => Thread | undefined = () => undefined) {
		this.lookup = lookup;
	}

	/** Start from the known done tasks (live: the stored ones), so their outcomes are not logged again. */
	seedTasks(tasks: readonly Task[]): void {
		for (const t of tasks) if (t.status === "done" && t.outcome) this.outcomes.set(t.id, t.outcome);
	}

	/** Done tasks whose outcome is new since last seen (and now seen). */
	private newOutcomes(tasks: readonly Task[]): Task[] {
		return tasks.filter((task) => {
			const outcome = task.outcome?.trim();
			if (task.status !== "done" || !outcome || this.outcomes.get(task.id) === outcome) return false;
			this.outcomes.set(task.id, outcome);
			return true;
		});
	}

	/** Start from a known digest (live: the stored one), so its items are not logged as new. */
	seedDigest(agentId: string, digest: Digest): void {
		this.digests.set(agentId, digest);
	}

	private threadName(threadId: string): string | undefined {
		return this.names.get(threadId) ?? this.lookup(threadId)?.name;
	}

	private isThread(threadId: string, agentId: string): boolean {
		const thread = this.lookup(threadId);
		if (thread) return thread.role === "thread";
		return !isAgentThreadId(threadId, agentId) && threadId !== agentId;
	}

	/** The log entries an event makes, with its agent. Empty for events that are not work. */
	extract(event: HelmEvent): { agentId: string; entries: WorkLogEntry[] } | undefined {
		const agentId = event.agentId;
		if (!agentId) return undefined;
		const out: WorkLogEntry[] = [];
		const add = (kind: WorkLogKind, text: string, max: number, extra: Partial<WorkLogEntry> = {}): void => {
			const n = out.length;
			const entry: WorkLogEntry = {
				id: n === 0 ? `e${event.seq}` : `e${event.seq}.${n}`,
				seq: event.seq,
				time: event.time,
				kind,
				text: excerpt(text, max),
				...extra,
			};
			if (kind === "done" || kind === "reply" || kind === "thread_report" || kind === "resolved") {
				const commits = commitsIn(text);
				if (commits.length > 0) entry.commits = commits;
			}
			out.push(entry);
		};
		const threadExtra = (threadId: string): Partial<WorkLogEntry> => {
			const name = this.threadName(threadId);
			return name ? { threadId, threadName: name } : { threadId };
		};
		switch (event.type) {
			case "agent.message": {
				if (event.source === "user") {
					const kind = isAnswer(event.messageId, event.text) ? "answer" : "ask";
					add(kind, event.text, WORK_TEXT_MAX.ask, { messageId: event.messageId });
				} else if (event.source === "schedule") {
					add("schedule", event.text, WORK_TEXT_MAX.other, { messageId: event.messageId });
				}
				break;
			}
			case "agent.reply": {
				if (event.text.trim().length === 0) break;
				const extra: Partial<WorkLogEntry> = {};
				if (event.inReplyTo) extra.messageId = event.inReplyTo;
				add("reply", event.text, WORK_TEXT_MAX.other, extra);
				break;
			}
			case "thread.created": {
				this.names.set(event.thread.id, event.thread.name);
				if (event.thread.role !== "thread") break;
				add("thread_start", event.thread.task ?? event.thread.name, WORK_TEXT_MAX.brief, threadExtra(event.thread.id));
				break;
			}
			case "thread.reply": {
				if (event.role !== "thread" || event.aborted || event.text.trim().length === 0) break;
				const extra = threadExtra(event.threadId);
				if (event.usage.costUsd > 0) extra.costUsd = event.usage.costUsd;
				add("thread_report", event.text, WORK_TEXT_MAX.report, extra);
				break;
			}
			case "thread.state": {
				if (event.state !== "error" || event.prev === "error" || !this.isThread(event.threadId, agentId)) break;
				add("thread_end", event.error ?? "failed", WORK_TEXT_MAX.other, {
					...threadExtra(event.threadId),
					outcome: "error",
				});
				break;
			}
			case "thread.archived": {
				if (event.thread.role !== "thread") break;
				this.names.set(event.thread.id, event.thread.name);
				add("thread_end", event.thread.name, WORK_TEXT_MAX.other, {
					...threadExtra(event.thread.id),
					outcome: "archived",
				});
				break;
			}
			case "task.changed": {
				// A finished task's outcome is a done item (digest_done holds only outcomes without a task).
				for (const task of this.newOutcomes(event.tasks)) {
					const extra: Partial<WorkLogEntry> = { itemId: `task-${task.id}` };
					if (task.startedAt) Object.assign(extra, threadExtra(task.id));
					add("done", `${task.title}: ${task.outcome?.trim()}`, WORK_TEXT_MAX.other, extra);
				}
				break;
			}
			case "digest.changed": {
				const prev = this.digests.get(agentId);
				this.digests.set(agentId, event.digest);
				// By id or text: an agent that sets its digest without ids gets new ids every time.
				const before = new Set((prev?.needsYou ?? []).flatMap((i) => [i.id, i.text]));
				for (const item of event.digest.needsYou) {
					if (before.has(item.id) || before.has(item.text)) continue;
					const extra: Partial<WorkLogEntry> = { itemId: item.id };
					if (item.threadId) Object.assign(extra, threadExtra(item.threadId));
					add("needs_you", item.text, WORK_TEXT_MAX.other, extra);
				}
				for (const record of event.resolved ?? []) {
					const extra: Partial<WorkLogEntry> = { itemId: record.itemId, outcome: record.outcome };
					const answer = answerText(record.answer);
					if (answer) extra.answer = answer;
					if (record.answer?.messageId) extra.messageId = record.answer.messageId;
					add("resolved", record.text, WORK_TEXT_MAX.other, extra);
				}
				const done = new Set((prev?.done ?? []).flatMap((i) => [i.id, i.text]));
				// Only items new since the previous digest; with no previous one (the start of a backfill),
				// the whole list is new.
				for (const item of event.digest.done) {
					if (done.has(item.id) || done.has(item.text) || before.has(item.id)) continue;
					const extra: Partial<WorkLogEntry> = { itemId: item.id };
					if (item.threadId) Object.assign(extra, threadExtra(item.threadId));
					add("done", item.text, WORK_TEXT_MAX.other, extra);
				}
				break;
			}
			default:
				return undefined;
		}
		return out.length > 0 ? { agentId, entries: out } : undefined;
	}
}

/** A short tag for a machine id (`-k3x9`), so work-log ids made on two machines never collide. */
export function machineTag(machineId: string | undefined): string {
	if (!machineId) return "";
	const n = createHash("sha256").update(machineId).digest().readUInt32BE(0);
	return `-${(n % 36 ** 4).toString(36).padStart(4, "0")}`;
}

/**
 * One agent's log file, cached in memory once read.
 *
 * Entries come with the seq of the event that made them, but event seqs are per machine: once an
 * agent moved (portable agents), the log holds another machine's higher seqs. `append` keeps the
 * log's seqs increasing by shifting a batch past the last one, and ends every id with this
 * machine's tag (`e601-k3x9`), so ids stay unique when two machines' logs merge.
 */
export class WorkLog {
	private entries: WorkLogEntry[] | undefined;
	private readonly path: string;
	private readonly dir: string;
	private readonly max: number;
	private readonly home: string;
	private readonly tag: string;
	/** The highest event seq appended by this process: an event seen twice is logged once. */
	private lastEventSeq = 0;

	constructor(paths: HelmPaths, agentId: string, options: { max?: number; machineId?: string } = {}) {
		this.home = paths.home;
		const p = agentPaths(paths, agentId);
		this.path = p.workLog;
		this.dir = p.workDir;
		this.max = options.max ?? WORK_LOG_MAX;
		this.tag = machineTag(options.machineId);
	}

	/** `entries` (made from events), numbered after seq `last` and tagged with this machine. */
	private stamp(entries: readonly WorkLogEntry[], last: number): WorkLogEntry[] {
		if (entries.length === 0) return [];
		const first = Math.min(...entries.map((e) => e.seq));
		const shift = first > last ? 0 : last + 1 - first;
		if (shift === 0 && this.tag === "") return [...entries];
		return entries.map((e) => {
			const seq = e.seq + shift;
			return { ...e, id: `${e.id.replace(/^e\d+/, `e${seq}`)}${this.tag}`, seq };
		});
	}

	/** True when the file exists (a backfill has run or entries were logged). */
	exists(): boolean {
		this.load();
		return this.existed;
	}
	private existed = false;

	all(): readonly WorkLogEntry[] {
		return this.load();
	}

	/** Entries with `seq > afterSeq`, oldest first. */
	since(afterSeq: number): WorkLogEntry[] {
		return this.load().filter((e) => e.seq > afterSeq);
	}

	lastSeq(): number {
		const all = this.load();
		return all[all.length - 1]?.seq ?? 0;
	}

	append(entries: readonly WorkLogEntry[]): void {
		if (entries.length === 0) return;
		const all = this.load();
		const unseen = entries.filter((e) => e.seq > this.lastEventSeq);
		if (unseen.length === 0) return;
		this.lastEventSeq = Math.max(...unseen.map((e) => e.seq));
		const fresh = this.stamp(unseen, this.lastSeq());
		ensureDir(this.dir);
		appendFileSync(this.path, fresh.map((e) => `${JSON.stringify(e)}\n`).join(""));
		this.existed = true;
		all.push(...fresh);
		if (all.length > this.max * 1.2) this.trim();
	}

	/** Write the whole log (a backfill), trimmed. */
	replace(entries: readonly WorkLogEntry[]): void {
		this.entries = this.stamp(entries, 0);
		this.lastEventSeq = Math.max(0, ...entries.map((e) => e.seq));
		this.trim(true);
	}

	/** Keep the newest `max` entries and none older than `WORK_LOG_MAX_DAYS`, then rewrite the file. */
	private trim(force = false): void {
		const all = this.load();
		const cutoff = Date.now() - WORK_LOG_MAX_DAYS * 86_400_000;
		let kept = all.filter((e) => Date.parse(e.time) >= cutoff);
		if (kept.length > this.max) kept = kept.slice(kept.length - this.max);
		if (!force && kept.length === all.length) return;
		this.entries = kept;
		ensureDir(this.dir);
		writeFileAtomic(this.path, kept.map((e) => `${JSON.stringify(e)}\n`).join(""));
		this.existed = true;
	}

	private load(): WorkLogEntry[] {
		if (this.entries) return this.entries;
		let text = "";
		try {
			text = readFileSync(this.path, "utf8");
			this.existed = true;
		} catch (error) {
			if (!isNotFound(error)) throw error;
		}
		const entries: WorkLogEntry[] = [];
		const legacy = new LegacyIds(this.home); // lazy: reads nothing until used
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				let e = JSON.parse(line) as WorkLogEntry;
				// Entries from before the agents rename name an agent's own thread `<id>-agent`.
				if (LegacyIds.mayHold(line)) e = legacy.upgrade(e);
				// and use the kinds `crew_start`, `crew_report`, `crew_end` (the log is append-only).
				const kind = LEGACY_WORK_KINDS[e.kind as string];
				if (kind) e = { ...e, kind };
				if (typeof e.seq === "number" && typeof e.id === "string") entries.push(e);
			} catch {
				// A torn last line after a crash: skip it.
			}
		}
		this.entries = entries;
		return entries;
	}
}
