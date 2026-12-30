/**
 * The user's comments on an artifact (docs/DESIGN.md "Artifacts", Comments):
 * `drive/artifacts/<id>/comments.json`, `{ comments: ArtifactComment[] }` oldest first. Drafts
 * until sent, then kept with `sentAt` and `sentTo`. A question (`kind: "question"`) keeps its
 * side thread in `replies`: the agents' answers and the user's follow-ups. An answer may carry a
 * proposed change (`proposal`); accepting it adds a draft revision comment (`proposedIn` names
 * the question and reply). Files from before questions have none of these fields: their comments
 * are revision comments, their replies propose nothing. helmd is the only writer.
 */

import { join } from "node:path";
import {
	ARTIFACT_COMMENT_KINDS,
	ARTIFACT_COMMENT_LIMITS,
	ARTIFACT_PROPOSAL_ACTIONS,
	type Artifact,
	type ArtifactComment,
	type ArtifactCommentAnchor,
	type ArtifactCommentKind,
	type ArtifactCommentReply,
	type ArtifactCommentTarget,
	type ArtifactReplyProposal,
	type ArtifactVersion,
	type ArtifactImageMark,
	type ArtifactVideoMark,
	type VideoTranscriptMark,
} from "../protocol/artifacts.ts";
import type { ImageRef } from "../protocol/attachments.ts";
import { ErrorCode, HelmError, invalidParams, invalidState, notFound } from "../protocol/errors.ts";
import { artifactDir } from "./artifacts.ts";
import { readJson, writeJsonAtomic } from "./fs.ts";
import type { AgentPaths } from "./paths.ts";

interface CommentsFile {
	comments: ArtifactComment[];
}

function commentsJson(cp: AgentPaths, id: string): string {
	return join(artifactDir(cp, id), "comments.json");
}

/** Every comment on the artifact, oldest first (none when the file is missing or unreadable). */
export function readComments(cp: AgentPaths, id: string): ArtifactComment[] {
	try {
		const file = readJson<CommentsFile>(commentsJson(cp, id));
		return Array.isArray(file?.comments) ? file.comments : [];
	} catch {
		return [];
	}
}

function writeComments(cp: AgentPaths, id: string, comments: ArtifactComment[]): void {
	writeJsonAtomic(commentsJson(cp, id), { comments } satisfies CommentsFile);
}

const COMMENT_ID = /^[A-Za-z0-9_-]+$/;

function checkString(value: unknown, name: string, max: number, required: boolean): string {
	if (typeof value !== "string") throw invalidParams(`${name} must be a string`);
	if (required && !value.trim()) throw invalidParams(`${name} is required`);
	if (value.length > max) throw invalidParams(`${name} is longer than ${max} characters`);
	return value;
}

/**
 * Check an anchor against the version's text: its quote must be there. A quote not at `start`
 * (the app counted differently) is looked up once more, nearest to `start`, and `start` and
 * `line` follow what was found.
 */
export function checkAnchor(value: unknown, text: string | undefined): ArtifactCommentAnchor {
	if (!value || typeof value !== "object") throw invalidParams("anchor must be an object");
	const a = value as Record<string, unknown>;
	const L = ARTIFACT_COMMENT_LIMITS;
	const quote = checkString(a.quote, "anchor.quote", L.maxQuoteChars, true);
	const prefix = checkString(a.prefix ?? "", "anchor.prefix", L.maxContextChars, false);
	const suffix = checkString(a.suffix ?? "", "anchor.suffix", L.maxContextChars, false);
	if (typeof a.start !== "number" || !Number.isInteger(a.start) || a.start < 0)
		throw invalidParams("anchor.start must be a whole number");
	let start = a.start;
	let line = typeof a.line === "number" && Number.isInteger(a.line) && a.line >= 1 ? a.line : 1;
	if (text !== undefined) {
		const bytes = Buffer.from(text, "utf8");
		const q = Buffer.from(quote, "utf8");
		if (!bytes.subarray(start, start + q.length).equals(q)) {
			const found = nearest(bytes, q, start);
			if (found === undefined) throw invalidParams("anchor.quote is not in this version's text");
			start = found;
		}
		line = lineAt(bytes, start);
	}
	const out: ArtifactCommentAnchor = { quote, prefix, suffix, start, line };
	if (Array.isArray(a.headings)) {
		out.headings = a.headings
			.filter((h): h is string => typeof h === "string")
			.slice(0, 8)
			.map((h) => h.slice(0, 200));
	}
	if (typeof a.text === "string" && a.text) out.text = a.text.slice(0, L.maxQuoteChars);
	return out;
}

