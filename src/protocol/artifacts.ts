/**
 * Artifacts and output files (docs/DESIGN.md "Artifacts").
 *
 * - An **artifact** is something a captain or crew thread publishes for the user to look at (a
 *   document, page, diagram, image), with every version kept. Stored in the captain's Drive under
 *   `artifacts/<id>/`; linked from chat as `helm://artifact/<captainId>/<id>`.
 * - An **output file** is a file a thread produced: a crew report, an artifact, or a file the
 *   thread declared (`output.add`). helmd keeps the index; nothing scans worktrees.
 */

import * as Schema from "effect/Schema";
import { DeliveryOutcome } from "./model.ts";
import { MutableStruct } from "./schema.ts";

export const ARTIFACT_KINDS = ["markdown", "html", "svg", "mermaid", "image"] as const;
export const ArtifactKind = Schema.Literals(ARTIFACT_KINDS).annotate({ identifier: "ArtifactKind" });
export type ArtifactKind = typeof ArtifactKind.Type;

/** File extension of a version's file, by kind (images: by their type). */
export const ARTIFACT_TEXT_EXTENSIONS: Readonly<Record<Exclude<ArtifactKind, "image">, string>> = {
	markdown: "md",
	html: "html",
	svg: "svg",
	mermaid: "mmd",
};

export const ARTIFACT_LIMITS = {
	/** UTF-8 bytes of a text kind's body. */
	maxTextBytes: 2 * 1024 * 1024,
	maxImageBytes: 10 * 1024 * 1024,
	maxVersions: 200,
	maxTitleChars: 200,
	maxIdChars: 64,
	maxNoteChars: 500,
	/** Entries kept in a captain's output index. */
	maxOutputs: 1000,
} as const;

