/**
 * Main moved under a thread (docs/DESIGN.md "Main moved under a thread"): when a project's main branch
 * gets new commits (a merge, a push, a fetch by anyone) that change files an unmerged thread branch
 * changed too, the thread is told, once, to rebase before it reports.
 *
 * - Main is read from the ref files of each repository that has such branches, every
 *   `MAIN_MOVES_TICK_MS`; git runs only after a move that held for one tick, so a burst is one move.
 * - A running thread gets the line between steps; an idle one at the start of its next turn, and is
 *   never woken. An idle thread whose branch waits for the user's review: its agent, the same way.
 * - One unread notice per thread (`Supervisor.setNotice`): a later move replaces it with one that
 *   covers both, and it is taken back when it no longer holds (the branch rebased, or was merged).
 * - `run/main-moves.json` holds what main was, the threads still to be checked, and the notices out,
 *   so a helmd restart neither misses a move nor repeats a notice.
 * - helmd only reads: it never fetches, rebases or touches a worktree.
 */

import { join } from "node:path";
import type { Thread, WorktreeInfo } from "../../protocol/model.ts";
import { reviewLink } from "../../protocol/review.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import { readCheckoutState } from "../live-reload/git.ts";
import { digestsOf } from "../supervisor/digests.ts";
import { supervisorOf } from "../supervisor/index.ts";
import type { Supervisor } from "../supervisor/supervisor.ts";
import { contains, isMain, type Landed, type MainRefs, overlap, RefReader, readMain, TreeDiffs } from "./git.ts";

export const MAIN_MOVES_TICK_MS = 10_000;
/** A thread whose check fails this often (a git error or timeout) is skipped until main moves again. */
const MAX_TRIES = 3;
const FILES_SHOWN = 3;
const SUBJECT_MAX = 80;

type WorktreeThread = Thread & { worktree: WorktreeInfo };

interface RepoState {
	main: string;
	/** Main's refs as last read. */
	refs: Record<string, string>;
	/** Main's tips whose commits are accounted for (none contains another). */
	seen: string[];
}

interface MovesState {
	repos: Record<string, RepoState>;
	/** Threads to check, with main's tips they were last checked against. `recheck`: only an unread notice. */
	owed: Record<string, { since: string[]; tries?: number; recheck?: true }>;
	/** Notices sent and maybe unread: to which thread, against which tips, and the branch's commit then. */
	told: Record<string, { to: string; since: string[]; head: string; text: string }>;
}

/** A running watcher, for tests. */
export interface MainMoves {
	tick(): Promise<void>;
}

const byDaemon = new WeakMap<DaemonContext, MainMoves>();

export function mainMovesOf(ctx: DaemonContext): MainMoves | undefined {
	return byDaemon.get(ctx);
}

export function mainMovesPath(ctx: DaemonContext): string {
	return join(ctx.paths.runDir, "main-moves.json");
}

/** One line of text from the repository: no control characters, cut. */
function oneLine(text: string, max: number): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is removed.
	const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** `"Subject" (abc1234), "Other" (def5678) and 2 more commits` and `a.ts, b.ts, c.ts and 4 more`. */
function describe(landed: Landed): { commits: string; files: string } {
	const commits = landed.commits.map((c) => `"${oneLine(c.subject, SUBJECT_MAX)}" (${c.hash})`).join(", ");
	const files = landed.files.slice(0, FILES_SHOWN).map((f) => oneLine(f, 200));
	const rest = landed.files.length - files.length;
	return {
		commits: landed.more > 0 ? `${commits} and ${landed.more} more commit${landed.more === 1 ? "" : "s"}` : commits,
		files: rest > 0 ? `${files.join(", ")} and ${rest} more` : files.join(", "),
	};
}

/** The line a thread gets. `onto` is `main` or `origin/main`. */
export function threadNotice(landed: Landed, onto: string): string {
	const { commits, files } = describe(landed);
	return `[helm] ${onto} moved: ${commits} changed files your branch changes too: ${files}. Rebase onto ${onto} before you report.`;
}