function nearest(hay: Buffer, needle: Buffer, near: number): number | undefined {
	let best: number | undefined;
	for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
		if (best === undefined || Math.abs(at - near) < Math.abs(best - near)) best = at;
	}
	return best;
}

/** 1-based line of byte `at`. */
function lineAt(bytes: Buffer, at: number): number {
	let line = 1;
	for (let i = 0; i < at && i < bytes.length; i++) if (bytes[i] === 0x0a) line++;
	return line;
}

function checkKind(value: unknown): ArtifactCommentKind | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || !(ARTIFACT_COMMENT_KINDS as readonly string[]).includes(value))
		throw invalidParams(`comment.kind must be one of ${ARTIFACT_COMMENT_KINDS.join(", ")}`);
	return value as ArtifactCommentKind;
}

/** Whether a comment is a question (old files have no `kind`: revision comments). */
export function isQuestion(c: Pick<ArtifactComment, "kind">): boolean {
	return c.kind === "question";
}

/**
 * Add a comment, or change a draft's text (same `id`). `versionText` is the text of the version
 * the comment is on (undefined for non-text kinds, which take whole-document notes only).
 */
export function saveComment(
	cp: AgentPaths,
	artifact: Artifact,
	input: unknown,
	versionText: (version: number) => string | undefined,
	now = new Date(),
	/** Stores a video comment's snapshot (`ImageInput` or a stored `ImageRef`); absent: snapshots are refused. */
	storeSnapshot?: (raw: unknown) => ImageRef,
): ArtifactComment {
	if (!input || typeof input !== "object") throw invalidParams("comment must be an object");
	const c = input as Record<string, unknown>;
	const L = ARTIFACT_COMMENT_LIMITS;
	const id = checkString(c.id, "comment.id", L.maxIdChars, true);
	if (!COMMENT_ID.test(id)) throw invalidParams("comment.id may hold only letters, digits, - and _");
	// A transcript edit says what it wants in its new text: its note may be empty.
	const edits =
		typeof (c.video as { transcript?: { edit?: unknown } } | null | undefined)?.transcript?.edit === "string";
	const text = checkString(c.text, "comment.text", L.maxTextChars, !edits).trim();
	const kind = checkKind(c.kind);
	if (edits && kind === "question") throw invalidParams("a transcript edit is a comment, not a question");
	const comments = readComments(cp, artifact.id);
	const at = comments.findIndex((x) => x.id === id);
	const time = now.toISOString();
	if (at >= 0) {
		const old = comments[at] as ArtifactComment;
		if (old.sentAt) throw invalidState(`comment ${id} was sent; it can no longer change`);
		const updated: ArtifactComment = { ...old, text, updatedAt: time };
		if (kind === "question") updated.kind = kind;
		else if (kind === "comment") delete updated.kind;
		if (c.video !== undefined && c.video !== null)
			updated.video = checkVideoMark(c.video, artifact, old.version, storeSnapshot);
		if (c.image !== undefined && c.image !== null)
			updated.image = checkImageMark(c.image, artifact, old.version, storeSnapshot);
		comments[at] = updated;
		writeComments(cp, artifact.id, comments);
		return updated;
	}
	const version = c.version;
	if (typeof version !== "number" || !artifact.versions.some((v) => v.version === version))
		throw invalidParams(`comment.version is not a version of artifact ${artifact.id}`);
	if (comments.length >= L.maxComments)
		throw new HelmError(ErrorCode.LimitReached, `artifact ${artifact.id} has ${L.maxComments} comments`);
	const comment: ArtifactComment = { id, version, text, createdAt: time, updatedAt: time };
	if (kind === "question") comment.kind = kind;
	if (c.anchor !== undefined && c.anchor !== null) {
		const body = versionText(version);
		if (body === undefined) throw invalidParams("only a text artifact's comments may quote a passage");
		comment.anchor = checkAnchor(c.anchor, body);
	}
	if (c.video !== undefined && c.video !== null)
		comment.video = checkVideoMark(c.video, artifact, version, storeSnapshot);
	if (c.image !== undefined && c.image !== null)
		comment.image = checkImageMark(c.image, artifact, version, storeSnapshot);
	if (c.decision !== undefined && c.decision !== null) {
		const block = artifact.versions.find((v) => v.version === version)?.decisions?.find((b) => b.id === c.decision);
		if (!block) throw invalidParams(`comment.decision is not a decision in v${version} of artifact ${artifact.id}`);
		comment.decision = block.id;
	}
	comments.push(comment);
	writeComments(cp, artifact.id, comments);
	return comment;
}

