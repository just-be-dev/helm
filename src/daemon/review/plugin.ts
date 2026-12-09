/**
 * helmd plugin: the guided review methods (the design artifact `guided-review-design`).
 *
 * - `review.skeleton`: the branch diff, classified (no model).
 * - `review.submitGuide`: a thread's guide for its own branch, validated against the real diff
 *   and stored as `drive/reviews/<threadId>/<head>/guide.json`.
 * - `review.get`: the guide for the branch's current head (author, stale author, or flat), or
 *   for an older version (`head`), the skeleton, the user's state, the list of versions, and
 *   hunk text on request. Every author guide is a version (`revision`); old ones stay.
 * - `review.reply`: the thread answers a sent review comment (a question); stored on the comment
 *   as the next reply (`r1`, `r2`, …).
 * - `review.followUp` (registered with the artifact handlers, which deliver as the user): the user
 *   follows up on a comment; `sendReviewFollowUp` sends it and stores it as the next reply.
 * - `review.state` / `review.setState`: reviewed marks, draft comments and the verdict in
 *   `drive/reviews/<threadId>/review.json`. The verdict answers the agent's needs-you item through
 *   `needsYou.answer` ("changes_requested" first sends the drafts through `artifact.sendComments`
 *   with a review target); nothing merges here, the agent does after the answer arrives.
 */

import { invalidParams } from "../../protocol/errors.ts";
import type { DigestItem } from "../../protocol/model.ts";
import {
	REVIEW_VERSION,
	type ReviewComment,
	type ReviewGetResult,
	type ReviewGuide,
	type ReviewSetStateParams,
	type ReviewSetStateResult,
	type ReviewState,
	type ReviewSubmitGuideResult,
	type ReviewVerdictKind,
	reviewLink,
} from "../../protocol/review.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import { validateGuide } from "./guide.ts";
import {
	appendReply,
	carryMarks,
	currentReview,
	diffHunks,
	hunkText,
	type ReviewTarget,
	resolveTarget,
	reviewAt,
	servedGuide,
} from "./service.ts";
import { listGuides, readState, versionsOf, withReviewLock, writeGuide, writeState } from "./store.ts";

export interface ReviewPluginOptions {
	now?: () => Date;
}

const COMMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMMENT_MAX = 4000;
const APPROVE_OPTION = /^approve\b/i;
const CHANGES_OPTION = /\bchanges?\b/i;

/** The open needs-you item a verdict answers: named, else linked to the review, else about the thread. */
export function verdictItem(items: readonly DigestItem[], threadId: string, itemId?: string): DigestItem | undefined {
	const open = items.filter((i) => !i.answer && !i.command);
	if (itemId !== undefined) {
		const item = open.find((i) => i.id === itemId);
		if (!item) throw invalidParams(`needs-you item ${itemId} is not open`);
		return item;
	}
	const link = reviewLink(threadId);
	return (
		open.find((i) => i.link === link) ??
		open.find((i) => i.threadId === threadId && (i.options ?? []).some((o) => APPROVE_OPTION.test(o.label)))
	);
}

/** How the verdict answers `item`: one of its options when one fits, and text when allowed. */
export function verdictAnswer(
	item: DigestItem,
	kind: ReviewVerdictKind,
	note: string,
): { option?: string; text?: string } {
	const pattern = kind === "approved" ? APPROVE_OPTION : CHANGES_OPTION;
	const option = (item.options ?? []).find((o) => pattern.test(o.label))?.label;
	const textAllowed = item.allowText !== false;
	if (option) return textAllowed && note ? { option, text: note } : { option };
	if (!textAllowed)
		throw invalidParams(
			`needs-you item ${item.id} has no option for "${kind}" and takes no text; answer it on its card`,
		);
	return {
		text: kind === "approved" ? `Approved in the guided review. ${note}`.trim() : `Changes requested. ${note}`.trim(),
	};
}

function unique(list: readonly string[]): string[] {
	return [...new Set(list)];
}