/** The line its agent gets when the thread is idle and its branch waits for the user's review. */
export function agentNotice(thread: Pick<Thread, "id" | "name">, landed: Landed, onto: string): string {
	const { commits, files } = describe(landed);
	return `[helm] ${onto} moved: ${commits} changed files the branch of ${thread.name} (${thread.id}) changes too: ${files}. That branch waits for the user's review and needs a rebase onto ${onto} before it is merged; the thread was not told.`;
}

const noticeKey = (threadId: string) => `main-moved:${threadId}`;

/** The name of the ref a rebase goes onto: local main, unless only origin's has the newest commits. */
function rebaseOnto(repo: RepoState): string {
	const newest = repo.seen.at(-1);
	const at = (ref: string) => repo.refs[ref] === newest;
	const originOnly = at(`refs/remotes/origin/${repo.main}`) && !at(`refs/heads/${repo.main}`);
	return originOnly ? `origin/${repo.main}` : repo.main;
}

class Watcher implements MainMoves {
	private readonly ctx: DaemonContext;
	private readonly supervisor: Supervisor;
	private readonly reader = new RefReader();
	private readonly abort = new AbortController();
	/** Refs that changed, as read one tick ago: a move counts once it holds for a tick. */
	private readonly settling = new Map<string, string>();
	private readonly state: MovesState;
	private saved: string;
	private running: Promise<void> | undefined;

	constructor(ctx: DaemonContext, supervisor: Supervisor) {
		this.ctx = ctx;
		this.supervisor = supervisor;
		let stored: Partial<MovesState> | undefined;
		try {
			stored = readJson<Partial<MovesState>>(mainMovesPath(ctx));
		} catch (error) {
			ctx.log.warn(`main-moves: ${mainMovesPath(ctx)} is unreadable; starting from main as it is now`, error);
		}
		this.state = { repos: stored?.repos ?? {}, owed: stored?.owed ?? {}, told: stored?.told ?? {} };
		this.saved = JSON.stringify(this.state);
	}

	async close(): Promise<void> {
		this.abort.abort();
		await this.running;
	}

	tick(): Promise<void> {
		this.running ??= this.look()
			.catch((error: unknown) => {
				if (!this.abort.signal.aborted) this.ctx.log.warn("main-moves: check failed", error);
			})
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}

	private save(): void {
		const text = JSON.stringify(this.state);
		if (text === this.saved) return;
		writeJsonAtomic(mainMovesPath(this.ctx), this.state);
		this.saved = text;
	}

	private async look(): Promise<void> {
		if (this.abort.signal.aborted) return;
		const all = this.ctx.store
			.listThreads({ role: "thread" })
			.filter((t): t is WorktreeThread => t.worktree !== undefined);
		const byRepo = new Map<string, WorktreeThread[]>();
		for (const t of all) {
			if (t.state === "archived" || t.worktreePending || !actsHere(this.ctx, t.agentId)) continue;
			const list = byRepo.get(t.worktree.repo);
			if (list) list.push(t);
			else byRepo.set(t.worktree.repo, [t]);
		}
		for (const repo of Object.keys(this.state.repos)) if (!byRepo.has(repo)) delete this.state.repos[repo];

		const threads = new Map<string, WorktreeThread>();
		for (const [repo, list] of byRepo) {
			const main = readMain(this.reader, repo);
			if (!main) continue;
			const based = list.filter((t) => isMain(t.worktree.baseBranch, main.name));
			for (const t of based) threads.set(t.id, t);
			await this.follow(repo, main, based);
		}
		await this.recheckUnread(threads);
		this.save();

		const diffs = new TreeDiffs();
		for (const threadId of Object.keys(this.state.owed)) {
			if (this.abort.signal.aborted) return;
			const thread = threads.get(threadId);
			if (thread) await this.check(thread, all, diffs);
			else if (this.ctx.store.getThread(threadId)?.state !== "archived" && this.ctx.store.getThread(threadId)) continue;
			else delete this.state.owed[threadId];
		}
		this.save();
	}