const unit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const seconds = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

const pixel = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Check an image comment's mark against the version (an image): pixels inside the stated size. */
function checkImageMark(
	value: unknown,
	artifact: Artifact,
	version: number,
	storeCrop?: (raw: unknown) => ImageRef,
): ArtifactImageMark {
	const v = artifact.versions.find((x) => x.version === version);
	if (v?.kind !== "image") throw invalidParams("comment.image goes only on an image version");
	const out: ArtifactImageMark = checkImagePlace(value, "comment.image");
	const { crop } = value as { crop?: unknown };
	if (crop !== undefined && crop !== null) {
		if (!storeCrop) throw invalidParams("comment.image.crop cannot be stored here");
		out.crop = storeCrop(crop);
	}
	return out;
}

/** Check a place on an image: a point or a region in pixels inside the stated size. */
export function checkImagePlace(value: unknown, what: string): Omit<ArtifactImageMark, "crop"> {
	if (typeof value !== "object" || value === null) throw invalidParams(`${what} must be an object`);
	const m = value as Record<string, unknown>;
	if (!pixel(m.width) || !pixel(m.height) || m.width < 1 || m.height < 1)
		throw invalidParams(`${what}.width and height must be the image's size in pixels`);
	const out: Omit<ArtifactImageMark, "crop"> = { width: m.width, height: m.height };
	if (m.point !== undefined && m.point !== null) {
		const r = m.point as Record<string, unknown>;
		if (!pixel(r.x) || !pixel(r.y) || r.x > m.width || r.y > m.height)
			throw invalidParams(`${what}.point must be x, y in pixels inside the image`);
		out.point = { x: r.x, y: r.y };
	}
	if (m.region !== undefined && m.region !== null) {
		const r = m.region as Record<string, unknown>;
		if (
			!pixel(r.x) ||
			!pixel(r.y) ||
			!pixel(r.w) ||
			!pixel(r.h) ||
			r.x + r.w > m.width + 0.5 ||
			r.y + r.h > m.height + 0.5
		)
			throw invalidParams(`${what}.region must be x, y, w, h in pixels inside the image`);
		out.region = { x: r.x, y: r.y, w: r.w, h: r.h };
	}
	return out;
}

