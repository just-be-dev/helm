/**
 * helmd plugin: the guided review methods (the design artifact `guided-review-design`).
 *
 * - `review.skeleton`: the branch diff, classified (no model).
 * - `review.submitGuide`: a thread's guide for its own branch (inline, or a JSON or Markdown file
 *   by `path`), validated against the real diff and stored as
 *   `drive/reviews/<threadId>/<head>/guide.json`.
 * - `review.get`: the guide for the branch's current head (author, stale author, or flat), or
 *   for an older version (`head`), the skeleton, the user's state, the list of versions, and
 *   hunk text on request. Every author guide is a version (`revision`); old ones stay.
 * - `review.reply`: the thread answers a sent review comment (a question); stored on the comment
 *   as the next reply (`r1`, `r2`, …).
 * - `review.followUp` (registered with the artifact handlers, which deliver as the user): the user
 *   follows up on a comment; `sendReviewFollowUp` sends it and stores it as the next reply.
 * - `review.ask` (registered there too): the user asks a question now, without a verdict;
 *   `sendReviewQuestion` stores the comment as sent and `asked` (checked by `applyChanges`).
 * - `review.state` / `review.setState`: reviewed marks, draft comments and the verdict in
 *   `drive/reviews/<threadId>/review.json`. The verdict answers the agent's needs-you item through
 *   `needsYou.answer` ("changes_requested" first sends the drafts through `artifact.sendComments`
 *   with a review target); nothing merges here: the answer starts the item's merge when it offers
 *   one of the commit on screen (src/daemon/merge), else the agent merges after it arrives. With no
 *   open item (a named one that is closed falls through to the lookup), the verdict goes to the
 *   author thread instead. Comments and verdicts act on the latest version: a comment pinned to an
 *   older one is refused, a verdict pinned to one applies to the branch now.
 */

import { isAbsolute, join, resolve } from "node:path";
import { invalidParams } from "../../protocol/errors.ts";
import type { ImageAttachment, ImageRef } from "../../protocol/attachments.ts";
import type { DigestItem } from "../../protocol/model.ts";
import {
	REVIEW_FILE_LIMITS,
	REVIEW_VERSION,
	type ReviewComment,
	type ReviewGetResult,
	type ReviewGuide,
	type ReviewImageMark,
	type ReviewSetStateParams,
	type ReviewSetStateResult,
	type ReviewState,
	type ReviewSubmitGuideResult,
	type ReviewVerdictKind,
	reviewLink,
} from "../../protocol/review.ts";
import { checkImagePlace } from "../../store/artifact-comments.ts";
import { storeImages } from "../../store/attachments.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import { checkGalleries, galleryCaption, storeAssets } from "./gallery.ts";
import { checkGuideRefs } from "./refs.ts";
import { checkMermaidDiffs } from "./mermaid-diff.ts";
import { validateGuide } from "./guide.ts";
import { readGuideFile } from "./guide-file.ts";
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
import { assetsDir, listGuides, readState, versionsOf, withReviewLock, writeGuide, writeState } from "./store.ts";
import { resolveSymbolRefs } from "./symbols.ts";

export interface ReviewPluginOptions {
	now?: () => Date;
}

const COMMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMMENT_MAX = 4000;
const APPROVE_OPTION = /^approve\b/i;
const CHANGES_OPTION = /\bchanges?\b/i;

/**
 * The open needs-you item a verdict answers: named, else linked to the review, else about the
 * thread. A named item that is no longer open (answered by an earlier verdict, dropped) is no
 * error: the lookup goes on as if none was named, and with none open the verdict goes to the
 * thread instead.
 */