export function reviewPlugin(options: ReviewPluginOptions = {}): DaemonPlugin {
	const now = options.now ?? (() => new Date());
	return (ctx: DaemonContext) => {
		const reg = ctx.handlers;
		const target = (h: HandlerContext, agentId?: string, threadId?: string): ReviewTarget =>
			resolveTarget(ctx.store, h.conn, agentId, threadId);
		const changed = (t: ReviewTarget, head: string, change: "guide" | "state"): void => {
			ctx.publish({ type: "review.changed", agentId: t.agent.id, threadId: t.thread.id, head, change });
		};

		reg.register("review.skeleton", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			const review = await currentReview(t.worktree);
			return { threadId: t.thread.id, skeleton: review.skeleton };
		});

		reg.register("review.get", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			const { review, branchHead } = await reviewAt(t.worktree, params.head);
			const guides = listGuides(t.drive, t.thread.id);
			const { guide, stale } = servedGuide(t, review, now, { branchHead, pinned: params.head !== undefined, guides });
			const { diff } = review;
			const result: ReviewGetResult = {
				agentId: t.agent.id,
				threadId: t.thread.id,
				baseRef: diff.baseRef,
				branch: diff.branch,
				base: diff.base,
				head: diff.head,
				guide,
				skeleton: review.skeleton,
				state: carryMarks(readState(t.drive, t.thread.id, diff.head, now()), guide, guides),
				versions: versionsOf(guides),
				link: reviewLink(t.thread.id),
			};
			if (stale) result.stale = stale;
			if (params.hunks) {
				const hunks = diffHunks(review);
				result.hunks = params.hunks.flatMap((id) => {
					const hunk = hunks.get(id);
					return hunk ? [hunkText(hunk)] : [];
				});
			}
			return result;
		});

		reg.register("review.submitGuide", async (params, h) => {
			const t = target(h, undefined, params.threadId);
			const review = await currentReview(t.worktree);
			const head = review.diff.head;
			const base: Omit<ReviewSubmitGuideResult, "accepted" | "errors" | "warnings"> = {
				threadId: t.thread.id,
				head,
				link: reviewLink(t.thread.id),
			};
			if (params.head !== undefined && params.head !== head)
				return {
					...base,
					accepted: false,
					errors: [
						`the branch moved: the guide was written for ${params.head.slice(0, 7)}, the branch is now at ${head.slice(0, 7)}; get the skeleton again and resubmit`,
					],
					warnings: [],
				};
			const v = validateGuide(review.skeleton, params.guide, { threadId: t.thread.id, now });
			if (!v.ok) return { ...base, accepted: false, errors: v.errors, warnings: v.warnings };
			const stored = await withReviewLock(t.thread.id, () => writeGuide(t.drive, v.guide));
			changed(t, head, "guide");
			return { ...base, accepted: true, guide: stored, errors: [], warnings: v.warnings };
		});

		reg.register("review.state", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			// The head only seeds an empty state; avoid git when a state exists.
			let state = readState(t.drive, t.thread.id, "", now());
			if (state.head === "") state.head = (await currentReview(t.worktree)).diff.head;
			if (params.head !== undefined) {
				const guides = listGuides(t.drive, t.thread.id);
				const to = guides.find((g) => g.head === params.head);
				if (to) state = carryMarks(state, to, guides);
			}
			return { state };
		});

		reg.register("review.setState", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			const { review, branchHead } = await reviewAt(t.worktree, params.head);
			const head = review.diff.head;
			const guides = listGuides(t.drive, t.thread.id);
			const { guide } = servedGuide(t, review, now, { branchHead, pinned: params.head !== undefined, guides });
			let item: DigestItem | undefined;
			if (params.verdict) item = verdictItem(ctx.store.getDigest(t.agent.id).needsYou, t.thread.id, params.itemId);

			const applied = await withReviewLock(t.thread.id, () => {
				const state = carryMarks(readState(t.drive, t.thread.id, head, now()), guide, guides);
				const next = applyChanges(state, params, guide, new Set(diffHunks(review).keys()), now());
				next.head = head;
				let gate: string[] = [];
				if (params.verdict === "approved") {
					gate = guide.groups.filter((g) => g.risk === "high" && !next.reviewedGroups.includes(g.id)).map((g) => g.id);
					if (gate.length > 0 && params.override !== true) {
						writeState(t.drive, next);
						return { state: next, gate };
					}
				}
				if (params.verdict) {
					next.verdict = { kind: params.verdict, at: next.updatedAt, guideHead: guide.head };
					if (params.verdict === "approved" && gate.length > 0) next.verdict.overrode = true;
				}
				writeState(t.drive, next);
				return { state: next, gate: [] as string[] };
			});
			changed(t, head, "state");
			const result: ReviewSetStateResult = { state: applied.state };
			if (applied.gate.length > 0) {
				result.gate = { unreviewedHighRisk: applied.gate };
				return result;
			}
			if (!params.verdict) return result;

			let note = "";
			if (params.verdict === "changes_requested") {
				const drafts = applied.state.comments.filter((c) => !c.sentAt).length;
				if (drafts > 0) {
					const sent = await reg.dispatch(
						"artifact.sendComments",
						{ agentId: t.agent.id, id: t.thread.id, review: true },
						h,
					);
					const { messageId, reviewSent } = sent as { messageId: string; reviewSent?: ReviewComment[] };
					result.sent = { count: reviewSent?.length ?? drafts, messageId };
					note = `${result.sent.count} review comment${result.sent.count === 1 ? "" : "s"} sent to thread ${t.thread.id}.`;
					result.state = carryMarks(readState(t.drive, t.thread.id, head, now()), guide, guides);
				}
			} else if (applied.state.verdict?.overrode) {
				const n = guide.groups.filter((g) => g.risk === "high" && !applied.state.reviewedGroups.includes(g.id)).length;
				note = `Approved anyway with ${n} high-risk group${n === 1 ? "" : "s"} unreviewed.`;
			}
			if (item) {
				const answer = verdictAnswer(item, params.verdict, note);
				const answered = (await reg.dispatch(
					"needsYou.answer",
					{ agentId: t.agent.id, itemId: item.id, ...answer },
					h,
				)) as { send: { messageId: string } };
				result.answered = { agentId: t.agent.id, itemId: item.id, messageId: answered.send.messageId };
			}
			return result;
		});

		reg.register("review.reply", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			const text = params.text.trim();
			if (!text) throw invalidParams("reply text is empty");
			if (text.length > COMMENT_MAX) throw invalidParams(`reply is longer than ${COMMENT_MAX} characters`);
			const result = await withReviewLock(t.thread.id, () => {
				const state = readState(t.drive, t.thread.id, "", now());
				const comment = state.comments.find((c) => c.id === params.commentId);
				if (!comment) throw invalidParams(`no review comment ${params.commentId} on thread ${t.thread.id}`);
				if (!comment.sentAt) throw invalidParams(`review comment ${params.commentId} has not been sent to the thread`);
				const at = now().toISOString();
				const author = h.conn.role === "thread" ? (h.conn.threadId ?? t.thread.id) : t.thread.id;
				appendReply(comment, t.thread.id, {
					author,
					text,
					createdAt: at,
					...(state.guideHead !== undefined ? { guideHead: state.guideHead } : {}),
				});
				state.updatedAt = at;
				writeState(t.drive, state);
				return { comment, head: state.head };
			});
			changed(t, result.head, "state");
			return { threadId: t.thread.id, comment: result.comment, link: reviewLink(t.thread.id) };
		});

		return undefined;
	};
}