/** Check a video comment's mark against the version (a video; scene ids from its manifest). */
function checkVideoMark(
	value: unknown,
	artifact: Artifact,
	version: number,
	storeSnapshot?: (raw: unknown) => ImageRef,
): ArtifactVideoMark {
	const v = artifact.versions.find((x) => x.version === version);
	if (v?.kind !== "video") throw invalidParams("comment.video goes only on a video version");
	if (typeof value !== "object" || value === null) throw invalidParams("comment.video must be an object");
	const m = value as Record<string, unknown>;
	if (!seconds(m.t)) throw invalidParams("comment.video.t must be seconds (>= 0)");
	if (!seconds(m.frame) || !Number.isInteger(m.frame))
		throw invalidParams("comment.video.frame must be a frame number");
	const out: ArtifactVideoMark = { t: m.t, frame: m.frame };
	if (m.point !== undefined && m.point !== null) {
		const r = m.point as Record<string, unknown>;
		if (!unit(r.x) || !unit(r.y)) throw invalidParams("comment.video.point must be x, y in 0..1");
		out.point = { x: r.x, y: r.y };
	}
	if (m.region !== undefined && m.region !== null) {
		const r = m.region as Record<string, unknown>;
		if (!unit(r.x) || !unit(r.y) || !unit(r.w) || !unit(r.h) || r.x + r.w > 1.0001 || r.y + r.h > 1.0001)
			throw invalidParams("comment.video.region must be x, y, w, h in 0..1 inside the frame");
		out.region = { x: r.x, y: r.y, w: r.w, h: r.h };
	}
	if (m.range !== undefined && m.range !== null) {
		const r = m.range as Record<string, unknown>;
		if (!seconds(r.start) || !seconds(r.end) || r.end < r.start)
			throw invalidParams("comment.video.range must be start and end seconds with start <= end");
		out.range = { start: r.start, end: r.end };
	}
	if (m.scene !== undefined && m.scene !== null) {
		if (typeof m.scene !== "string" || !v.video?.scenes?.some((s) => s.id === m.scene))
			throw invalidParams(`comment.video.scene is not a scene of v${version}`);
		out.scene = m.scene;
	}
	if (m.snapshot !== undefined && m.snapshot !== null) {
		if (!storeSnapshot) throw invalidParams("comment.video.snapshot cannot be stored here");
		out.snapshot = storeSnapshot(m.snapshot);
	}
	if (m.transcript !== undefined && m.transcript !== null)
		out.transcript = checkTranscriptMark(m.transcript, v, version);
	return out;
}

/**
 * A transcript mark against the version's transcript: its segments exist, the quote is in their
 * text (joined with spaces), and an edit's new text is there and differs from the old.
 */
function checkTranscriptMark(value: unknown, v: ArtifactVersion, version: number): VideoTranscriptMark {
	const segments = v.video?.transcript ?? [];
	const L = ARTIFACT_COMMENT_LIMITS;
	if (typeof value !== "object" || value === null) throw invalidParams("comment.video.transcript must be an object");
	const t = value as Record<string, unknown>;
	const index = (x: unknown): x is number =>
		typeof x === "number" && Number.isInteger(x) && x >= 0 && x < segments.length;
	if (!index(t.segment))
		throw invalidParams(`comment.video.transcript.segment is not a segment of v${version}'s transcript`);
	const last = t.last ?? t.segment;
	if (!index(last) || last < t.segment) throw invalidParams("comment.video.transcript.last must be a later segment");
	const quote = checkString(t.quote, "comment.video.transcript.quote", L.maxQuoteChars, true);
	const said = segments
		.slice(t.segment, last + 1)
		.map((s) => s.text)
		.join(" ");
	if (!said.includes(quote.trim())) throw invalidParams("comment.video.transcript.quote is not in the segment's text");
	const out: VideoTranscriptMark = { segment: t.segment, quote: quote.trim() };
	if (last !== t.segment) out.last = last;
	if (t.edit !== undefined && t.edit !== null) {
		const edit = checkString(t.edit, "comment.video.transcript.edit", L.maxTextChars, false).trim();
		if (last !== t.segment) throw invalidParams("a transcript edit changes one segment");
		if (edit === said.trim()) throw invalidParams("comment.video.transcript.edit is the same as the text");
		out.edit = edit;
	}
	return out;
}

/** Delete a draft; false when there is none with that id. A sent comment stays. */
export function deleteComment(cp: AgentPaths, artifactId: string, commentId: string): boolean {
	const comments = readComments(cp, artifactId);
	const at = comments.findIndex((x) => x.id === commentId);
	if (at < 0) return false;
	const gone = comments[at] as ArtifactComment;
	if (gone.sentAt) throw invalidState(`comment ${commentId} was sent; it stays`);
	comments.splice(at, 1);
	// A draft made from a proposed change: the proposal is open again.
	const from = gone.proposedIn;
	if (from) {
		const qi = comments.findIndex((x) => x.id === from.commentId);
		const q = comments[qi];
		const replies = q?.replies?.map((r) => {
			if (r.id !== from.replyId || r.proposal?.commentId !== commentId) return r;
			return { ...r, proposal: { text: r.proposal.text } };
		});
		if (q && replies) comments[qi] = { ...q, replies };
	}
	writeComments(cp, artifactId, comments);
	return true;
}