	/** Compare main with what it was; a move that held for a tick puts the repository's threads in `owed`. */
	private async follow(repo: string, main: MainRefs, threads: WorktreeThread[]): Promise<void> {
		const known = this.state.repos[repo];
		if (!known || known.main !== main.name) {
			this.state.repos[repo] = { main: main.name, refs: main.refs, seen: [...new Set(Object.values(main.refs))] };
			return;
		}
		// A ref that is missing for a moment (git rewriting it) keeps its last value.
		const refs = { ...known.refs, ...main.refs };
		const now = JSON.stringify(refs);
		if (now === JSON.stringify(known.refs)) {
			this.settling.delete(repo);
			return;
		}
		if (this.settling.get(repo) !== now) {
			this.settling.set(repo, now);
			return;
		}
		this.settling.delete(repo);
		const since = known.seen;
		let seen = since;
		for (const tip of new Set(Object.values(refs))) {
			const old = await Promise.all(seen.map((s) => contains(repo, s, tip, this.abort.signal)));
			if (old.includes(true)) continue; // nothing new: a push of what was merged here, a reset
			const inTip = await Promise.all(seen.map((s) => contains(repo, tip, s, this.abort.signal)));
			seen = [...seen.filter((_, i) => !inTip[i]), tip].slice(-4);
		}
		if (this.abort.signal.aborted) return; // git was cut short: look again after the restart
		this.state.repos[repo] = { main: main.name, refs, seen };
		if (seen === since) return;
		this.ctx.log.info(`main-moves: ${main.name} of ${repo} moved to ${seen.at(-1)?.slice(0, 10)}`);
		for (const t of threads) {
			const owed = this.state.owed[t.id];
			this.state.owed[t.id] = { since: owed && !owed.recheck ? owed.since : since };
		}
	}

	/** Forget notices that were read; look again at an unread one whose branch changed or is gone. */
	private async recheckUnread(threads: Map<string, WorktreeThread>): Promise<void> {
		for (const [threadId, told] of Object.entries(this.state.told)) {
			if (!this.supervisor.hasNotice(told.to, noticeKey(threadId))) {
				delete this.state.told[threadId];
				continue;
			}
			const thread = threads.get(threadId);
			const stored = this.ctx.store.getThread(threadId);
			if (!stored || stored.state === "archived") await this.takeBack(threadId, told.to);
			else if (thread && !this.state.owed[threadId] && this.headOf(thread) !== told.head)
				this.state.owed[threadId] = { since: told.since, recheck: true };
		}
	}

	private async takeBack(threadId: string, from: string): Promise<void> {
		const commit = () => {
			delete this.state.told[threadId];
			this.save();
		};
		await this.supervisor.setNotice(from, noticeKey(threadId), undefined, { expectUnread: false, commit });
	}

	private headOf(thread: WorktreeThread): string | undefined {
		const { path, repo, branch } = thread.worktree;
		return this.reader.head(path) ?? this.reader.branch(repo, branch);
	}