export function verdictItem(items: readonly DigestItem[], threadId: string, itemId?: string): DigestItem | undefined {
	const open = items.filter((i) => !i.answer && !i.command);
	const named = itemId === undefined ? undefined : open.find((i) => i.id === itemId);
	if (named) return named;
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

/** The version `head` names when it is not the newest: its revision and the newest one's. */
export function olderVersion(
	guides: readonly ReviewGuide[],
	head: string | undefined,
): { revision: number; latest: number } | undefined {
	if (head === undefined) return undefined;
	const i = guides.findIndex((g) => g.head === head || g.head.startsWith(head));
	if (i < 0 || i === guides.length - 1) return undefined;
	return { revision: guides[i]?.revision ?? i + 1, latest: guides.at(-1)?.revision ?? guides.length };
}

/** The verdict as a message to the author thread, when no needs-you item was open to answer. */
function verdictMessage(
	kind: ReviewVerdictKind,
	t: ReviewTarget,
	head: string,
	guide: ReviewGuide,
	note: string,
): string {
	const version = guide.revision !== undefined && guide.source === "author" ? `v${guide.revision}, ` : "";
	const where = `the branch \`${t.worktree.branch}\` (${reviewLink(t.thread.id)}, ${version}head ${head.slice(0, 7)})`;
	const lines =
		kind === "approved"
			? [
					`[helm] The user approved ${where} in the guided review.`,
					"No needs-you item was open for it, so the verdict came to this thread: say in your report that the branch is approved and ready to merge.",
				]
			: [
					`[helm] The user requested changes on ${where} in the guided review, without comments.`,
					"No needs-you item was open for it, so the verdict came to this thread.",
				];
	if (note) lines.push(note);
	return lines.join("\n");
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
			const review = await currentReview(t.worktree, listGuides(t.drive, t.thread.id));
			return { threadId: t.thread.id, skeleton: review.skeleton };
		});

		reg.register("review.get", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			const guides = listGuides(t.drive, t.thread.id);
			const { review, branchHead, merged } = await reviewAt(t.worktree, params.head, guides);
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
			if (guide.assets && Object.keys(guide.assets).length > 0) {
				const dir = assetsDir(t.drive, t.thread.id, guide.head);
				result.assets = Object.fromEntries(Object.entries(guide.assets).map(([src, name]) => [src, join(dir, name)]));
			}
			if (stale) result.stale = stale;
			if (merged) result.merged = true;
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
			if ((params.guide === undefined) === (params.path === undefined)) {
				throw invalidParams("give the guide inline (guide) or as a file (path), not both or neither");
			}
			const review = await currentReview(t.worktree, listGuides(t.drive, t.thread.id));
			const head = review.diff.head;
			const file =
				params.path === undefined
					? undefined
					: readGuideFile(isAbsolute(params.path) ? params.path : resolve(t.worktree.path, params.path));
			const wanted = params.head ?? file?.head;
			const base: Omit<ReviewSubmitGuideResult, "accepted" | "errors" | "warnings"> = {
				threadId: t.thread.id,
				head,
				link: reviewLink(t.thread.id),
			};
			if (wanted !== undefined && wanted !== head && !(wanted.length >= 7 && head.startsWith(wanted)))
				return {
					...base,
					accepted: false,
					errors: [
						`the branch moved: the guide was written for ${wanted.slice(0, 7)}, the branch is now at ${head.slice(0, 7)}; get the skeleton again and resubmit`,
					],
					warnings: [],
				};
			if (file && !file.submission) return { ...base, accepted: false, errors: file.errors, warnings: [] };
			const v = file
				? validateGuide(review.skeleton, file.submission, { threadId: t.thread.id, now, limits: REVIEW_FILE_LIMITS })
				: validateGuide(review.skeleton, params.guide, { threadId: t.thread.id, now, fileLimits: REVIEW_FILE_LIMITS });
			const errors = [...(file?.errors ?? []), ...(v.ok ? [] : v.errors)];
			if (!v.ok || errors.length > 0) return { ...base, accepted: false, errors, warnings: v.warnings };
			const gallery = await checkGalleries(
				[
					{ where: "overview", text: v.guide.overview },
					...v.guide.groups.map((g, i) => ({ where: `groups[${i}].why`, text: g.why })),
				],
				t.worktree.path,
			);
			if (gallery.errors.length > 0) return { ...base, accepted: false, errors: gallery.errors, warnings: v.warnings };
			const linked = await checkGuideRefs(v.guide, (refs) => resolveSymbolRefs(t.worktree.repo, review.diff, refs));
			if (Object.keys(linked.refs).length > 0) v.guide.refs = linked.refs;
			const warnings = [...v.warnings, ...linked.warnings, ...checkMermaidDiffs(v.guide)];
			const stored = await withReviewLock(t.thread.id, () => {
				if (gallery.files.size > 0) v.guide.assets = storeAssets(assetsDir(t.drive, t.thread.id, head), gallery.files);
				return writeGuide(t.drive, v.guide);
			});
			changed(t, head, "guide");
			return { ...base, accepted: true, guide: stored, errors: [], warnings };
		});

		reg.register("review.state", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			// The head only seeds an empty state; avoid git when a state exists.
			let state = readState(t.drive, t.thread.id, "", now());
			if (state.head === "") state.head = (await currentReview(t.worktree, listGuides(t.drive, t.thread.id))).diff.head;
			if (params.head !== undefined) {
				const guides = listGuides(t.drive, t.thread.id);
				const to = guides.find((g) => g.head === params.head);
				if (to) state = carryMarks(state, to, guides);
			}
			return { state };
		});

		reg.register("review.setState", async (params, h) => {
			const t = target(h, params.agentId, params.threadId);
			const guides = listGuides(t.drive, t.thread.id);
			// An older version is read-only for comments and verdicts: a verdict applies to the
			// latest version (the branch now), and a comment is written there.
			const older = olderVersion(guides, params.head);
			if (older && (params.comment || params.summary !== undefined || params.summaryImages !== undefined))
				throw invalidParams(
					`v${older.revision} is an older version of the review; comment on the latest version (v${older.latest})`,
				);
			const at = params.verdict && older ? undefined : params.head;
			const { review, branchHead } = await reviewAt(t.worktree, at, guides);
			const head = review.diff.head;
			const { guide } = servedGuide(t, review, now, { branchHead, pinned: at !== undefined, guides });
			let item: DigestItem | undefined;
			if (params.verdict) item = verdictItem(ctx.store.getDigest(t.agent.id).needsYou, t.thread.id, params.itemId);

			const applied = await withReviewLock(t.thread.id, () => {
				const state = carryMarks(readState(t.drive, t.thread.id, head, now()), guide, guides);
				const next = applyChanges(state, params, guide, new Set(diffHunks(review).keys()), now(), (raw) =>
					storeImages(ctx.paths.attachments, raw, ctx.config().attachments),
				);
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

			const summary = applied.state.summary?.trim() ?? "";
			const images = applied.state.summaryImages ?? [];
			let note = "";
			// An approval of exactly the commit the item offers to merge is the user's pick of it. With
			// words or images of theirs, drafts included, it goes to the agent; helmd's own remark on an override is not a note.
			const merges =
				params.verdict === "approved" &&
				!summary &&
				images.length === 0 &&
				!applied.state.comments.some((c) => !c.sentAt) &&
				item?.merge !== undefined &&
				item.merge.state === undefined &&
				params.mergeCommit === item.merge.commit;
			if (params.verdict === "changes_requested") {
				const drafts = applied.state.comments.filter((c) => !c.sentAt).length;
				if (drafts > 0 || summary || images.length > 0) {
					const sent = await reg.dispatch(
						"artifact.sendComments",
						{ agentId: t.agent.id, id: t.thread.id, review: true },
						h,
					);
					const { messageId, reviewSent } = sent as { messageId: string; reviewSent?: ReviewComment[] };
					result.sent = { count: reviewSent?.length ?? drafts, messageId };
					const n = result.sent.count;
					note = `${n > 0 ? `${n} review comment${n === 1 ? "" : "s"}` : "The comment"}${n > 0 && (summary || images.length > 0) ? " and the general comment" : ""} sent to thread ${t.thread.id}.`;
					if (summary) note = `${summary}\n\n${note}`;
					result.state = carryMarks(readState(t.drive, t.thread.id, head, now()), guide, guides);
				}
			} else if (applied.state.verdict?.overrode && !merges) {
				const n = guide.groups.filter((g) => g.risk === "high" && !applied.state.reviewedGroups.includes(g.id)).length;
				note = `Approved anyway with ${n} high-risk group${n === 1 ? "" : "s"} unreviewed.`;
			}
			if (params.verdict === "approved" && (summary || images.length > 0)) {
				if (summary) note = note ? `${summary}\n\n${note}` : summary;
				// Sent with the verdict: the draft is used up.
				result.state = await withReviewLock(t.thread.id, () => {
					const s = readState(t.drive, t.thread.id, head, now());
					delete s.summary;
					delete s.summaryImages;
					writeState(t.drive, s);
					return carryMarks(s, guide, guides);
				});
				changed(t, head, "state");
			}
			const withImages = images.length > 0 ? { images } : {};
			if (item) {
				const answer =
					merges && item.merge
						? { option: item.merge.option, mergeCommit: item.merge.commit }
						: verdictAnswer(item, params.verdict, note);
				const answered = (await reg.dispatch(
					"needsYou.answer",
					{ agentId: t.agent.id, itemId: item.id, ...answer, ...withImages },
					h,
				)) as { send: { messageId: string } };
				result.answered = { agentId: t.agent.id, itemId: item.id, messageId: answered.send.messageId };
			} else if (!result.sent) {
				// No open question to answer: the verdict goes to the author thread (the agent's own
				// thread when it is archived), like more comments do. Sent drafts already told it.
				const to = t.thread.state === "archived" ? t.agent.threadId : t.thread.id;
				const text = verdictMessage(params.verdict, t, review.diff.head, guide, note);
				await reg.dispatch("thread.send", { threadId: to, text, ...withImages }, h);
				result.notified = { threadId: to };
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

/** Check a mark on a gallery picture: the picture `guide` shows in that section, and a place inside it. */
function checkReviewImage(mark: ReviewImageMark, guide: ReviewGuide, groupId: string | undefined): ReviewImageMark {
	const asset = guide.assets?.[mark.src];
	const text = groupId === undefined ? guide.overview : (guide.groups.find((g) => g.id === groupId)?.why ?? "");
	const caption = galleryCaption(text, mark.src);
	if (asset === undefined || caption === undefined)
		throw invalidParams(`"${mark.src}" is not a picture in this section of the guide`);
	if (asset !== mark.asset)
		throw invalidParams(`the picture "${mark.src}" changed since you marked it; load the review again`);
	return { src: mark.src, asset, caption, ...checkImagePlace(mark, "comment.anchor.image") };
}

/** Apply marks and comment edits to a copy of `state` (the verdict is the caller's). */
export function applyChanges(
	state: ReviewState,
	params: Pick<
		ReviewSetStateParams,
		"reviewed" | "unreviewed" | "comment" | "deleteComment" | "summary" | "summaryImages" | "collapse"
	>,
	guide: ReviewGuide,
	hunkIds: ReadonlySet<string>,
	at: Date,
	/** Checks and stores images of the request (`storeImages`). */
	store: (raw: ImageAttachment[]) => ImageRef[],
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
		const i = next.comments.findIndex((x) => x.id === c.id);
		const existing = next.comments[i];
		if (existing?.sentAt) throw invalidParams(`review comment ${c.id} was sent and can no longer change`);
		// A draft on a picture stays where it was made, also when a later version has another picture.
		const kept = existing?.anchor.image ? existing : undefined;
		if (!kept && c.anchor.hunkId !== undefined) checkHunks([c.anchor.hunkId]);
		if (!kept && c.anchor.groupId !== undefined) checkGroups([c.anchor.groupId]);
		const { startLine, endLine } = c.anchor;
		if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 0))
			throw invalidParams("startLine must be a line number");
		if (endLine !== undefined && (startLine === undefined || !Number.isInteger(endLine) || endLine < startLine))
			throw invalidParams("endLine needs a startLine at or before it");
		if ((startLine !== undefined || endLine !== undefined) && c.anchor.hunkId === undefined)
			throw invalidParams("a line comment needs a hunkId");
		const anchor = kept ? kept.anchor : { ...c.anchor };
		if (!kept && c.anchor.image) {
			if (c.anchor.hunkId !== undefined) throw invalidParams("a comment on a picture has no hunkId");
			anchor.image = checkReviewImage(c.anchor.image, guide, c.anchor.groupId);
		}
		const crop = kept ? kept.crop : c.crop && anchor.image ? store([c.crop])[0] : undefined;
		const comment: ReviewComment = {
			id: c.id,
			anchor,
			text,
			createdAt: existing?.createdAt ?? next.updatedAt,
			guideHead: existing?.guideHead ?? guide.head,
			...(crop ? { crop } : {}),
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
	if (params.summary !== undefined) {
		const text = params.summary.trim();
		if (text.length > COMMENT_MAX) throw invalidParams(`comment text is longer than ${COMMENT_MAX} characters`);
		if (text) next.summary = params.summary;
		else delete next.summary;
	}
	if (params.summaryImages !== undefined) {
		const images = store(params.summaryImages);
		if (images.length > 0) next.summaryImages = images;
		else delete next.summaryImages;
	}
	if (params.collapse) {
		const { commentId, collapsed } = params.collapse;
		const i = next.comments.findIndex((x) => x.id === commentId);
		const existing = next.comments[i];
		if (!existing) throw invalidParams(`no review comment ${commentId}`);
		const comment: ReviewComment = { ...existing };
		if (collapsed) comment.collapsed = true;
		else delete comment.collapsed;
		next.comments[i] = comment;
	}
	return next;
}

/** The plugin helmd loads by default. */
export const defaultReviewPlugin: DaemonPlugin = reviewPlugin();
