/**
 * Guided review in helmd: resolving whose review a caller may touch, the current branch review
 * (cached per head), the guide served for it (author, stale author, or flat), the user's state,
 * and sending review comments to the thread. The plugin (`plugin.ts`) wires these to the
 * `review.*` methods; `artifact.sendComments` with `review: true` calls `sendReviewComments`.
 */

import { randomUUID } from "node:crypto";
import type { ArtifactCommentTarget } from "../../protocol/artifacts.ts";
import { forbidden, invalidParams, notFound } from "../../protocol/errors.ts";
import type { Agent, DeliveryOutcome, Thread, WorktreeInfo } from "../../protocol/model.ts";
import {
	type ReviewComment,
	type ReviewGuide,
	type ReviewHunkText,
	type ReviewStale,
	type ReviewState,
	reviewLink,
} from "../../protocol/review.ts";
import type { HelmStore } from "../../store/store.ts";
import type { ConnectionInfo, DaemonContext } from "../context.ts";
import type { DiffHunk } from "./diff.ts";
import { runGit } from "./git.ts";
import { buildFlatGuide } from "./guide.ts";
import { type BranchReview, buildBranchReview } from "./skeleton.ts";
import { latestGuide, readGuide, readState, withReviewLock, writeState } from "./store.ts";

/** A thread whose branch can be reviewed, with its agent and the agent's Drive. */
export interface ReviewTarget {
	agent: Agent;
	thread: Thread;
	worktree: WorktreeInfo;
	drive: string;
}

/**
 * The review a connection names. A thread reaches only its own (an omitted `threadId` means it);
 * an agent only its own agent's threads; the user's connections any thread (`agentId`, when
 * given, must be the thread's agent).
 */
export function resolveTarget(
	store: HelmStore,
	conn: Pick<ConnectionInfo, "role" | "agentId" | "threadId">,
	agentId: string | undefined,
	threadId: string | undefined,
): ReviewTarget {
	let id = threadId;
	if (conn.role === "thread") {
		id ??= conn.threadId;
		if (id !== conn.threadId) throw forbidden("a thread may only use its own review");
	}
	if (!id) throw invalidParams("threadId is required");
	const thread = store.getThread(id);
	if (!thread) throw notFound(`thread ${id}`);
	if (conn.role === "agent" || conn.role === "thread") {
		if (thread.agentId !== conn.agentId) throw forbidden(`thread ${id} belongs to another agent`);
	}
	if (agentId !== undefined && agentId !== thread.agentId)
		throw invalidParams(`thread ${id} belongs to agent ${thread.agentId}, not ${agentId}`);
	const agent = store.getAgent(thread.agentId);
	if (!agent) throw notFound(`agent ${thread.agentId}`);
	if (!thread.worktree) throw invalidParams(`thread ${id} has no branch to review (it did not run in a worktree)`);
	return { agent, thread, worktree: thread.worktree, drive: store.agentPaths(agent.id).drive };
}

// ------------------------------------------------------------------ the branch review, cached

const CACHE_MAX = 16;
const cache = new Map<string, Promise<BranchReview>>();

