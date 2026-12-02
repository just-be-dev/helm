/**
 * Artifacts and output files (docs/DESIGN.md "Artifacts").
 *
 * - An **artifact** is something a captain or crew thread publishes for the user to look at (a
 *   document, page, diagram, image), with every version kept. Stored in the captain's Drive under
 *   `artifacts/<id>/`; linked from chat as `helm://artifact/<captainId>/<id>`.
 * - An **output file** is a file a thread produced: a crew report, an artifact, or a file the
 *   thread declared (`output.add`). helmd keeps the index; nothing scans worktrees.
 */

import type { DeliveryOutcome } from "./model.ts";

export const ARTIFACT_KINDS = ["markdown", "html", "svg", "mermaid", "image"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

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

export interface ArtifactVersion {
	/** 1, 2, … */
	version: number;
	/** The thread that published this version. */
	threadId: string;
	title: string;
	kind: ArtifactKind;
	/** File name inside the artifact's directory (`v2.md`). */
	file: string;
	bytes: number;
	mimeType: string;
	createdAt: string;
	/** What changed, from the publisher. */
	note?: string;
	/**
	 * HTML versions, in `artifact.list`/`artifact.get` replies only (never stored in
	 * artifact.json): the absolute path of the page's rendered preview (a PNG next to the version,
	 * `v2.preview.png`) once helmd made one. Absent while it is being made or when it failed.
	 */
	preview?: string;
	/** HTML versions, in replies only: helmd could not render a preview (it does not retry). */
	previewFailed?: boolean;
}

export interface Artifact {
	/** Slug, unique per captain. */
	id: string;
	captainId: string;
	/** The thread that published the first version. */
	threadId: string;
	/** Latest version's title and kind. */
	title: string;
	kind: ArtifactKind;
	/** Latest version number. */
	version: number;
	createdAt: string;
	updatedAt: string;
	/** Oldest first. */
	versions: ArtifactVersion[];
}

export const OUTPUT_KINDS = ["report", "artifact", "file"] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

export interface OutputFile {
	/** Absolute path. For an artifact: its latest version's file. */
	path: string;
	threadId: string;
	kind: OutputKind;
	title?: string;
	/** `kind: "artifact"` only. */
	artifactId?: string;
	/** `kind: "artifact"` only: the latest version. */
	version?: number;
	time: string;
	/** Set by `output.list` at the call. */
	bytes?: number;
	/** Set by `output.list`: the file is gone. */
	missing?: boolean;
}

export const ARTIFACT_LINK_PREFIX = "helm://artifact/";

/** `helm://artifact/<captainId>/<id>`, with `?v=<n>` for one version. */
export function artifactLink(captainId: string, id: string, version?: number): string {
	const base = `${ARTIFACT_LINK_PREFIX}${captainId}/${id}`;
	return version === undefined ? base : `${base}?v=${version}`;
}

export interface ArtifactLinkTarget {
	captainId: string;
	id: string;
	version?: number;
}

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

export interface ArtifactPublishParams {
	/** CLI only; captains and crew publish into their own captain. */
	captainId?: string;
	/** The publishing thread. Captains and crew: their own (omit). CLI: optional, default the captain's thread. */
	threadId?: string;
	/** Omit for a new artifact; an existing id adds a version. */
	id?: string;
	title: string;
	kind: ArtifactKind;
	/** The text (markdown, HTML, SVG, mermaid). One of `body` and `path`. */
	body?: string;
	/** An absolute path of a file to copy (an image, or a large text file). */
	path?: string;
	note?: string;
}

export interface ArtifactPublishResult {
	artifact: Artifact;
	version: ArtifactVersion;
	/** `helm://artifact/<captainId>/<id>`: put it in a message as a Markdown link. */
	link: string;
}

export interface ArtifactListParams {
	captainId?: string;
	/** Only artifacts this thread published a version of. */
	threadId?: string;
}

export interface ArtifactListResult {
	/** Newest change first. */
	artifacts: Artifact[];
}

export interface ArtifactGetParams {
	captainId?: string;
	id: string;
	/** Default the latest. */
	version?: number;
}

export interface ArtifactGetResult {
	artifact: Artifact;
	version: ArtifactVersion;
	/** Absolute path of the version's file. */
	path: string;
	/** The body, for text kinds. */
	text?: string;
}

export interface OutputAddParams {
	/** Captains and crew: their own thread (omit). */
	threadId?: string;
	/** Absolute path of an existing regular file. */
	path: string;
	title?: string;
}

export interface OutputAddResult {
	file: OutputFile;
}

export interface OutputListParams {
	captainId?: string;
	threadId?: string;
}

export interface OutputListResult {
	/** Newest first. */
	files: OutputFile[];
}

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
} as const;

/**
 * Where a comment's passage is in the version's markdown source, so the agent (and the app,
 * after the text moved) can find it again: the exact source text, a little of the text around
 * it, and its offset.
 */
export interface ArtifactCommentAnchor {
	/** The passage's markdown source, exactly as it is in the version's text. */
	quote: string;
	/** Source text just before the passage (up to a few dozen characters). */
	prefix: string;
	/** Source text just after the passage. */
	suffix: string;
	/** UTF-8 byte offset of `quote` in the version's text. */
	start: number;
	/** 1-based line of the passage's first character. */
	line: number;
	/** The headings the passage is under, outermost first (`["Design", "Storage"]`). */
	headings?: string[];
	/** The passage as the panel drew it (no markup), for display. */
	text?: string;
}

export interface ArtifactCommentTarget {
	/** The thread the comments went to. */
	threadId: string;
	captainId: string;
	/** Sent to the captain instead of the publishing thread, which was archived or gone. */
	fallbackFrom?: string;
}

export interface ArtifactComment {
	/** Unique within the artifact (`[A-Za-z0-9_-]`, at most 64); the app makes it. */
	id: string;
	/** The version the comment was made on. */
	version: number;
	/** None: a note on the whole document. */
	anchor?: ArtifactCommentAnchor;
	text: string;
	createdAt: string;
	updatedAt: string;
	/** Set when sent; a sent comment can no longer be edited. */
	sentAt?: string;
	sentTo?: ArtifactCommentTarget;
}

export interface ArtifactCommentsParams {
	captainId: string;
	/** The artifact. */
	id: string;
}

export interface ArtifactCommentsResult {
	/** Oldest first. */
	comments: ArtifactComment[];
}

export interface ArtifactSaveCommentParams {
	captainId: string;
	id: string;
	/** A new comment, or a draft's new text (same `id`); helmd sets the times. */
	comment: { id: string; version: number; anchor?: ArtifactCommentAnchor; text: string };
}

export interface ArtifactSaveCommentResult {
	comment: ArtifactComment;
}

export interface ArtifactDeleteCommentParams {
	captainId: string;
	id: string;
	commentId: string;
}

export interface ArtifactDeleteCommentResult {
	deleted: boolean;
}

export interface ArtifactSendCommentsParams {
	captainId: string;
	id: string;
	/** Default every draft. */
	commentIds?: string[];
}

export interface ArtifactSendCommentsResult {
	/** The comments sent, now marked sent. */
	sent: ArtifactComment[];
	to: ArtifactCommentTarget;
	delivery: DeliveryOutcome;
	messageId: string;
}
