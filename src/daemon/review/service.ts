/**
 * Guided review in helmd: resolving whose review a caller may touch, the current branch review
 * (cached per head), the guide served for it (author, stale author, or flat), the user's state,
 * and sending review comments to the thread. The plugin (`plugin.ts`) wires these to the
 * `review.*` methods; `artifact.sendComments` with `review: true` calls `sendReviewComments`.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactCommentTarget } from "../../protocol/artifacts.ts";
import type { ImageRef } from "../../protocol/attachments.ts";
import { forbidden, invalidParams, notFound } from "../../protocol/errors.ts";
import type { Agent, DeliveryOutcome, Thread, WorktreeInfo } from "../../protocol/model.ts";
import {
	REVIEW_REPLY_USER,
	type ReviewAskResult,
	type ReviewComment,
	type ReviewCommentDraft,
	type ReviewCommentReply,
	type ReviewFollowUpResult,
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
import { imagePlace } from "../supervisor/messages.ts";
import { assetsDir, listGuides, readState, withReviewLock, writeState } from "./store.ts";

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
 * The branch review at the branch's current head (git only; the diff of a head against a base
 * never changes, so it is cached by repo, base and head). `guides` pin the base (see `reviewBase`).
 */
export async function currentReview(
	worktree: WorktreeInfo,
	guides: readonly ReviewGuide[] = [],
): Promise<BranchReview> {
	return (await reviewAt(worktree, undefined, guides)).review;
}

const SHA = /^[0-9a-f]{7,64}$/;

