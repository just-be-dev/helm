/**
 * Open questions (docs/DESIGN.md "Open questions"): a user message whose reply deferred the answer
 * stays open until the agent answers it, so the answer reaches Orchestrator even though it comes in
 * a later turn that no user message started (typically the turn that reads a thread report).
 *
 * - **Open.** A turn that answered a user message and started or messaged threads (`thread_start`,
 *   `thread_send`) deferred: its reply opens a question on the (latest) user message, waiting on
 *   those threads.
 * - **Answered.** A later turn that took a report from one of a question's threads, did not defer
 *   again (no threads started or messaged) and ended with text answers it. A turn that did defer adds
 *   its threads to the question and stays out of Orchestrator, as report turns do. The agent can also
 *   answer explicitly with `answer_user` (`agent.answer`).
 * - **Closed.** A reply to a newer user message that took a question's report answers it
 *   (`answered`); a newer message answered directly closes the older questions none of whose
 *   threads still works (`superseded`); a question open longer than the TTL expires (`expired`).
 *
 * The book is pure apart from its file: `agents/<slug>/questions.json`, written by helmd only.
 */

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ReplyQuestion } from "../../protocol/events.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { HelmStore } from "../../store/store.ts";

/** How long a question stays open without an answer. */
export const QUESTION_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** The user's question and the acknowledgement are kept to this many characters. */
export const QUESTION_TEXT_MAX = 600;

export interface OpenQuestion {
	messageId: string;
	/** The user's message, truncated. */
	text: string;
	askedAt: string;
	/** The reply that deferred it, truncated. */
	ack: string;
	openedAt: string;
	threadIds: string[];
}

/** What a settled agent turn did, for [`QuestionBook.settle`]. */
export interface TurnFacts {
	/** User messages the turn answered, oldest first, with their text and time. */
	user: Array<{ messageId: string; text: string; time: string }>;
	/** Final text. */
	text: string;
	/** Threads the agent started or messaged during the turn. */
	threadTouched: string[];
	/** Threads whose reports the turn took. */
	reportThreadIds: string[];
	/** The run failed (its text, if any, is not an answer). */
	failed: boolean;
}

export interface Closed {
	question: OpenQuestion;
	reason: "answered" | "superseded" | "expired";
}

export interface TurnOutcome {
	/** For `agent.reply.question`. */
	question?: ReplyQuestion;
	closed: Closed[];
}