	/** Compare one thread's branch with what landed, and set, replace or take back its notice. */
	private async check(thread: WorktreeThread, all: WorktreeThread[], diffs: TreeDiffs): Promise<void> {
		const owed = this.state.owed[thread.id];
		const repo = this.state.repos[thread.worktree.repo];
		if (!owed || !repo) return;
		const checkout = readCheckoutState(thread.worktree.path);
		// Mid-rebase (or a git command running) HEAD is in between: look again next tick.
		if (checkout.operation) return;
		const head = this.headOf(thread);
		const done = () => {
			delete this.state.owed[thread.id];
			this.save();
		};
		if (!head) return done();
		try {
			// Twice at most: Pi can read the notice being replaced while its successor is worked out.
			for (const last of [false, true]) {
				const told = this.state.told[thread.id];
				const unread = told !== undefined && !last && this.supervisor.hasNotice(told.to, noticeKey(thread.id));
				if (owed.recheck && !unread) return done();
				const since = unread ? told.since : owed.since;
				const query = {
					repo: thread.worktree.repo,
					tips: [...new Set(Object.values(repo.refs))],
					since,
					head,
					otherTips: this.otherTips(thread, head, all),
					signal: this.abort.signal,
				};
				const landed = await overlap(checkout.error ? query : { ...query, worktree: thread.worktree.path }, diffs);
				const now = this.ctx.store.getThread(thread.id);
				if (!now || now.state === "archived") return; // the next tick cleans up
				const agentThread = now.state !== "running" && this.awaitsReview(now) ? this.agentThread(now) : undefined;
				const to = agentThread ?? thread.id;
				const text =
					landed && (agentThread ? agentNotice(now, landed, rebaseOnto(repo)) : threadNotice(landed, rebaseOnto(repo)));
				if (unread && told.to === to && told.text === text) {
					told.head = head;
					return done();
				}
				if (unread && told.to !== to) await this.takeBack(thread.id, told.to);
				if (!text && !(unread && told.to === to)) return done();
				const commit = () => {
					if (text) this.state.told[thread.id] = { to, since, head, text };
					else delete this.state.told[thread.id];
					done();
				};
				const expectUnread = unread && told.to === to;
				if (await this.supervisor.setNotice(to, noticeKey(thread.id), text, { expectUnread, commit })) {
					if (text) this.ctx.log.info(`main-moves: told ${to} about ${thread.id}`);
					return;
				}
			}
		} catch (error) {
			if (this.abort.signal.aborted) return;
			owed.tries = (owed.tries ?? 0) + 1;
			this.ctx.log.warn(`main-moves: could not check ${thread.id} (try ${owed.tries})`, error);
			if (owed.tries >= MAX_TRIES) done();
		}
	}

	/**
	 * Tips of other threads' branches in the repository that would mean `thread` is stacked on them. Not
	 * a branch made from this one, nor of two at the same commit the newer.
	 */
	private otherTips(thread: WorktreeThread, head: string, all: WorktreeThread[]): string[] {
		const { repo, branch } = thread.worktree;
		return all.flatMap((t) => {
			if (t.id === thread.id || t.state === "archived") return [];
			if (t.worktree.repo !== repo || t.worktree.baseBranch === branch) return [];
			const tip = this.reader.branch(repo, t.worktree.branch);
			return tip && (tip !== head || t.createdAt < thread.createdAt) ? [tip] : [];
		});
	}

	private agentThread(thread: Thread): string | undefined {
		return this.ctx.store.getAgent(thread.agentId)?.threadId;
	}

	/**
	 * Whether the thread's branch waits for the user: its agent has an open needs-you item that links
	 * its review, is its pull request ready to merge, or offers to approve it; or its task is delivered.
	 */
	private awaitsReview(thread: Thread): boolean {
		const items = digestsOf(this.ctx)?.current(thread.agentId).needsYou ?? [];
		const link = reviewLink(thread.id);
		return (
			items.some(
				(i) =>
					i.link === link ||
					(i.pullRequest?.threadId === thread.id && i.pullRequest.attention === "merge") ||
					(i.threadId === thread.id && i.options?.some((o) => /^approve\b/i.test(o.label))),
			) || this.ctx.store.getTask(thread.id)?.status === "delivered"
		);
	}
}

export function mainMovesPlugin(): DaemonPlugin {
	return (ctx) => {
		const supervisor = supervisorOf(ctx);
		if (!supervisor) {
			ctx.log.warn("main-moves: no supervisor; threads are not told when main moves");
			return () => undefined;
		}
		const watcher = new Watcher(ctx, supervisor);
		const timer = ctx.clock.setInterval(() => void watcher.tick(), MAIN_MOVES_TICK_MS);
		byDaemon.set(ctx, watcher);
		return () => {
			byDaemon.delete(ctx);
			timer.clear();
			return watcher.close();
		};
	};
}

export const defaultMainMovesPlugin: DaemonPlugin = mainMovesPlugin();