export const ArtifactVersion = MutableStruct({
	/** 1, 2, … */
	version: Schema.Finite,
	/** The thread that published this version. */
	threadId: Schema.String,
	title: Schema.String,
	kind: ArtifactKind,
	/** File name inside the artifact's directory (`v2.md`). */
	file: Schema.String,
	bytes: Schema.Finite,
	mimeType: Schema.String,
	createdAt: Schema.String,
	/** What changed, from the publisher. */
	note: Schema.optionalKey(Schema.String),
	/**
	 * HTML versions, in `artifact.list`/`artifact.get` replies only (never stored in
	 * artifact.json): the absolute path of the page's rendered preview (a PNG next to the version,
	 * `v2.preview.png`) once helmd made one. Absent while it is being made or when it failed.
	 */
	preview: Schema.optionalKey(Schema.String),
	/** HTML versions, in replies only: helmd could not render a preview (it does not retry). */
	previewFailed: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ArtifactVersion" });
export interface ArtifactVersion extends Schema.Schema.Type<typeof ArtifactVersion> {}

export const Artifact = MutableStruct({
	/** Slug, unique per captain. */
	id: Schema.String,
	captainId: Schema.String,
	/** The thread that published the first version. */
	threadId: Schema.String,
	/** Latest version's title and kind. */
	title: Schema.String,
	kind: ArtifactKind,
	/** Latest version number. */
	version: Schema.Finite,
	createdAt: Schema.String,
	updatedAt: Schema.String,
	/** Oldest first. */
	versions: Schema.mutable(Schema.Array(ArtifactVersion)),
}).annotate({ identifier: "Artifact" });
export interface Artifact extends Schema.Schema.Type<typeof Artifact> {}

export const OUTPUT_KINDS = ["report", "artifact", "file"] as const;
export const OutputKind = Schema.Literals(OUTPUT_KINDS).annotate({ identifier: "OutputKind" });
export type OutputKind = typeof OutputKind.Type;

export const OutputFile = MutableStruct({
	/** Absolute path. For an artifact: its latest version's file. */
	path: Schema.String,
	threadId: Schema.String,
	kind: OutputKind,
	title: Schema.optionalKey(Schema.String),
	/** `kind: "artifact"` only. */
	artifactId: Schema.optionalKey(Schema.String),
	/** `kind: "artifact"` only: the latest version. */
	version: Schema.optionalKey(Schema.Finite),
	time: Schema.String,
	/** Set by `output.list` at the call. */
	bytes: Schema.optionalKey(Schema.Finite),
	/** Set by `output.list`: the file is gone. */
	missing: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "OutputFile" });
export interface OutputFile extends Schema.Schema.Type<typeof OutputFile> {}

export const ARTIFACT_LINK_PREFIX = "helm://artifact/";

/** `helm://artifact/<captainId>/<id>`, with `?v=<n>` for one version. */
export function artifactLink(captainId: string, id: string, version?: number): string {
	const base = `${ARTIFACT_LINK_PREFIX}${captainId}/${id}`;
	return version === undefined ? base : `${base}?v=${version}`;
}

export const ArtifactLinkTarget = MutableStruct({
	captainId: Schema.String,
	id: Schema.String,
	version: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ArtifactLinkTarget" });
export interface ArtifactLinkTarget extends Schema.Schema.Type<typeof ArtifactLinkTarget> {}

/** The target of an artifact link, or undefined for anything else. */
export function parseArtifactLink(link: string): ArtifactLinkTarget | undefined {
	if (!link.startsWith(ARTIFACT_LINK_PREFIX)) return undefined;
	const [path = "", query = ""] = link.slice(ARTIFACT_LINK_PREFIX.length).split("?", 2);
	const [captainId, id, ...rest] = path.split("/");
	if (!captainId || !id || rest.length > 0 || !isArtifactId(id)) return undefined;
	const v = /^v=(\d+)$/.exec(query)?.[1];
	return v ? { captainId, id, version: Number(v) } : { captainId, id };
}

export function isArtifactId(value: unknown): value is string {
	return typeof value === "string" && value.length <= ARTIFACT_LIMITS.maxIdChars && /^[a-z0-9][a-z0-9-]*$/.test(value);
}

export function isArtifactKind(value: unknown): value is ArtifactKind {
	return typeof value === "string" && (ARTIFACT_KINDS as readonly string[]).includes(value);
}

/**
 * The Content-Security-Policy helmd puts first in a published HTML page: inline code runs, but the
 * page loads and sends nothing over the network (see DESIGN.md "Artifacts", The app).
 */
export const ARTIFACT_HTML_CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'";

// ---------------------------------------------------------------- methods

export const ArtifactPublishParams = MutableStruct({
	/** CLI only; captains and crew publish into their own captain. */
	captainId: Schema.optionalKey(Schema.String),
	/** The publishing thread. Captains and crew: their own (omit). CLI: optional, default the captain's thread. */
	threadId: Schema.optionalKey(Schema.String),
	/** Omit for a new artifact; an existing id adds a version. */
	id: Schema.optionalKey(Schema.String),
	title: Schema.String,
	kind: ArtifactKind,
	/** The text (markdown, HTML, SVG, mermaid). One of `body` and `path`. */
	body: Schema.optionalKey(Schema.String),
	/** An absolute path of a file to copy (an image, or a large text file). */
	path: Schema.optionalKey(Schema.String),
	note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactPublishParams" });
export interface ArtifactPublishParams extends Schema.Schema.Type<typeof ArtifactPublishParams> {}

export const ArtifactPublishResult = MutableStruct({
	artifact: Artifact,
	version: ArtifactVersion,
	/** `helm://artifact/<captainId>/<id>`: put it in a message as a Markdown link. */
	link: Schema.String,
}).annotate({ identifier: "ArtifactPublishResult" });
export interface ArtifactPublishResult extends Schema.Schema.Type<typeof ArtifactPublishResult> {}

export const ArtifactListParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	/** Only artifacts this thread published a version of. */
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactListParams" });
export interface ArtifactListParams extends Schema.Schema.Type<typeof ArtifactListParams> {}

export const ArtifactListResult = MutableStruct({
	/** Newest change first. */
	artifacts: Schema.mutable(Schema.Array(Artifact)),
}).annotate({ identifier: "ArtifactListResult" });
export interface ArtifactListResult extends Schema.Schema.Type<typeof ArtifactListResult> {}

export const ArtifactGetParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	id: Schema.String,
	/** Default the latest. */
	version: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ArtifactGetParams" });
export interface ArtifactGetParams extends Schema.Schema.Type<typeof ArtifactGetParams> {}

export const ArtifactGetResult = MutableStruct({
	artifact: Artifact,
	version: ArtifactVersion,
	/** Absolute path of the version's file. */
	path: Schema.String,
	/** The body, for text kinds. */
	text: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactGetResult" });
export interface ArtifactGetResult extends Schema.Schema.Type<typeof ArtifactGetResult> {}

export const OutputAddParams = MutableStruct({
	/** Captains and crew: their own thread (omit). */
	threadId: Schema.optionalKey(Schema.String),
	/** Absolute path of an existing regular file. */
	path: Schema.String,
	title: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "OutputAddParams" });
export interface OutputAddParams extends Schema.Schema.Type<typeof OutputAddParams> {}

export const OutputAddResult = MutableStruct({
	file: OutputFile,
}).annotate({ identifier: "OutputAddResult" });
export interface OutputAddResult extends Schema.Schema.Type<typeof OutputAddResult> {}

export const OutputListParams = MutableStruct({
	captainId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "OutputListParams" });
export interface OutputListParams extends Schema.Schema.Type<typeof OutputListParams> {}

export const OutputListResult = MutableStruct({
	/** Newest first. */
	files: Schema.mutable(Schema.Array(OutputFile)),
}).annotate({ identifier: "OutputListResult" });
export interface OutputListResult extends Schema.Schema.Type<typeof OutputListResult> {}

// ---------------------------------------------------------------- comments

/**
 * The user's comments on a markdown artifact (DESIGN.md "Artifacts", Comments): drafts the app
 * keeps in `drive/artifacts/<id>/comments.json` until they are sent to the thread that published
 * the artifact, then kept there marked sent.
 */
export const ARTIFACT_COMMENT_LIMITS = {
	/** Comments kept per artifact (sent ones included). */
	maxComments: 500,
	/** Characters of a comment's text. */
	maxTextChars: 8000,
	/** Characters of an anchor's quote (the passage), prefix and suffix. */
	maxQuoteChars: 4000,
	maxContextChars: 200,
	maxIdChars: 64,
	/** Replies kept on one question (the agent's answers and the user's follow-ups). */
	maxReplies: 100,
	/** Characters of a reply's text. */
	maxReplyChars: 16000,
} as const;

/**
 * What a comment asks for. `comment` (the default, and what older files hold): a change to the
 * artifact, sent with the other drafts; the agent revises and publishes a new version.
 * `question`: the user wants an answer, not a change; it is sent at once on its own and the agent
 * answers with `artifact.reply` (the `artifact_reply` tool), shown under the comment.
 */
export const ARTIFACT_COMMENT_KINDS = ["comment", "question"] as const;
export const ArtifactCommentKind = Schema.Literals(ARTIFACT_COMMENT_KINDS).annotate({
	identifier: "ArtifactCommentKind",
});
export type ArtifactCommentKind = typeof ArtifactCommentKind.Type;

/**
 * Where a comment's passage is in the version's markdown source, so the agent (and the app,
 * after the text moved) can find it again: the exact source text, a little of the text around
 * it, and its offset.
 */
export const ArtifactCommentAnchor = MutableStruct({
	/** The passage's markdown source, exactly as it is in the version's text. */
	quote: Schema.String,
	/** Source text just before the passage (up to a few dozen characters). */
	prefix: Schema.String,
	/** Source text just after the passage. */
	suffix: Schema.String,
	/** UTF-8 byte offset of `quote` in the version's text. */
	start: Schema.Finite,
	/** 1-based line of the passage's first character. */
	line: Schema.Finite,
	/** The headings the passage is under, outermost first (`["Design", "Storage"]`). */
	headings: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** The passage as the panel drew it (no markup), for display. */
	text: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactCommentAnchor" });
export interface ArtifactCommentAnchor extends Schema.Schema.Type<typeof ArtifactCommentAnchor> {}

export const ArtifactCommentTarget = MutableStruct({
	/** The thread the comments went to. */
	threadId: Schema.String,
	captainId: Schema.String,
	/** Sent to the captain instead of the publishing thread, which was archived or gone. */
	fallbackFrom: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactCommentTarget" });
export interface ArtifactCommentTarget extends Schema.Schema.Type<typeof ArtifactCommentTarget> {}

/** The author of a reply that the user wrote (a follow-up); otherwise a thread id. */
export const ARTIFACT_REPLY_USER = "user";

/** One message of a question's side thread: an agent's answer or the user's follow-up. */
export const ArtifactCommentReply = MutableStruct({
	/** Unique within the comment. */
	id: Schema.String,
	/** `"user"` for a follow-up, else the id of the thread that answered. */
	author: Schema.String,
	/** Markdown. */
	text: Schema.String,
	at: Schema.String,
	/** A follow-up: where it was sent (the thread that answers, or the captain). */
	sentTo: Schema.optionalKey(ArtifactCommentTarget),
}).annotate({ identifier: "ArtifactCommentReply" });
export interface ArtifactCommentReply extends Schema.Schema.Type<typeof ArtifactCommentReply> {}

export const ArtifactComment = MutableStruct({
	/** Unique within the artifact (`[A-Za-z0-9_-]`, at most 64); the app makes it. */
	id: Schema.String,
	/** The version the comment was made on. */
	version: Schema.Finite,
	/** None: a note on the whole document. */
	anchor: Schema.optionalKey(ArtifactCommentAnchor),
	text: Schema.String,
	createdAt: Schema.String,
	updatedAt: Schema.String,
	/** Set when sent; a sent comment can no longer be edited. */
	sentAt: Schema.optionalKey(Schema.String),
	sentTo: Schema.optionalKey(ArtifactCommentTarget),
	/** Absent: `comment`. */
	kind: Schema.optionalKey(ArtifactCommentKind),
	/** A question's side thread, oldest first: the agent's answers and the user's follow-ups. */
	replies: Schema.optionalKey(Schema.mutable(Schema.Array(ArtifactCommentReply))),
}).annotate({ identifier: "ArtifactComment" });
export interface ArtifactComment extends Schema.Schema.Type<typeof ArtifactComment> {}

export const ArtifactCommentsParams = MutableStruct({
	captainId: Schema.String,
	/** The artifact. */
	id: Schema.String,
}).annotate({ identifier: "ArtifactCommentsParams" });
export interface ArtifactCommentsParams extends Schema.Schema.Type<typeof ArtifactCommentsParams> {}

export const ArtifactCommentsResult = MutableStruct({
	/** Oldest first. */
	comments: Schema.mutable(Schema.Array(ArtifactComment)),
}).annotate({ identifier: "ArtifactCommentsResult" });
export interface ArtifactCommentsResult extends Schema.Schema.Type<typeof ArtifactCommentsResult> {}

export const ArtifactSaveCommentParams = MutableStruct({
	captainId: Schema.String,
	id: Schema.String,
	/** A new comment, or a draft's new text (same `id`); helmd sets the times. */
	comment: MutableStruct({
		id: Schema.String,
		version: Schema.Finite,
		anchor: Schema.optionalKey(ArtifactCommentAnchor),
		text: Schema.String,
		/** Default `comment`; a draft's kind may change until it is sent. */
		kind: Schema.optionalKey(ArtifactCommentKind),
	}),
}).annotate({ identifier: "ArtifactSaveCommentParams" });
export interface ArtifactSaveCommentParams extends Schema.Schema.Type<typeof ArtifactSaveCommentParams> {}

export const ArtifactSaveCommentResult = MutableStruct({
	comment: ArtifactComment,
}).annotate({ identifier: "ArtifactSaveCommentResult" });
export interface ArtifactSaveCommentResult extends Schema.Schema.Type<typeof ArtifactSaveCommentResult> {}

export const ArtifactDeleteCommentParams = MutableStruct({
	captainId: Schema.String,
	id: Schema.String,
	commentId: Schema.String,
}).annotate({ identifier: "ArtifactDeleteCommentParams" });
export interface ArtifactDeleteCommentParams extends Schema.Schema.Type<typeof ArtifactDeleteCommentParams> {}

export const ArtifactDeleteCommentResult = MutableStruct({
	deleted: Schema.Boolean,
}).annotate({ identifier: "ArtifactDeleteCommentResult" });
export interface ArtifactDeleteCommentResult extends Schema.Schema.Type<typeof ArtifactDeleteCommentResult> {}

export const ArtifactSendCommentsParams = MutableStruct({
	captainId: Schema.String,
	id: Schema.String,
	/** Default every draft. */
	commentIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ArtifactSendCommentsParams" });
export interface ArtifactSendCommentsParams extends Schema.Schema.Type<typeof ArtifactSendCommentsParams> {}

export const ArtifactSendCommentsResult = MutableStruct({
	/** The comments sent, now marked sent. */
	sent: Schema.mutable(Schema.Array(ArtifactComment)),
	to: ArtifactCommentTarget,
	delivery: DeliveryOutcome,
	messageId: Schema.String,
}).annotate({ identifier: "ArtifactSendCommentsResult" });
export interface ArtifactSendCommentsResult extends Schema.Schema.Type<typeof ArtifactSendCommentsResult> {}

/**
 * The user's follow-up on a sent question (`artifact.followUp`): added to its replies and sent at
 * once, with the exchange so far quoted, to the same place a question goes.
 */
export const ArtifactFollowUpParams = MutableStruct({
	captainId: Schema.String,
	id: Schema.String,
	commentId: Schema.String,
	text: Schema.String,
}).annotate({ identifier: "ArtifactFollowUpParams" });
export interface ArtifactFollowUpParams extends Schema.Schema.Type<typeof ArtifactFollowUpParams> {}

export const ArtifactFollowUpResult = MutableStruct({
	/** The question, with the follow-up last in its replies. */
	comment: ArtifactComment,
	reply: ArtifactCommentReply,
	to: ArtifactCommentTarget,
	delivery: DeliveryOutcome,
	messageId: Schema.String,
}).annotate({ identifier: "ArtifactFollowUpResult" });
export interface ArtifactFollowUpResult extends Schema.Schema.Type<typeof ArtifactFollowUpResult> {}

/**
 * An agent answers a question on an artifact (`artifact.reply`, the `artifact_reply` tool): the
 * answer is added to the comment's replies and shown under it; the artifact does not change.
 */
export const ArtifactReplyParams = MutableStruct({
	/** Captains and crew: their own captain (omit). */
	captainId: Schema.optionalKey(Schema.String),
	/** The artifact. */
	id: Schema.String,
	/** The question's comment id (from the message that asked it). */
	commentId: Schema.String,
	/** Markdown. */
	text: Schema.String,
}).annotate({ identifier: "ArtifactReplyParams" });
export interface ArtifactReplyParams extends Schema.Schema.Type<typeof ArtifactReplyParams> {}

export const ArtifactReplyResult = MutableStruct({
	comment: ArtifactComment,
	reply: ArtifactCommentReply,
}).annotate({ identifier: "ArtifactReplyResult" });
export interface ArtifactReplyResult extends Schema.Schema.Type<typeof ArtifactReplyResult> {}