/** The drafts to send: those named (all must be drafts), or every draft. */
export function draftsToSend(cp: AgentPaths, artifactId: string, ids: unknown): ArtifactComment[] {
	const drafts = readComments(cp, artifactId).filter((c) => !c.sentAt);
	if (ids === undefined) return drafts;
	if (!Array.isArray(ids) || ids.some((i) => typeof i !== "string")) throw invalidParams("commentIds must be strings");
	return (ids as string[]).map((id) => {
		const found = drafts.find((c) => c.id === id);
		if (!found) throw notFound(`draft comment ${id}`);
		return found;
	});
}

/** Mark these comments sent to `to` at `now`. */
export function markSent(
	cp: AgentPaths,
	artifactId: string,
	ids: readonly string[],
	to: ArtifactCommentTarget,
	now = new Date(),
): ArtifactComment[] {
	const comments = readComments(cp, artifactId);
	const sent: ArtifactComment[] = [];
	const time = now.toISOString();
	for (const [i, c] of comments.entries()) {
		if (!ids.includes(c.id) || c.sentAt) continue;
		const marked = { ...c, sentAt: time, sentTo: to };
		comments[i] = marked;
		sent.push(marked);
	}
	writeComments(cp, artifactId, comments);
	return sent;
}

/**
 * A sent question, which takes replies: the comment must exist, be a question and have been
 * sent, and have room for another reply.
 */
export function openQuestion(cp: AgentPaths, artifactId: string, commentId: unknown): ArtifactComment {
	if (typeof commentId !== "string" || !commentId) throw invalidParams("commentId is required");
	const c = readComments(cp, artifactId).find((x) => x.id === commentId);
	if (!c) throw notFound(`comment ${commentId} on artifact ${artifactId}`);
	if (!isQuestion(c)) throw invalidState(`comment ${commentId} is not a question; revise the artifact for it instead`);
	if (!c.sentAt) throw invalidState(`question ${commentId} has not been sent yet`);
	if ((c.replies?.length ?? 0) >= ARTIFACT_COMMENT_LIMITS.maxReplies)
		throw new HelmError(
			ErrorCode.LimitReached,
			`question ${commentId} has ${ARTIFACT_COMMENT_LIMITS.maxReplies} replies`,
		);
	return c;
}

/** The reply's text, checked against the limits. */
export function checkReplyText(value: unknown): string {
	return checkString(value, "text", ARTIFACT_COMMENT_LIMITS.maxReplyChars, true).trim();
}

/** A proposed change's text (or the user's note on it): absent or blank is none. */
function checkProposalText(value: unknown, name: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	const text = checkString(value, name, ARTIFACT_COMMENT_LIMITS.maxProposalChars, false).trim();
	return text || undefined;
}

/**
 * Add a reply to a sent question (`openQuestion` must allow it): an agent's answer (`author` its
 * thread id, with the change it proposes, if any) or the user's follow-up (`author: "user"`, with
 * where it was sent).
 */
export function addReply(
	cp: AgentPaths,
	artifactId: string,
	commentId: string,
	input: { author: string; text: string; sentTo?: ArtifactCommentTarget; proposal?: unknown },
	now = new Date(),
): { comment: ArtifactComment; reply: ArtifactCommentReply } {
	openQuestion(cp, artifactId, commentId);
	const text = checkReplyText(input.text);
	const proposal = checkProposalText(input.proposal, "proposal");
	const comments = readComments(cp, artifactId);
	const at = comments.findIndex((x) => x.id === commentId);
	const old = comments[at] as ArtifactComment;
	const replies = old.replies ?? [];
	const reply: ArtifactCommentReply = {
		id: `r${replies.length + 1}`,
		author: input.author,
		text,
		at: now.toISOString(),
	};
	if (input.sentTo) reply.sentTo = input.sentTo;
	if (proposal) reply.proposal = { text: proposal };
	const comment: ArtifactComment = { ...old, replies: [...replies, reply], updatedAt: reply.at };
	comments[at] = comment;
	writeComments(cp, artifactId, comments);
	return { comment, reply };
}