/** Apply marks and comment edits to a copy of `state` (the verdict is the caller's). */
export function applyChanges(
	state: ReviewState,
	params: Pick<ReviewSetStateParams, "reviewed" | "unreviewed" | "comment" | "deleteComment">,
	guide: ReviewGuide,
	hunkIds: ReadonlySet<string>,
	at: Date,
): ReviewState {
	const groupIds = new Set([...guide.groups.map((g) => g.id), ...guide.mechanical.map((m) => m.id)]);
	const checkGroups = (ids: readonly string[] | undefined): string[] => {
		for (const id of ids ?? []) if (!groupIds.has(id)) throw invalidParams(`unknown review group ${id}`);
		return [...(ids ?? [])];
	};
	const checkHunks = (ids: readonly string[] | undefined): string[] => {
		for (const id of ids ?? []) if (!hunkIds.has(id)) throw invalidParams(`hunk ${id} is not in the branch diff`);
		return [...(ids ?? [])];
	};
	const next: ReviewState = {
		...state,
		version: REVIEW_VERSION,
		reviewedGroups: [...state.reviewedGroups],
		reviewedHunks: [...state.reviewedHunks],
		comments: [...state.comments],
		updatedAt: at.toISOString(),
	};
	const addG = checkGroups(params.reviewed?.groups);
	const addH = checkHunks(params.reviewed?.hunks);
	const remG = new Set(params.unreviewed?.groups ?? []);
	const remH = new Set(params.unreviewed?.hunks ?? []);
	next.reviewedGroups = unique([...next.reviewedGroups, ...addG]).filter((id) => !remG.has(id));
	next.reviewedHunks = unique([...next.reviewedHunks, ...addH]).filter((id) => !remH.has(id));

	if (params.comment) {
		const c = params.comment;
		if (!COMMENT_ID.test(c.id)) throw invalidParams("comment id must be 1-64 of [A-Za-z0-9_-]");
		const text = c.text.trim();
		if (!text) throw invalidParams("comment text is empty");
		if (text.length > COMMENT_MAX) throw invalidParams(`comment text is longer than ${COMMENT_MAX} characters`);
		if (c.anchor.hunkId !== undefined) checkHunks([c.anchor.hunkId]);
		if (c.anchor.groupId !== undefined) checkGroups([c.anchor.groupId]);
		const { startLine, endLine } = c.anchor;
		if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 0))
			throw invalidParams("startLine must be a line number");
		if (endLine !== undefined && (startLine === undefined || !Number.isInteger(endLine) || endLine < startLine))
			throw invalidParams("endLine needs a startLine at or before it");
		if ((startLine !== undefined || endLine !== undefined) && c.anchor.hunkId === undefined)
			throw invalidParams("a line comment needs a hunkId");
		const i = next.comments.findIndex((x) => x.id === c.id);
		const existing = next.comments[i];
		if (existing?.sentAt) throw invalidParams(`review comment ${c.id} was sent and can no longer change`);
		const comment: ReviewComment = {
			id: c.id,
			anchor: { ...c.anchor },
			text,
			createdAt: existing?.createdAt ?? next.updatedAt,
			guideHead: existing?.guideHead ?? guide.head,
		};
		if (i >= 0) next.comments[i] = comment;
		else next.comments.push(comment);
	}
	if (params.deleteComment !== undefined) {
		const i = next.comments.findIndex((x) => x.id === params.deleteComment);
		if (i < 0) throw invalidParams(`no review comment ${params.deleteComment}`);
		if (next.comments[i]?.sentAt) throw invalidParams(`review comment ${params.deleteComment} was sent`);
		next.comments.splice(i, 1);
	}
	return next;
}

/** The plugin helmd loads by default. */
export const defaultReviewPlugin: DaemonPlugin = reviewPlugin();