async function revParse(repo: string, ref: string): Promise<string> {
	return (await runGit(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
}

/**
 * The branch review at the branch's current head (git only; the diff of a head never changes,
 * so it is cached by repo, base tip and head).
 */
export async function currentReview(worktree: WorktreeInfo): Promise<BranchReview> {
	const { repo, baseBranch, branch } = worktree;
	let head: string;
	let baseTip: string;
	try {
		[head, baseTip] = await Promise.all([revParse(repo, branch), revParse(repo, baseBranch)]);
	} catch (error) {
		throw notFound(`branch ${branch} or its base ${baseBranch} in ${repo} (${(error as Error).message.trim()})`);
	}
	const key = `${repo}\0${baseTip}\0${head}`;
	let review = cache.get(key);
	if (!review) {
		review = buildBranchReview(repo, baseBranch, branch);
		cache.set(key, review);
		review.catch(() => cache.delete(key));
		while (cache.size > CACHE_MAX) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	}
	return review;
}

/** The guide served for `review`: the author's for this head, else the newest stale one, else flat. */
export function servedGuide(
	target: ReviewTarget,
	review: BranchReview,
	now: () => Date,
): { guide: ReviewGuide; stale?: ReviewStale } {
	const head = review.diff.head;
	const fresh = readGuide(target.drive, target.thread.id, head);
	if (fresh) return { guide: fresh };
	const old = latestGuide(target.drive, target.thread.id);
	if (old) return { guide: old, stale: { guideHead: old.head, head } };
	return { guide: buildFlatGuide(review.skeleton, { threadId: target.thread.id, now }) };
}

export function diffHunks(review: BranchReview): Map<string, DiffHunk> {
	const map = new Map<string, DiffHunk>();
	for (const file of review.diff.files) for (const hunk of file.hunks) map.set(hunk.id, hunk);
	return map;
}

export function hunkText(hunk: DiffHunk): ReviewHunkText {
	const text: ReviewHunkText = {
		id: hunk.id,
		path: hunk.path,
		oldStart: hunk.oldStart,
		newStart: hunk.newStart,
		lines: hunk.lines.map((l) => `${l.kind}${l.text}`),
	};
	if (hunk.header !== undefined) text.header = hunk.header;
	return text;
}

// ------------------------------------------------------------------ review comments

const QUOTE_MAX_LINES = 12;

/** The lines of `hunk` a line range points at (new side by default), with their marks. */
export function quotedLines(hunk: DiffHunk, start: number, end: number, side: "old" | "new" = "new"): string[] {
	const out: string[] = [];
	let oldNo = hunk.oldStart;
	let newNo = hunk.newStart;
	for (const line of hunk.lines) {
		const no = side === "new" ? (line.kind === "-" ? undefined : newNo) : line.kind === "+" ? undefined : oldNo;
		if (no !== undefined && no >= start && no <= end) out.push(`${line.kind}${line.text}`);
		if (line.kind !== "+") oldNo++;
		if (line.kind !== "-") newNo++;
	}
	return out;
}

function changedLines(hunk: DiffHunk, max: number): string[] {
	return hunk.lines
		.filter((l) => l.kind !== " ")
		.slice(0, max)
		.map((l) => `${l.kind}${l.text}`);
}

function commentPlace(c: ReviewComment, guide: ReviewGuide | undefined, hunks: Map<string, DiffHunk>): string[] {
	const { anchor } = c;
	const group = anchor.groupId ? guide?.groups.find((g) => g.id === anchor.groupId) : undefined;
	const groupLabel = anchor.groupId ? `group "${group?.title ?? anchor.groupId}"` : undefined;
	if (!anchor.hunkId) return [groupLabel ? `On ${groupLabel}:` : "On the whole branch:"];
	const hunk = hunks.get(anchor.hunkId);
	const path = hunk?.path ?? anchor.hunkId.replace(/#[^#]*$/, "");
	let where = path;
	if (anchor.startLine !== undefined) {
		const end = anchor.endLine ?? anchor.startLine;
		where += end === anchor.startLine ? ` line ${anchor.startLine}` : ` lines ${anchor.startLine}–${end}`;
		if (anchor.side === "old") where += " (old side)";
	}
	const extra = [`hunk \`${anchor.hunkId}\``, ...(groupLabel ? [groupLabel] : [])].join(", ");
	const head = `${where} (${extra}):`;
	if (!hunk) return [head, "   (this hunk is no longer in the branch diff)"];
	const lines =
		anchor.startLine !== undefined
			? quotedLines(hunk, anchor.startLine, anchor.endLine ?? anchor.startLine, anchor.side ?? "new")
			: changedLines(hunk, QUOTE_MAX_LINES);
	const shown = lines.slice(0, QUOTE_MAX_LINES).map((l) => `   > ${l}`);
	if (lines.length > QUOTE_MAX_LINES) shown.push(`   > … ${lines.length - QUOTE_MAX_LINES} more lines`);
	return [head, ...shown];
}

/** The message that carries the user's review comments to the thread (or, as a fallback, the agent). */
export function reviewCommentsMessage(input: {
	thread: Pick<Thread, "id" | "name">;
	branch: string;
	head: string;
	comments: readonly ReviewComment[];
	guide?: ReviewGuide;
	hunks: Map<string, DiffHunk>;
	fallback?: boolean;
}): string {
	const n = input.comments.length;
	const lines = [
		`[helm] The user left ${n} review comment${n === 1 ? "" : "s"} on the branch \`${input.branch}\` (${reviewLink(input.thread.id)}, head ${input.head.slice(0, 7)}).`,
	];
	if (input.fallback)
		lines.push(
			"",
			`The branch is thread "${input.thread.name}" (${input.thread.id}), which is archived or gone, so the comments came to you: address them yourself or hand them to a thread.`,
		);
	else
		lines.push(
			"",
			"Address them on the branch, then update the review guide if the grouping changed. Answer a question with review_reply (the comment id is in brackets).",
		);
	input.comments.forEach((c, i) => {
		const [first, ...rest] = commentPlace(c, input.guide, input.hunks);
		lines.push("", `${i + 1}. [${c.id}] ${first}`, ...rest, ...c.text.split("\n").map((l) => `   ${l}`));
	});
	return lines.join("\n");
}

export interface SendReviewCommentsResult {
	reviewSent: ReviewComment[];
	to: ArtifactCommentTarget;
	delivery: DeliveryOutcome;
	messageId: string;
}

/**
 * Send a thread's draft review comments (all, or `commentIds`) as one message from the user to
 * the thread, or to the agent's own thread when that thread is archived; mark them sent.
 */
export function sendReviewComments(
	ctx: DaemonContext,
	input: {
		agentId: string;
		threadId: string;
		commentIds?: readonly string[];
		sendAsUser: (thread: Thread, text: string, messageId: string) => Promise<DeliveryOutcome>;
	},
): Promise<SendReviewCommentsResult> {
	const target = resolveTarget(ctx.store, { role: "cli" }, input.agentId, input.threadId);
	return withReviewLock(target.thread.id, async () => {
		const review = await currentReview(target.worktree);
		const head = review.diff.head;
		const state = readState(target.drive, target.thread.id, head);
		const wanted = input.commentIds ? new Set(input.commentIds) : undefined;
		if (wanted)
			for (const id of wanted) {
				const c = state.comments.find((x) => x.id === id);
				if (!c) throw notFound(`review comment ${id}`);
				if (c.sentAt) throw invalidParams(`review comment ${id} was already sent`);
			}
		const drafts = state.comments.filter((c) => !c.sentAt && (!wanted || wanted.has(c.id)));
		if (drafts.length === 0) throw invalidParams("no draft review comments to send");
		const { thread, agent } = target;
		const live = thread.state !== "archived";
		const to: ArtifactCommentTarget = { threadId: thread.id, agentId: agent.id };
		let recipient: Thread = thread;
		if (!live) {
			const main = ctx.store.getThread(agent.threadId);
			if (!main) throw notFound(`thread ${agent.threadId}`);
			recipient = main;
			to.threadId = main.id;
			to.fallbackFrom = thread.id;
		}
		const { guide } = servedGuide(target, review, () => new Date());
		const text = reviewCommentsMessage({
			thread,
			branch: target.worktree.branch,
			head,
			comments: drafts,
			guide,
			hunks: diffHunks(review),
			fallback: !live,
		});
		const messageId = `review-comments-${thread.id}-${randomUUID()}`;
		const delivery = await input.sendAsUser(recipient, text, messageId);
		const sentAt = new Date().toISOString();
		const ids = new Set(drafts.map((c) => c.id));
		const sent: ReviewComment[] = [];
		const next: ReviewState = {
			...state,
			comments: state.comments.map((c) => {
				if (!ids.has(c.id)) return c;
				const s = { ...c, sentAt };
				sent.push(s);
				return s;
			}),
			updatedAt: sentAt,
		};
		writeState(target.drive, next);
		ctx.publish({ type: "review.changed", agentId: agent.id, threadId: thread.id, head, change: "state" });
		return { reviewSent: sent, to, delivery, messageId };
	});
}