export function clip(text: string, max = QUESTION_TEXT_MAX): string {
	const t = text.trim();
	return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

export class QuestionBook {
	private readonly store: HelmStore;
	private readonly cache = new Map<string, OpenQuestion[]>();

	constructor(store: HelmStore) {
		this.store = store;
	}

	private path(agentId: string): string {
		return join(this.store.agentPaths(agentId).dir, "questions.json");
	}

	/** The open questions of an agent, oldest first. */
	list(agentId: string): OpenQuestion[] {
		let list = this.cache.get(agentId);
		if (!list) {
			const raw = existsSync(this.path(agentId)) ? readJson<{ open?: OpenQuestion[] }>(this.path(agentId)) : undefined;
			list = Array.isArray(raw?.open) ? raw.open.filter((q) => q && typeof q.messageId === "string") : [];
			this.cache.set(agentId, list);
		}
		return list;
	}

	private save(agentId: string, list: OpenQuestion[]): void {
		this.cache.set(agentId, list);
		const path = this.path(agentId);
		try {
			if (list.length === 0) {
				if (existsSync(path)) rmSync(path, { force: true });
			} else writeJsonAtomic(path, { open: list });
		} catch {
			// The agent's directory is gone (deleted agent): nothing to keep.
		}
	}

	/** Forget an agent's questions (it was deleted). */
	forget(agentId: string): void {
		this.cache.delete(agentId);
	}

	/**
	 * An agent's turn settled. `busy(threadId)` says whether a thread still works (running,
	 * queued or waiting on an answer), for superseding.
	 */
	settle(agentId: string, facts: TurnFacts, now: Date, busy: (threadId: string) => boolean): TurnOutcome {
		const list = [...this.list(agentId)];
		const out: TurnOutcome = { closed: [] };
		const deferred = facts.threadTouched.length > 0;
		const hasText = !facts.failed && facts.text.trim().length > 0;
		const reported = list.filter((q) => q.threadIds.some((id) => facts.reportThreadIds.includes(id)));
		const latest = facts.user.at(-1);
		const userIds = new Set(facts.user.map((u) => u.messageId));
		let next = list.filter((q) => !userIds.has(q.messageId));

		if (latest) {
			if (deferred && !facts.failed) {
				const q: OpenQuestion = {
					messageId: latest.messageId,
					text: clip(latest.text),
					askedAt: latest.time,
					ack: clip(facts.text),
					openedAt: now.toISOString(),
					threadIds: [...new Set(facts.threadTouched)],
				};
				next.push(q);
				out.question = {
					messageId: q.messageId,
					status: "open",
					text: q.text,
					askedAt: q.askedAt,
					threadIds: [...q.threadIds],
				};
			}
			if (hasText && !deferred) {
				// This reply also answers what its reports were about, and settles older questions whose
				// threads are all done.
				for (const q of next) {
					if (reported.includes(q)) out.closed.push({ question: q, reason: "answered" });
					else if (!q.threadIds.some(busy)) out.closed.push({ question: q, reason: "superseded" });
				}
				next = next.filter((q) => !out.closed.some((c) => c.question === q));
			} else if (deferred) {
				for (const q of reported) addThreads(q, facts.threadTouched);
			}
		} else if (reported.length > 0) {
			if (deferred) {
				for (const q of reported) addThreads(q, facts.threadTouched);
			} else if (hasText) {
				const [answered, ...rest] = [...reported].reverse();
				if (answered) {
					out.question = {
						messageId: answered.messageId,
						status: "answered",
						text: answered.text,
						askedAt: answered.askedAt,
						threadIds: [...answered.threadIds],
						ack: answered.ack,
					};
				}
				for (const q of rest) out.closed.push({ question: q, reason: "answered" });
				next = next.filter((q) => !reported.includes(q));
			}
		}
		this.save(agentId, next);
		return out;
	}

	/** Answer a question explicitly (`answer_user`): the one named, else the only open one. */
	answer(agentId: string, messageId: string | undefined): OpenQuestion {
		const list = this.list(agentId);
		let q: OpenQuestion | undefined;
		if (messageId) {
			q = list.find((x) => x.messageId === messageId);
			if (!q) throw new Error(`no open question ${messageId}${describeOpen(list)}`);
		} else if (list.length === 1) {
			q = list[0];
		} else if (list.length === 0) {
			throw new Error(
				"no open question: your final message reaches the user when it answers their message or an open question",
			);
		} else {
			throw new Error(`${list.length} questions are open; pass messageId${describeOpen(list)}`);
		}
		const found = q as OpenQuestion;
		this.save(
			agentId,
			list.filter((x) => x !== found),
		);
		return found;
	}

	/** Close the questions open longer than `ttlMs`, across `agentIds`. */
	expire(agentIds: string[], now: Date, ttlMs: number): Array<Closed & { agentId: string }> {
		const out: Array<Closed & { agentId: string }> = [];
		for (const agentId of agentIds) {
			const list = this.list(agentId);
			const stale = list.filter((q) => now.getTime() - Date.parse(q.openedAt) >= ttlMs);
			if (stale.length === 0) continue;
			this.save(
				agentId,
				list.filter((q) => !stale.includes(q)),
			);
			for (const question of stale) out.push({ agentId, question, reason: "expired" });
		}
		return out;
	}
}

function addThreads(q: OpenQuestion, ids: string[]): void {
	for (const id of ids) if (!q.threadIds.includes(id)) q.threadIds.push(id);
}

function describeOpen(list: OpenQuestion[]): string {
	if (list.length === 0) return "";
	return `. Open: ${list.map((q) => `${q.messageId} ("${clip(q.text, 80)}")`).join(", ")}`;
}