async function isAncestor(repo: string, ancestor: string, of: string): Promise<boolean> {
	try {
		await runGit(repo, ["merge-base", "--is-ancestor", ancestor, of]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Where a branch whose `head` is already in `baseTip` forked off it: the first parent of the
 * merge commit that brought it in (the oldest commit on the base's first-parent line that
 * contains `head`), else git's `--fork-point` (from the base's reflog), else the base the newest
 * guide was written against. Undefined when none is a proper ancestor of `head` (say, a branch
 * with no commits of its own).
 */
async function forkPoint(
	repo: string,
	baseRef: string,
	baseTip: string,
	head: string,
	guides: readonly ReviewGuide[],
): Promise<string | undefined> {
	const ok = async (base: string | undefined): Promise<string | undefined> =>
		base && base !== head && (await isAncestor(repo, base, head)) ? base : undefined;
	const tryGit = async (args: string[]): Promise<string | undefined> => {
		try {
			return (await runGit(repo, args)).trim().split("\n")[0] || undefined;
		} catch {
			return undefined;
		}
	};
	const merge = await tryGit(["rev-list", "--first-parent", "--ancestry-path", "--reverse", `${head}..${baseTip}`]);
	if (merge) {
		const parent = await tryGit(["rev-parse", "--verify", "--end-of-options", `${merge}^1^{commit}`]);
		const base = parent && (await tryGit(["merge-base", parent, head]));
		const found = await ok(base);
		if (found) return found;
	}
	const fork = await ok(await tryGit(["merge-base", "--fork-point", baseRef, head]));
	if (fork) return fork;
	for (const g of [...guides].reverse()) {
		const found = await ok(g.base);
		if (found) return found;
	}
	return undefined;
}

/**
 * The base the review of `head` diffs against, and whether the branch is already merged into
 * its base. A guide written for `head` pins the base it was computed against, so the diff stays
 * what was reviewed after the branch is merged or the base moves on. Without one, the
 * merge-base; for a branch already in its base (the merge-base is `head`, an empty diff), the
 * fork point.
 */
export async function reviewBase(
	repo: string,
	baseRef: string,
	baseTip: string,
	head: string,
	guides: readonly ReviewGuide[] = [],
): Promise<{ base: string; merged: boolean }> {
	const mergeBase = (await runGit(repo, ["merge-base", baseTip, head])).trim();
	const inBase = mergeBase === head;
	const pinned = guides.find((g) => g.head === head)?.base;
	if (pinned && (pinned === mergeBase || (await isAncestor(repo, pinned, head))))
		return { base: pinned, merged: inBase && pinned !== head };
	if (!inBase) return { base: mergeBase, merged: false };
	const fork = await forkPoint(repo, baseRef, baseTip, head, guides);
	return fork ? { base: fork, merged: true } : { base: mergeBase, merged: false };
}

/**
 * The branch review at `at` (a commit of the branch, for an older version of the review), or at
 * the branch's current head; with the branch's current head either way, and whether the branch
 * is already merged into its base. A deleted branch is served at its newest guide's head.
 */
export async function reviewAt(
	worktree: WorktreeInfo,
	at?: string,
	guides: readonly ReviewGuide[] = [],
): Promise<{ review: BranchReview; branchHead: string; merged: boolean }> {
	const { repo, baseBranch, branch } = worktree;
	if (at !== undefined && !SHA.test(at)) throw invalidParams(`head must be a commit sha, not ${JSON.stringify(at)}`);
	let branchHead: string;
	let baseTip: string;
	try {
		baseTip = await revParse(repo, baseBranch);
		const newest = guides.at(-1)?.head;
		branchHead = await revParse(repo, branch).catch((error: unknown) => {
			if (newest === undefined) throw error;
			return revParse(repo, newest).catch(() => Promise.reject(error));
		});
	} catch (error) {
		throw notFound(`branch ${branch} or its base ${baseBranch} in ${repo} (${(error as Error).message.trim()})`);
	}
	let head = branchHead;
	if (at !== undefined && !branchHead.startsWith(at)) {
		try {
			head = await revParse(repo, at);
		} catch {
			throw notFound(`commit ${at} of branch ${branch} (gone after a rebase?)`);
		}
	}
	const { base, merged } = await reviewBase(repo, baseBranch, baseTip, head, guides);
	const key = `${repo}\0${base}\0${head}`;
	let review = cache.get(key);
	if (!review) {
		review = buildBranchReview(repo, baseBranch, head, base).then((r) => ({
			...r,
			diff: { ...r.diff, branch },
			skeleton: { ...r.skeleton, branch },
		}));
		cache.set(key, review);
		review.catch(() => cache.delete(key));
		while (cache.size > CACHE_MAX) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	}
	return { review: await review, branchHead, merged };
}

/**
 * The guide served for `review`: the author's for its head, else (the branch now, `pinned`
 * false) the newest stale one, else flat. A pinned older version is stale against `branchHead`.
 */
export function servedGuide(
	target: ReviewTarget,
	review: BranchReview,
	now: () => Date,
	options: { branchHead?: string; pinned?: boolean; guides?: readonly ReviewGuide[] } = {},
): { guide: ReviewGuide; stale?: ReviewStale } {
	const head = review.diff.head;
	const branchHead = options.branchHead ?? head;
	const guides = options.guides ?? listGuides(target.drive, target.thread.id);
	const fresh = guides.find((g) => g.head === head);
	const moved = branchHead !== head ? { stale: { guideHead: head, head: branchHead } } : {};
	if (fresh) return { guide: fresh, ...moved };
	const old = guides.at(-1);
	if (old && !options.pinned) return { guide: old, stale: { guideHead: old.head, head } };
	return { guide: buildFlatGuide(review.skeleton, { threadId: target.thread.id, now }), ...moved };
}

/** A group's (or mechanical section's) hunks, as a comparable key. */
function hunkKey(ids: readonly string[]): string {
	return [...ids].sort().join("\n");
}

function sections(guide: ReviewGuide): { id: string; key: string }[] {
	return [
		...guide.groups.map((g) => ({ id: g.id, key: hunkKey(g.hunks.map((h) => h.id)) })),
		...guide.mechanical.map((m) => ({ id: m.id, key: hunkKey(m.hunks) })),
	];
}

/**
 * The state with its group marks carried to `to` (a version's guide): a section of `to` is
 * reviewed when a reviewed section of the guide the marks were made on had exactly its hunks.
 * Hunk marks and comments are content-addressed and stay. A state without `guideHead` (written
 * before versioning), or whose guide is not stored (helmd's flat one), keeps its ids as they are.
 */
export function carryMarks(state: ReviewState, to: ReviewGuide, guides: readonly ReviewGuide[]): ReviewState {
	const from = state.guideHead === undefined ? undefined : guides.find((g) => g.head === state.guideHead);
	const next: ReviewState = { ...state, guideHead: to.head };
	if (!from || from.head === to.head) return next;
	const marked = new Set(state.reviewedGroups);
	const done = new Set(
		sections(from)
			.filter((x) => marked.has(x.id))
			.map((x) => x.key),
	);
	next.reviewedGroups = sections(to)
		.filter((x) => done.has(x.key))
		.map((x) => x.id);
	return next;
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

/** Where a commented picture's file is, and, when the newest guide has not got that picture, the version it is on. */
export interface PicturePlace {
	file?: string;
	changed?: string;
}

/** The pictures the comments point at, by comment id. */
function picturesOf(
	t: ReviewTarget,
	comments: readonly ReviewComment[],
	guide: ReviewGuide,
	guides: readonly ReviewGuide[],
): Map<string, PicturePlace> {
	const out = new Map<string, PicturePlace>();
	for (const c of comments) {
		const image = c.anchor.image;
		if (!image) continue;
		const place: PicturePlace = {};
		const file = join(assetsDir(t.drive, t.thread.id, c.guideHead ?? guide.head), image.asset);
		if (existsSync(file)) place.file = file;
		if (guide.assets?.[image.src] !== image.asset) {
			const revision = guides.find((g) => g.head === c.guideHead)?.revision;
			place.changed = c.guideHead === guide.head || revision === undefined ? "an earlier guide" : `v${revision}`;
		}
		out.set(c.id, place);
	}
	return out;
}

function commentPlace(
	c: ReviewComment,
	guide: ReviewGuide | undefined,
	hunks: Map<string, DiffHunk>,
	changedSince?: ReadonlyMap<string, string>,
	picture?: PicturePlace,
): string[] {
	const { anchor } = c;
	const group = anchor.groupId ? guide?.groups.find((g) => g.id === anchor.groupId) : undefined;
	const groupLabel = anchor.groupId ? `group "${group?.title ?? anchor.groupId}"` : undefined;
	if (anchor.image) {
		const { caption, src } = anchor.image;
		const crop = c.crop ? " (crop attached)" : "";
		const lines = [
			`On the picture "${caption ?? src}" (\`${src}\`, ${groupLabel ?? "overview"}), ${imagePlace(anchor.image)}${crop}:`,
		];
		if (picture?.changed)
			lines.push(`   (written on ${picture.changed}; the review now shows another picture or none there)`);
		if (picture?.file) lines.push(`   The picture: ${picture.file}`);
		return lines;
	}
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
	const then = changedSince?.get(anchor.hunkId);
	const note = then ? [`   (written on ${then}; this code changed since, quoted as it was then)`] : [];
	const lines =
		anchor.startLine !== undefined
			? quotedLines(hunk, anchor.startLine, anchor.endLine ?? anchor.startLine, anchor.side ?? "new")
			: changedLines(hunk, QUOTE_MAX_LINES);
	const shown = lines.slice(0, QUOTE_MAX_LINES).map((l) => `   > ${l}`);
	if (lines.length > QUOTE_MAX_LINES) shown.push(`   > … ${lines.length - QUOTE_MAX_LINES} more lines`);
	return [head, ...note, ...shown];
}

/** The message that carries the user's review comments to the thread (or, as a fallback, the agent). */
export function reviewCommentsMessage(input: {
	thread: Pick<Thread, "id" | "name">;
	branch: string;
	head: string;
	comments: readonly ReviewComment[];
	guide?: ReviewGuide;
	/** The review's versions: a comment's group is looked up in the guide it was written on. */
	guides?: readonly ReviewGuide[];
	hunks: Map<string, DiffHunk>;
	/** Hunks gone from the branch diff, taken from the version a comment was written on: id → "v1". */
	changedSince?: ReadonlyMap<string, string>;
	fallback?: boolean;
	/** The user's general comment on the whole review, shown above the line comments. */
	summary?: string;
	/** How many images go with that general comment. */
	images?: number;
	/** The pictures the comments point at, by comment id. */
	pictures?: ReadonlyMap<string, PicturePlace>;
}): string {
	const n = input.comments.length;
	const summary = input.summary?.trim() ?? "";
	const images = input.images ?? 0;
	const general = summary !== "" || images > 0;
	const crops = input.comments.filter((c) => c.crop).length;
	const what =
		n === 0
			? "a comment on the review of"
			: `${n} review comment${n === 1 ? "" : "s"}${general ? " and a general comment" : ""} on`;
	const lines = [
		`[helm] The user left ${what} the branch \`${input.branch}\` (${reviewLink(input.thread.id)}, head ${input.head.slice(0, 7)}).`,
	];
	if (input.fallback)
		lines.push(
			"",
			`The branch is thread "${input.thread.name}" (${input.thread.id}), which is archived or gone, so the comments came to you: address them yourself or hand them to a thread.`,
		);
	else
		lines.push(
			"",
			"Address them on the branch, then call review_skeleton and review_guide again: the user gets that as the next version of the review. Answer a question with review_reply (the comment id is in brackets).",
		);
	if (summary)
		lines.push("", "The user's comment on the whole review:", "", ...summary.split("\n").map((l) => `   ${l}`));
	if (images > 0)
		lines.push(
			"",
			`${images === 1 ? "An image is" : `${images} images are`} attached to ${summary ? "it" : "the user's comment on the whole review, which has no words"}${crops > 0 ? ", before the crops" : ""}.`,
		);
	if (crops > 0)
		lines.push(
			"",
			"Coordinates on a picture are its own pixels, from its top-left corner. The attached crops are the places the comments point at, in order (a point is ringed on its crop).",
		);
	input.comments.forEach((c, i) => {
		const [first, ...rest] = commentPlace(
			c,
			input.guides?.find((g) => g.head === c.guideHead) ?? input.guide,
			input.hunks,
			input.changedSince,
			input.pictures?.get(c.id),
		);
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
		sendAsUser: (thread: Thread, text: string, messageId: string, images?: ImageRef[]) => Promise<DeliveryOutcome>;
	},
): Promise<SendReviewCommentsResult> {
	const target = resolveTarget(ctx.store, { role: "cli" }, input.agentId, input.threadId);
	return withReviewLock(target.thread.id, async () => {
		const review = await currentReview(target.worktree, listGuides(target.drive, target.thread.id));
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
		// The general comment goes with a "Send all" only.
		const summary = wanted ? "" : (state.summary?.trim() ?? "");
		const images = wanted ? [] : (state.summaryImages ?? []);
		if (drafts.length === 0 && !summary && images.length === 0) throw invalidParams("no draft review comments to send");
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
		const guides = listGuides(target.drive, target.thread.id);
		const { guide } = servedGuide(target, review, () => new Date(), { guides });
		const { hunks, changedSince } = await hunksFor(target.worktree, review, drafts, guides);
		const text = reviewCommentsMessage({
			thread,
			branch: target.worktree.branch,
			head,
			comments: drafts,
			guide,
			guides,
			hunks,
			changedSince,
			fallback: !live,
			summary,
			images: images.length,
			pictures: picturesOf(target, drafts, guide, guides),
		});
		const messageId = `review-comments-${thread.id}-${randomUUID()}`;
		const attached = [...images, ...drafts.flatMap((c) => (c.crop ? [c.crop] : []))];
		const delivery = await input.sendAsUser(recipient, text, messageId, attached);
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
		if (summary) delete next.summary;
		if (images.length > 0) delete next.summaryImages;
		writeState(target.drive, next);
		ctx.publish({ type: "review.changed", agentId: agent.id, threadId: thread.id, head, change: "state" });
		return { reviewSent: sent, to, delivery, messageId };
	});
}

/**
 * The hunks the comments point at: the branch's, plus, for a comment written on an older version
 * whose hunk changed since, that hunk as the version had it (so it is quoted, not lost).
 */
async function hunksFor(
	worktree: WorktreeInfo,
	review: BranchReview,
	comments: readonly ReviewComment[],
	guides: readonly ReviewGuide[],
): Promise<{ hunks: Map<string, DiffHunk>; changedSince: Map<string, string> }> {
	const hunks = diffHunks(review);
	const changedSince = new Map<string, string>();
	for (const c of comments) {
		const id = c.anchor.hunkId;
		if (id === undefined || hunks.has(id) || c.guideHead === undefined || c.guideHead === review.diff.head) continue;
		try {
			const old = diffHunks((await reviewAt(worktree, c.guideHead, guides)).review).get(id);
			if (!old) continue;
			hunks.set(id, old);
			const g = guides.find((x) => x.head === c.guideHead);
			changedSince.set(id, g?.revision !== undefined ? `v${g.revision}` : c.guideHead.slice(0, 7));
		} catch {
			// The commit is gone (a rebase): the message says the hunk is no longer in the diff.
		}
	}
	return { hunks, changedSince };
}

/** A follow-up quotes the exchange so far: at most this many earlier replies, each cut to this length. */
const FOLLOW_UP_HISTORY = 12;
const FOLLOW_UP_ENTRY_CHARS = 2000;
const REVIEW_REPLY_MAX = 4000;

/** The comment's replies with their stable ids (`r<n>`) and authors filled in (older files have neither). */
export function withReplyIds(
	replies: readonly ReviewCommentReply[] | undefined,
	threadId: string,
): ReviewCommentReply[] {
	return (replies ?? []).map((r, i) => ({ ...r, id: r.id ?? `r${i + 1}`, author: r.author ?? threadId }));
}

/** Append a reply to `comment` (in place) with the next id, unfolding it; returns it. */
export function appendReply(
	comment: ReviewComment,
	threadId: string,
	reply: { author: string; text: string; createdAt: string; guideHead?: string },
): ReviewCommentReply {
	const replies = withReplyIds(comment.replies, threadId);
	const added: ReviewCommentReply = { id: `r${replies.length + 1}`, ...reply };
	comment.replies = [...replies, added];
	// A new turn unfolds a collapsed conversation, so the answer is not missed.
	delete comment.collapsed;
	return added;
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)} …` : text);

/**
 * The message that carries the user's follow-up on a review comment to the thread: the place
 * (file, lines, quoted code), the comment, the exchange so far, and the follow-up.
 */
export function reviewFollowUpMessage(input: {
	thread: Pick<Thread, "id" | "name">;
	branch: string;
	head: string;
	/** The comment, with the follow-up already last in its replies. */
	comment: ReviewComment;
	guide?: ReviewGuide;
	guides?: readonly ReviewGuide[];
	hunks: Map<string, DiffHunk>;
	picture?: PicturePlace;
}): string {
	const c = input.comment;
	const ofComment = input.guides?.find((g) => g.head === c.guideHead);
	const replies = c.replies ?? [];
	const latest = replies[replies.length - 1];
	const earlier = replies.slice(0, -1);
	const shown = earlier.slice(-FOLLOW_UP_HISTORY);
	const lines = [
		`[helm] The user followed up on their review comment [${c.id}] on the branch \`${input.branch}\` (${reviewLink(input.thread.id)}, head ${input.head.slice(0, 7)}).`,
		"",
		...commentPlace({ ...c, crop: undefined }, ofComment ?? input.guide, input.hunks, undefined, input.picture),
		...(ofComment?.revision !== undefined && c.guideHead !== input.guide?.head
			? ["", `(The comment was made on version ${ofComment.revision} of the review.)`]
			: []),
		"",
		"The comment:",
		"",
		...c.text.split("\n").map((l) => `   ${l}`),
		"",
		"The exchange so far:",
	];
	if (shown.length < earlier.length) lines.push("", `   (${earlier.length - shown.length} earlier messages left out)`);
	for (const r of shown) {
		const who = r.author === REVIEW_REPLY_USER ? "The user" : "You";
		lines.push(
			"",
			`${who}:`,
			"",
			...cut(r.text, FOLLOW_UP_ENTRY_CHARS)
				.split("\n")
				.map((l) => `   ${l}`),
		);
	}
	lines.push("", "The follow-up:", "", ...(latest?.text ?? "").split("\n").map((l) => `   ${l}`));
	lines.push(
		"",
		`Answer it with review_reply (comment id \`${c.id}\`); the answer shows under the comment in the review. If it asks for a change, make it on the branch and say so in the reply.`,
	);
	return lines.join("\n");
}

/**
 * The user's follow-up on a sent review comment: sent to the thread with the exchange so far,
 * then stored last in the comment's replies. Refused when the thread is archived or gone.
 */
export function sendReviewFollowUp(
	ctx: DaemonContext,
	input: {
		agentId?: string;
		threadId: string;
		commentId: string;
		text: string;
		guideHead?: string;
		conn: ConnectionInfo;
		sendAsUser: (thread: Thread, text: string, messageId: string, images?: ImageRef[]) => Promise<DeliveryOutcome>;
	},
): Promise<ReviewFollowUpResult> {
	const text = input.text.trim();
	if (!text) throw invalidParams("follow-up text is empty");
	if (text.length > REVIEW_REPLY_MAX) throw invalidParams(`follow-up is longer than ${REVIEW_REPLY_MAX} characters`);
	const target = resolveTarget(ctx.store, input.conn, input.agentId, input.threadId);
	const { thread, agent } = target;
	const live = ctx.store.getThread(thread.id);
	if (!live || live.state === "archived")
		throw invalidParams(`thread ${thread.id} is archived, so nobody would answer; the follow-up was not sent`);
	return withReviewLock(thread.id, async () => {
		const review = await currentReview(target.worktree, listGuides(target.drive, thread.id));
		const head = review.diff.head;
		const state = readState(target.drive, thread.id, head);
		const comment = state.comments.find((c) => c.id === input.commentId);
		if (!comment) throw notFound(`review comment ${input.commentId}`);
		if (!comment.sentAt) throw invalidParams(`review comment ${input.commentId} has not been sent to the thread`);
		const at = new Date().toISOString();
		const draft = { ...comment };
		const guideHead = input.guideHead ?? state.guideHead;
		const reply = appendReply(draft, thread.id, {
			author: REVIEW_REPLY_USER,
			text,
			createdAt: at,
			...(guideHead !== undefined ? { guideHead } : {}),
		});
		const guides = listGuides(target.drive, thread.id);
		const { guide } = servedGuide(target, review, () => new Date(), { guides });
		const picture = picturesOf(target, [draft], guide, guides).get(draft.id);
		const message = reviewFollowUpMessage({
			guides,
			thread,
			branch: target.worktree.branch,
			head,
			comment: draft,
			guide,
			hunks: diffHunks(review),
			...(picture ? { picture } : {}),
		});
		const messageId = `review-follow-up-${thread.id}-${randomUUID()}`;
		const delivery = await input.sendAsUser(live, message, messageId);
		const next: ReviewState = {
			...state,
			comments: state.comments.map((c) => (c.id === draft.id ? draft : c)),
			updatedAt: at,
		};
		writeState(target.drive, next);
		ctx.publish({ type: "review.changed", agentId: agent.id, threadId: thread.id, head, change: "state" });
		return { threadId: thread.id, comment: draft, reply, delivery, messageId, link: reviewLink(thread.id) };
	});
}

/**
 * The message that carries the user's question on the review to the thread: the place (file,
 * lines, quoted code) and the question, to answer with `review_reply` without touching the code.
 */
export function reviewAskMessage(input: {
	thread: Pick<Thread, "id" | "name">;
	branch: string;
	head: string;
	comment: ReviewComment;
	guide?: ReviewGuide;
	hunks: Map<string, DiffHunk>;
	picture?: PicturePlace;
}): string {
	const c = input.comment;
	return [
		`[helm] The user asked a question on the review of the branch \`${input.branch}\` (${reviewLink(input.thread.id)}, head ${input.head.slice(0, 7)}).`,
		"",
		...commentPlace(c, input.guide, input.hunks, undefined, input.picture),
		"",
		"The question:",
		"",
		...c.text.split("\n").map((l) => `   ${l}`),
		"",
		`Answer it with review_reply (comment id \`${c.id}\`); the answer shows under the question in the review. It is a question, not a change request: do not change the code unless it asks you to (then say so in the reply).`,
	].join("\n");
}

/**
 * The user's question on the review, sent now without a verdict: the comment (new, or the draft
 * with its id) is stored as sent and `asked`, then delivered to the thread. `apply` checks and
 * applies the comment like `review.setState` does. Refused when the thread is archived or gone,
 * and on an older version of the review.
 */
export function sendReviewQuestion(
	ctx: DaemonContext,
	input: {
		agentId?: string;
		threadId: string;
		comment: ReviewCommentDraft;
		head?: string;
		conn: ConnectionInfo;
		apply: (state: ReviewState, guide: ReviewGuide, hunkIds: ReadonlySet<string>, at: Date) => ReviewState;
		sendAsUser: (thread: Thread, text: string, messageId: string, images?: ImageRef[]) => Promise<DeliveryOutcome>;
	},
): Promise<ReviewAskResult> {
	const target = resolveTarget(ctx.store, input.conn, input.agentId, input.threadId);
	const { thread, agent } = target;
	const live = ctx.store.getThread(thread.id);
	if (!live || live.state === "archived")
		throw invalidParams(`thread ${thread.id} is archived, so nobody would answer; the question was not sent`);
	return withReviewLock(thread.id, async () => {
		const guides = listGuides(target.drive, thread.id);
		const at =
			input.head === undefined
				? -1
				: guides.findIndex((g) => g.head === input.head || g.head.startsWith(input.head ?? ""));
		if (at >= 0 && at < guides.length - 1)
			throw invalidParams("this is an older version of the review; ask on the latest version");
		const review = await currentReview(target.worktree, guides);
		const head = review.diff.head;
		const { guide } = servedGuide(target, review, () => new Date(), { guides });
		const hunks = diffHunks(review);
		const now = new Date();
		const state = carryMarks(readState(target.drive, thread.id, head, now), guide, guides);
		const applied = input.apply(state, guide, new Set(hunks.keys()), now);
		applied.head = head;
		const draft = applied.comments.find((c) => c.id === input.comment.id);
		if (!draft) throw invalidParams(`review comment ${input.comment.id} was not stored`);
		const sentAt = now.toISOString();
		const comment: ReviewComment = { ...draft, sentAt, asked: true };
		const picture = picturesOf(target, [comment], guide, guides).get(comment.id);
		const message = reviewAskMessage({
			thread,
			branch: target.worktree.branch,
			head,
			comment,
			guide,
			hunks,
			...(picture ? { picture } : {}),
		});
		const messageId = `review-ask-${thread.id}-${randomUUID()}`;
		const delivery = await input.sendAsUser(live, message, messageId, comment.crop ? [comment.crop] : []);
		const next: ReviewState = {
			...applied,
			comments: applied.comments.map((c) => (c.id === comment.id ? comment : c)),
			updatedAt: sentAt,
		};
		writeState(target.drive, next);
		ctx.publish({ type: "review.changed", agentId: agent.id, threadId: thread.id, head, change: "state" });
		return { threadId: thread.id, comment, delivery, messageId, link: reviewLink(thread.id) };
	});
}