/**
 * Accept or dismiss the change a reply proposes (`artifact.resolveProposal`). Accept adds a draft
 * revision comment on the question's version and passage, written as the user's: the proposal
 * (or `text`, the user's edit of it), then `note`. Only an open proposal on a question resolves.
 */
export function resolveProposal(
	cp: AgentPaths,
	artifact: Artifact,
	input: { commentId: unknown; replyId: unknown; action: unknown; text?: unknown; note?: unknown },
	now = new Date(),
): { comment: ArtifactComment; draft?: ArtifactComment } {
	const { commentId, replyId, action } = input;
	if (typeof commentId !== "string" || !commentId) throw invalidParams("commentId is required");
	if (typeof replyId !== "string" || !replyId) throw invalidParams("replyId is required");
	if (typeof action !== "string" || !(ARTIFACT_PROPOSAL_ACTIONS as readonly string[]).includes(action))
		throw invalidParams(`action must be one of ${ARTIFACT_PROPOSAL_ACTIONS.join(", ")}`);
	const comments = readComments(cp, artifact.id);
	const at = comments.findIndex((x) => x.id === commentId);
	const question = comments[at];
	if (!question) throw notFound(`comment ${commentId} on artifact ${artifact.id}`);
	if (!isQuestion(question)) throw invalidState(`comment ${commentId} is not a question`);
	const replies = question.replies ?? [];
	const ri = replies.findIndex((r) => r.id === replyId);
	const reply = replies[ri];
	if (!reply) throw notFound(`reply ${replyId} on question ${commentId}`);
	if (!reply.proposal) throw invalidState(`reply ${replyId} proposes no change`);
	if (reply.proposal.state)
		throw invalidState(`the change reply ${replyId} proposes was already ${reply.proposal.state}`);
	const time = now.toISOString();
	const proposal: ArtifactReplyProposal = { text: reply.proposal.text, resolvedAt: time };
	let draft: ArtifactComment | undefined;
	if (action === "accept") {
		const body = checkProposalText(input.text, "text") ?? reply.proposal.text;
		const note = checkProposalText(input.note, "note");
		const text = note ? `${body}\n\n${note}` : body;
		if (text.length > ARTIFACT_COMMENT_LIMITS.maxTextChars)
			throw invalidParams(`the comment is longer than ${ARTIFACT_COMMENT_LIMITS.maxTextChars} characters`);
		if (comments.length >= ARTIFACT_COMMENT_LIMITS.maxComments)
			throw new HelmError(
				ErrorCode.LimitReached,
				`artifact ${artifact.id} has ${ARTIFACT_COMMENT_LIMITS.maxComments} comments`,
			);
		const id = uniqueId(comments, `${commentId}-${replyId}`.slice(0, ARTIFACT_COMMENT_LIMITS.maxIdChars - 4));
		draft = {
			id,
			version: question.version,
			text,
			createdAt: time,
			updatedAt: time,
			proposedIn: { commentId, replyId },
		};
		if (question.anchor) draft.anchor = question.anchor;
		if (question.decision) draft.decision = question.decision;
		proposal.state = "accepted";
		proposal.commentId = id;
		comments.push(draft);
	} else {
		proposal.state = "dismissed";
	}
	const updated = replies.map((r, i) => (i === ri ? { ...r, proposal } : r));
	const comment: ArtifactComment = { ...question, replies: updated, updatedAt: time };
	comments[at] = comment;
	writeComments(cp, artifact.id, comments);
	return draft ? { comment, draft } : { comment };
}

/** `base`, or `base-2`, `base-3`… : the first id no comment has. */
function uniqueId(comments: readonly ArtifactComment[], base: string): string {
	const taken = new Set(comments.map((c) => c.id));
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}
