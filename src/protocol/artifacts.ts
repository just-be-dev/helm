/**
 * Artifacts and output files (docs/DESIGN.md "Artifacts").
 *
 * - An **artifact** is something an agent or thread publishes for the user to look at (a
 *   document, page, diagram, image), with every version kept. Stored in the agent's Drive under
 *   `artifacts/<id>/`; linked from chat as `helm://artifact/<agentId>/<id>`.
 * - An **output file** is a file a thread produced: a thread report, an artifact, or a file the
 *   thread declared (`output.add`). helmd keeps the index; nothing scans worktrees.
 */

import * as Schema from "effect/Schema";
import { ImageAttachment, ImageRef } from "./attachments.ts";
import { DeliveryOutcome } from "./model.ts";
import { ReviewComment } from "./review.ts";
import { MutableStruct } from "./schema.ts";

export const ARTIFACT_KINDS = ["markdown", "html", "svg", "mermaid", "image", "video"] as const;
export const ArtifactKind = Schema.Literals(ARTIFACT_KINDS).annotate({ identifier: "ArtifactKind" });
export type ArtifactKind = typeof ArtifactKind.Type;

/** The kinds whose version is text (a body). */
export type ArtifactTextKind = Exclude<ArtifactKind, "image" | "video">;

export function isArtifactTextKind(kind: ArtifactKind): kind is ArtifactTextKind {
	return kind !== "image" && kind !== "video";
}

/** File extension of a version's file, by kind (images: by their type; videos: `mp4`). */
export const ARTIFACT_TEXT_EXTENSIONS: Readonly<Record<ArtifactTextKind, string>> = {
	markdown: "md",
	html: "html",
	svg: "svg",
	mermaid: "mmd",
};

export const ARTIFACT_LIMITS = {
	/** UTF-8 bytes of a text kind's body. */
	maxTextBytes: 2 * 1024 * 1024,
	maxImageBytes: 10 * 1024 * 1024,
	/** Default bytes of a video version; config `artifacts.maxVideoBytes` changes it. */
	maxVideoBytes: 500 * 1024 * 1024,
	/** A video's poster image and scene manifest files. */
	maxPosterBytes: 10 * 1024 * 1024,
	maxManifestBytes: 1024 * 1024,
	maxScenes: 500,
	/** A video's transcript: segments, and characters of one segment's text. */
	maxSegments: 5000,
	maxSegmentChars: 2000,
	maxVersions: 200,
	maxTitleChars: 200,
	maxIdChars: 64,
	maxNoteChars: 500,
	/** Entries kept in an agent's output index. */
	maxOutputs: 1000,
} as const;

// ---------------------------------------------------------------- decision blocks

/**
 * Live decisions in a markdown artifact (DESIGN.md "Artifacts", Decisions): a Comark block
 * component `::decision{#id}` … `::` whose body is the question and whose ```` ```yaml [props] ````
 * block holds the options. helmd parses the blocks once at publish (`src/store/decision-blocks.ts`)
 * and keeps them on the version; the app draws each as a card. The user's answers live in
 * `drive/artifacts/<id>/decisions.json` (`src/store/artifact-decisions.ts`).
 */
export const DECISION_TYPES = ["choose", "multi", "text"] as const;
export const DecisionType = Schema.Literals(DECISION_TYPES).annotate({ identifier: "DecisionType" });
export type DecisionType = typeof DecisionType.Type;

export const DECISION_LIMITS = {
	maxBlocks: 50,
	maxOptions: 20,
	maxIdChars: 64,
	maxQuestionChars: 2000,
	maxLabelChars: 200,
	maxWhyChars: 2000,
	/** A text answer or a note. */
	maxTextChars: 8000,
} as const;

export const DecisionOption = MutableStruct({
	/** Slug, unique in the block: what the user's answer and `settled` name. */
	key: Schema.String,
	label: Schema.String,
	/** Markdown: what picking it means. */
	why: Schema.optionalKey(Schema.String),
	/** The author's recommendation (at most one in a `choose` block). */
	recommended: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DecisionOption" });
export interface DecisionOption extends Schema.Schema.Type<typeof DecisionOption> {}

export const DecisionBlock = MutableStruct({
	/** The component's `#id`: unique in the document and stable across versions (answers key on it). */
	id: Schema.String,
	/** The component's body before the props block: the question, inline Markdown. */
	question: Schema.String,
	type: DecisionType,
	/** `choose` and `multi`; empty for `text`. */
	options: Schema.mutable(Schema.Array(DecisionOption)),
	/** `text` only: the suggested answer. */
	default: Schema.optionalKey(Schema.String),
	/**
	 * Written by the author once the decision is made: the option keys taken (`choose`: one;
	 * `multi`: any), or the final answer (`text`: one string). A settled block shows as decided.
	 */
	settled: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** The document does not wait on it (not counted as open). */
	optional: Schema.optionalKey(Schema.Boolean),
	/** UTF-8 byte offset of the `::decision` line in the version's text. */
	start: Schema.Finite,
	/** UTF-8 byte offset just past the closing `::` line (its newline included). */
	end: Schema.Finite,
	/** 1-based line of the `::decision` line. */
	line: Schema.Finite,
}).annotate({ identifier: "DecisionBlock" });
export interface DecisionBlock extends Schema.Schema.Type<typeof DecisionBlock> {}

/**
 * Where a document's relative links (`[mockup](mockup.html)`) point: recorded at publish so the app
 * can open them (`artifact.resolveLink`). Links resolve against `dir` and never leave `root`.
 */
export const ARTIFACT_LINK_BASE_FROM = ["file", "cwd"] as const;
export const ArtifactLinkBase = MutableStruct({
	/** Absolute directory relative links start from. */
	dir: Schema.String,
	/** Absolute directory a resolved link must stay inside (the publisher's worktree or cwd, else `dir`). */
	root: Schema.String,
	/**
	 * `file`: published with `path`, `dir` is that file's directory (exact). `cwd`: published with
	 * `body`, `dir` is the publisher's working directory, so a link not found there is also looked
	 * for a few levels down (the document was likely written to a file in a subdirectory).
	 */
	from: Schema.Literals(ARTIFACT_LINK_BASE_FROM),
}).annotate({ identifier: "ArtifactLinkBase" });
export interface ArtifactLinkBase extends Schema.Schema.Type<typeof ArtifactLinkBase> {}

// ---------------------------------------------------------------- video

/** Where a scene comes from in the film's source (from the scene manifest). */
export const VideoSceneSource = MutableStruct({
	file: Schema.String,
	line: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "VideoSceneSource" });
export interface VideoSceneSource extends Schema.Schema.Type<typeof VideoSceneSource> {}

/** One scene of a video (the optional scene manifest, `v<n>.scenes.json`). */
export const VideoScene = MutableStruct({
	/** Stable across versions (comments name it). */
	id: Schema.String,
	name: Schema.String,
	/** Seconds from the start. */
	start: Schema.Finite,
	end: Schema.Finite,
	source: Schema.optionalKey(VideoSceneSource),
}).annotate({ identifier: "VideoScene" });
export interface VideoScene extends Schema.Schema.Type<typeof VideoScene> {}

/** What a transcript segment is: narration, a caption burned in, or other text on screen. */
export const VIDEO_SEGMENT_KINDS = ["voiceover", "caption", "on-screen"] as const;
export const VideoSegmentKind = Schema.Literals(VIDEO_SEGMENT_KINDS).annotate({ identifier: "VideoSegmentKind" });
export type VideoSegmentKind = typeof VideoSegmentKind.Type;

/**
 * One line of a video's transcript (the manifest's `transcript`, or a WebVTT/SRT cue): what is
 * said or shown from `start` to `end`. The app lists them by scene, seeks on a click and takes
 * comments and edits on them.
 */
export const VideoSegment = MutableStruct({
	/** Seconds from the start. */
	start: Schema.Finite,
	end: Schema.Finite,
	text: Schema.String,
	/** Absent: not said (the app shows it as a transcript line). */
	kind: Schema.optionalKey(VideoSegmentKind),
	/** The scene it belongs to (a manifest scene id); helmd fills it from the times when absent. */
	scene: Schema.optionalKey(Schema.String),
	/** Who says it (a WebVTT `<v Name>` voice). */
	speaker: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "VideoSegment" });
export interface VideoSegment extends Schema.Schema.Type<typeof VideoSegment> {}

/**
 * The scene manifest a maker publishes with a video (`manifest` path): `{ "scenes": [...],
 * "transcript"?: [...] }`. Both lists are flat and in film time; segments name their scene or
 * fall in one by time.
 */
export const VideoManifest = MutableStruct({
	scenes: Schema.mutable(Schema.Array(VideoScene)),
	transcript: Schema.optionalKey(Schema.mutable(Schema.Array(VideoSegment))),
}).annotate({ identifier: "VideoManifest" });
export interface VideoManifest extends Schema.Schema.Type<typeof VideoManifest> {}

/**
 * A video version's facts: what ffprobe read (absent without ffprobe or when it failed), the
 * poster (given, or made with ffmpeg), and the scenes of a valid manifest.
 */
export const ArtifactVideoInfo = MutableStruct({
	durationSeconds: Schema.optionalKey(Schema.Finite),
	fps: Schema.optionalKey(Schema.Finite),
	width: Schema.optionalKey(Schema.Finite),
	height: Schema.optionalKey(Schema.Finite),
	/** ffprobe's codec name of the video stream (`h264`). */
	codec: Schema.optionalKey(Schema.String),
	/** File name of the poster next to the version (`v2.poster.jpg`). */
	poster: Schema.optionalKey(Schema.String),
	/** File name of the scene manifest next to the version (`v2.scenes.json`). */
	manifest: Schema.optionalKey(Schema.String),
	scenes: Schema.optionalKey(Schema.mutable(Schema.Array(VideoScene))),
	/** The transcript (manifest `transcript` or a WebVTT/SRT sidecar), by start time. */
	transcript: Schema.optionalKey(Schema.mutable(Schema.Array(VideoSegment))),
}).annotate({ identifier: "ArtifactVideoInfo" });
export interface ArtifactVideoInfo extends Schema.Schema.Type<typeof ArtifactVideoInfo> {}

/** A box on the frame, normalised 0–1 from the top-left. */
export const VideoRegion = MutableStruct({
	x: Schema.Finite,
	y: Schema.Finite,
	w: Schema.Finite,
	h: Schema.Finite,
}).annotate({ identifier: "VideoRegion" });
export interface VideoRegion extends Schema.Schema.Type<typeof VideoRegion> {}

/** A point on the frame (a pin), normalised 0–1 from the top-left. */
export const VideoPoint = MutableStruct({
	x: Schema.Finite,
	y: Schema.Finite,
}).annotate({ identifier: "VideoPoint" });
export interface VideoPoint extends Schema.Schema.Type<typeof VideoPoint> {}

/** A span of the video, in seconds. */
export const VideoRange = MutableStruct({
	start: Schema.Finite,
	end: Schema.Finite,
}).annotate({ identifier: "VideoRange" });
export interface VideoRange extends Schema.Schema.Type<typeof VideoRange> {}

/**
 * A comment on transcript text, or an edit of it: the segment (an index into the version's
 * `video.transcript`), the words quoted, and for an edit the new text. The mark's `range` is the
 * segments' time span and its `scene` theirs.
 */
export const VideoTranscriptMark = MutableStruct({
	/** Index of the first segment in the version's transcript. */
	segment: Schema.Finite,
	/** A selection over several segments: the index of the last. */
	last: Schema.optionalKey(Schema.Finite),
	/** The words commented on (inside the segments' text); an edit: the segment's whole text. */
	quote: Schema.String,
	/** An edit: the segment's new text. A queued change request: the agent re-renders the video. */
	edit: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "VideoTranscriptMark" });
export interface VideoTranscriptMark extends Schema.Schema.Type<typeof VideoTranscriptMark> {}

/** Where a comment on a video points: a point in time, a region on its frame, or a range. */
export const ArtifactVideoMark = MutableStruct({
	/** Seconds from the start (a range: its start). */
	t: Schema.Finite,
	/** 0-based frame at `t`. */
	frame: Schema.Finite,
	/** A pin on the frame (a click, where a region is a dragged box). */
	point: Schema.optionalKey(VideoPoint),
	region: Schema.optionalKey(VideoRegion),
	range: Schema.optionalKey(VideoRange),
	/** The manifest scene at `t`. */
	scene: Schema.optionalKey(Schema.String),
	/** The frame as an image (region drawn on), stored with the attachments. */
	snapshot: Schema.optionalKey(ImageRef),
	/** A comment on (or an edit of) the transcript; `range` is its segments' span. */
	transcript: Schema.optionalKey(VideoTranscriptMark),
}).annotate({ identifier: "ArtifactVideoMark" });
export interface ArtifactVideoMark extends Schema.Schema.Type<typeof ArtifactVideoMark> {}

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
	/** Markdown versions with `::decision` components: the parsed blocks, in document order. */
	decisions: Schema.optionalKey(Schema.mutable(Schema.Array(DecisionBlock))),
	/** Published with `decisionsNeedYou: false`: the open decisions add no needs-you item. */
	decisionsNeedYou: Schema.optionalKey(Schema.Boolean),
	/** Markdown versions: the base of the document's relative links. Absent before helmd recorded one. */
	linkBase: Schema.optionalKey(ArtifactLinkBase),
	/** Video versions: probe facts, poster and scenes. */
	video: Schema.optionalKey(ArtifactVideoInfo),
}).annotate({ identifier: "ArtifactVersion" });
export interface ArtifactVersion extends Schema.Schema.Type<typeof ArtifactVersion> {}

export const Artifact = MutableStruct({
	/** Slug, unique per agent. */
	id: Schema.String,
	agentId: Schema.String,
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

/** `helm://artifact/<agentId>/<id>`, with `?v=<n>` for one version. */
export function artifactLink(agentId: string, id: string, version?: number): string {
	const base = `${ARTIFACT_LINK_PREFIX}${agentId}/${id}`;
	return version === undefined ? base : `${base}?v=${version}`;
}

export const ArtifactLinkTarget = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
	version: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ArtifactLinkTarget" });
export interface ArtifactLinkTarget extends Schema.Schema.Type<typeof ArtifactLinkTarget> {}

/** The target of an artifact link, or undefined for anything else. */
export function parseArtifactLink(link: string): ArtifactLinkTarget | undefined {
	if (!link.startsWith(ARTIFACT_LINK_PREFIX)) return undefined;
	const [path = "", query = ""] = link.slice(ARTIFACT_LINK_PREFIX.length).split("?", 2);
	const [agentId, id, ...rest] = path.split("/");
	if (!agentId || !id || rest.length > 0 || !isArtifactId(id)) return undefined;
	const v = /^v=(\d+)$/.exec(query)?.[1];
	return v ? { agentId, id, version: Number(v) } : { agentId, id };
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
	/** CLI only; agents and threads publish into their own agent. */
	agentId: Schema.optionalKey(Schema.String),
	/** The publishing thread. Agents and threads: their own (omit). CLI: optional, default the agent's thread. */
	threadId: Schema.optionalKey(Schema.String),
	/** Omit for a new artifact; an existing id adds a version. */
	id: Schema.optionalKey(Schema.String),
	title: Schema.String,
	kind: ArtifactKind,
	/** The text (markdown, HTML, SVG, mermaid). One of `body` and `path`. */
	body: Schema.optionalKey(Schema.String),
	/** An absolute path of a file to copy (an image, an mp4, or a large text file). */
	path: Schema.optionalKey(Schema.String),
	note: Schema.optionalKey(Schema.String),
	/** Video only: an absolute path of a poster image (else helmd makes one with ffmpeg). */
	poster: Schema.optionalKey(Schema.String),
	/**
	 * Video only: an absolute path of a JSON scene manifest (`VideoManifest`), or the manifest's JSON
	 * itself (a value starting with `{`); a bad one is ignored with a warning.
	 */
	manifest: Schema.optionalKey(Schema.String),
	/**
	 * Video only: an absolute path of a WebVTT (`.vtt`) or SRT (`.srt`) file, the transcript when the
	 * manifest has none (cues with a `<v Name>` voice are voiceover, others captions).
	 */
	transcript: Schema.optionalKey(Schema.String),
	/** Default true: open `::decision` blocks put one needs-you item for the document in the digest. */
	decisionsNeedYou: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ArtifactPublishParams" });

/** What a publish found in the version's `::decision` blocks. */
export const DecisionSummary = MutableStruct({
	total: Schema.Finite,
	/** Not optional, not settled, and without a sent answer that still fits. */
	open: Schema.Finite,
	settled: Schema.Finite,
	/** Things to check that did not stop the publish (a settled pick unlike the user's, a lost id). */
	warnings: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "DecisionSummary" });
export interface DecisionSummary extends Schema.Schema.Type<typeof DecisionSummary> {}
export interface ArtifactPublishParams extends Schema.Schema.Type<typeof ArtifactPublishParams> {}

export const ArtifactPublishResult = MutableStruct({
	artifact: Artifact,
	version: ArtifactVersion,
	/** `helm://artifact/<agentId>/<id>`: put it in a message as a Markdown link. */
	link: Schema.String,
	/** Markdown versions with `::decision` blocks. */
	decisions: Schema.optionalKey(DecisionSummary),
	/** Things that did not stop the publish (a video's bad manifest, no ffprobe). */
	warnings: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ArtifactPublishResult" });
export interface ArtifactPublishResult extends Schema.Schema.Type<typeof ArtifactPublishResult> {}

export const ArtifactListParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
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
	agentId: Schema.optionalKey(Schema.String),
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

/**
 * A relative link in a markdown artifact (`mockup.html`, `./shots/`, `docs/a.md#part`), resolved
 * to a file or folder next to the document the publisher wrote. Never a scheme (`file:`, `http:`)
 * or an absolute path; never outside the base's root (`..`, symlinks); the target must exist.
 * Versions without a recorded base use the publishing thread's cwd and worktree.
 */
export const ArtifactResolveLinkParams = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
	/** Default the latest. */
	version: Schema.optionalKey(Schema.Finite),
	/** The link's destination as written in the document. */
	href: Schema.String,
}).annotate({ identifier: "ArtifactResolveLinkParams" });
export interface ArtifactResolveLinkParams extends Schema.Schema.Type<typeof ArtifactResolveLinkParams> {}

export const ArtifactResolveLinkResult = MutableStruct({
	/** Absolute path, symlinks resolved. */
	path: Schema.String,
	kind: Schema.Literals(["file", "dir"]),
}).annotate({ identifier: "ArtifactResolveLinkResult" });
export interface ArtifactResolveLinkResult extends Schema.Schema.Type<typeof ArtifactResolveLinkResult> {}

export const OutputAddParams = MutableStruct({
	/** Agents and threads: their own thread (omit). */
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
	agentId: Schema.optionalKey(Schema.String),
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
	/** Characters of a reply's proposed change (and of the note the user adds on accepting it). */
	maxProposalChars: 4000,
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

/** A point on an image artifact, in the image's own pixels from the top-left. */
export const ImagePoint = MutableStruct({
	x: Schema.Finite,
	y: Schema.Finite,
}).annotate({ identifier: "ImagePoint" });
export interface ImagePoint extends Schema.Schema.Type<typeof ImagePoint> {}

/** A box on an image artifact, in the image's own pixels from the top-left. */
export const ImageRegion = MutableStruct({
	x: Schema.Finite,
	y: Schema.Finite,
	w: Schema.Finite,
	h: Schema.Finite,
}).annotate({ identifier: "ImageRegion" });
export interface ImageRegion extends Schema.Schema.Type<typeof ImageRegion> {}

/**
 * Where a comment on an image points: a point (a pin) or a region, in the version's own pixels,
 * with the image's size so the agent can place it without opening the file. No point and no
 * region: the whole image.
 */
export const ArtifactImageMark = MutableStruct({
	/** The image's size in pixels. */
	width: Schema.Finite,
	height: Schema.Finite,
	point: Schema.optionalKey(ImagePoint),
	region: Schema.optionalKey(ImageRegion),
	/** The region (or the surroundings of the point, the point ringed) as an image, stored with the attachments. */
	crop: Schema.optionalKey(ImageRef),
}).annotate({ identifier: "ArtifactImageMark" });
export interface ArtifactImageMark extends Schema.Schema.Type<typeof ArtifactImageMark> {}

export const ArtifactCommentTarget = MutableStruct({
	/** The thread the comments went to. */
	threadId: Schema.String,
	agentId: Schema.String,
	/** Sent to the agent instead of the publishing thread, which was archived or gone. */
	fallbackFrom: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactCommentTarget" });
export interface ArtifactCommentTarget extends Schema.Schema.Type<typeof ArtifactCommentTarget> {}

export const DECISION_ANSWER_STATES = ["draft", "sent"] as const;
export const DecisionAnswerState = Schema.Literals(DECISION_ANSWER_STATES).annotate({
	identifier: "DecisionAnswerState",
});
export type DecisionAnswerState = typeof DecisionAnswerState.Type;

/** What the user answered before a change, for "changed (was: …)". */
export const DecisionPrevious = MutableStruct({
	picks: Schema.mutable(Schema.Array(Schema.String)),
	text: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "DecisionPrevious" });
export interface DecisionPrevious extends Schema.Schema.Type<typeof DecisionPrevious> {}

/**
 * The user's answer to one `::decision` block (one per block id, the latest), in
 * `decisions.json`. A draft until sent with the comments (one Send); a sent answer can still be
 * changed (a draft again, `previous` the sent one, re-sent marked changed).
 */
export const DecisionAnswer = MutableStruct({
	blockId: Schema.String,
	/** The version it was answered (or last changed) on. */
	version: Schema.Finite,
	/** Option keys picked (`choose`: at most one); empty for `text` and "Other…". */
	picks: Schema.mutable(Schema.Array(Schema.String)),
	/** `text`: the answer; `choose`/`multi`: the user's note (or their own answer, with no pick). */
	text: Schema.optionalKey(Schema.String),
	state: DecisionAnswerState,
	answeredAt: Schema.String,
	sentAt: Schema.optionalKey(Schema.String),
	sentTo: Schema.optionalKey(ArtifactCommentTarget),
	/** A draft that changes a sent answer: the answer as last sent. */
	previous: Schema.optionalKey(DecisionPrevious),
	/** Sent as a change of an earlier sent answer. */
	changed: Schema.optionalKey(Schema.Boolean),
	/**
	 * In replies only (never stored): the latest version no longer fits the answer (the block is
	 * gone, its type changed, or a picked key is no longer an option). It counts as open and asks
	 * the user to confirm again.
	 */
	stale: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "DecisionAnswer" });
export interface DecisionAnswer extends Schema.Schema.Type<typeof DecisionAnswer> {}

/**
 * The user cancelled the plan (`artifact.cancelDecisions`): the open decisions of `version` are
 * dropped. Its cards show "Plan cancelled" and take no answers; a later version with open
 * decisions opens them again (the record only applies while `version` is the latest).
 */
export const DecisionsCancelled = MutableStruct({
	/** The version whose decisions were cancelled. */
	version: Schema.Finite,
	at: Schema.String,
	/** The user's reason, as they wrote it. */
	reason: Schema.optionalKey(Schema.String),
	/** The blocks that were open then, in document order. */
	blockIds: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "DecisionsCancelled" });
export interface DecisionsCancelled extends Schema.Schema.Type<typeof DecisionsCancelled> {}

/** `drive/artifacts/<id>/decisions.json`: the user's answers, and whether they cancelled the plan. */
export const DecisionsFile = MutableStruct({
	answers: Schema.mutable(Schema.Array(DecisionAnswer)),
	cancelled: Schema.optionalKey(DecisionsCancelled),
}).annotate({ identifier: "DecisionsFile" });
export interface DecisionsFile extends Schema.Schema.Type<typeof DecisionsFile> {}

/** The author of a reply that the user wrote (a follow-up); otherwise a thread id. */
export const ARTIFACT_REPLY_USER = "user";

/**
 * What became of a reply's proposed change. Absent: open (the app offers Accept and Dismiss).
 * `accepted`: it became a draft comment (`ArtifactReplyProposal.commentId`), sent with the next
 * Send; `dismissed`: the user turned it down.
 */
export const ARTIFACT_PROPOSAL_STATES = ["accepted", "dismissed"] as const;
export const ArtifactProposalState = Schema.Literals(ARTIFACT_PROPOSAL_STATES).annotate({
	identifier: "ArtifactProposalState",
});
export type ArtifactProposalState = typeof ArtifactProposalState.Type;

/**
 * A change an agent proposes in its answer to a question (`artifact_reply`'s `proposal`): the
 * user accepts it (it becomes a revision comment on the question's passage, in the drafts) or
 * dismisses it, in one click (`artifact.resolveProposal`).
 */
export const ArtifactReplyProposal = MutableStruct({
	/** Markdown: the change, as one short paragraph or a list. */
	text: Schema.String,
	/** Absent: open. */
	state: Schema.optionalKey(ArtifactProposalState),
	/** `accepted`: the id of the comment it became. */
	commentId: Schema.optionalKey(Schema.String),
	/** When it was accepted or dismissed. */
	resolvedAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactReplyProposal" });
export interface ArtifactReplyProposal extends Schema.Schema.Type<typeof ArtifactReplyProposal> {}

/** A comment made by accepting a proposed change: the question and the reply that proposed it. */
export const ArtifactCommentSource = MutableStruct({
	/** The question's comment id. */
	commentId: Schema.String,
	/** The reply (on that question) whose proposal it is. */
	replyId: Schema.String,
}).annotate({ identifier: "ArtifactCommentSource" });
export interface ArtifactCommentSource extends Schema.Schema.Type<typeof ArtifactCommentSource> {}

/** One message of a question's side thread: an agent's answer or the user's follow-up. */
export const ArtifactCommentReply = MutableStruct({
	/** Unique within the comment. */
	id: Schema.String,
	/** `"user"` for a follow-up, else the id of the thread that answered. */
	author: Schema.String,
	/** Markdown. */
	text: Schema.String,
	at: Schema.String,
	/** A follow-up: where it was sent (the thread that answers, or the agent). */
	sentTo: Schema.optionalKey(ArtifactCommentTarget),
	/** An agent's answer: the change it proposes (absent in older files and most answers). */
	proposal: Schema.optionalKey(ArtifactReplyProposal),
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
	/** A comment made by accepting a proposed change (`artifact.resolveProposal`): where from. */
	proposedIn: Schema.optionalKey(ArtifactCommentSource),
	/** A comment on a video: the time, frame and optional region, range and scene it points at. */
	video: Schema.optionalKey(ArtifactVideoMark),
	/** A comment on an image: the point or region it points at, in image pixels. */
	image: Schema.optionalKey(ArtifactImageMark),
	/** Made on a `::decision` card: the block's id, in the comment's version. Not an answer to it. */
	decision: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactComment" });
export interface ArtifactComment extends Schema.Schema.Type<typeof ArtifactComment> {}

export const ArtifactCommentsParams = MutableStruct({
	agentId: Schema.String,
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
	agentId: Schema.String,
	id: Schema.String,
	/** A new comment, or a draft's new text (same `id`); helmd sets the times. */
	comment: MutableStruct({
		id: Schema.String,
		version: Schema.Finite,
		anchor: Schema.optionalKey(ArtifactCommentAnchor),
		text: Schema.String,
		/** Default `comment`; a draft's kind may change until it is sent. */
		kind: Schema.optionalKey(ArtifactCommentKind),
		/** Asked on a `::decision` card: the block's id, in `version`. */
		decision: Schema.optionalKey(Schema.String),
		/** Video artifacts: where the comment points; `snapshot` inline (base64) or a stored image's id. */
		video: Schema.optionalKey(
			MutableStruct({
				t: Schema.Finite,
				frame: Schema.Finite,
				point: Schema.optionalKey(VideoPoint),
				region: Schema.optionalKey(VideoRegion),
				range: Schema.optionalKey(VideoRange),
				scene: Schema.optionalKey(Schema.String),
				snapshot: Schema.optionalKey(ImageAttachment),
				transcript: Schema.optionalKey(VideoTranscriptMark),
			}),
		),
		/** Image artifacts: where the comment points, in image pixels; `crop` inline (base64) or a stored image's id. */
		image: Schema.optionalKey(
			MutableStruct({
				width: Schema.Finite,
				height: Schema.Finite,
				point: Schema.optionalKey(ImagePoint),
				region: Schema.optionalKey(ImageRegion),
				crop: Schema.optionalKey(ImageAttachment),
			}),
		),
	}),
}).annotate({ identifier: "ArtifactSaveCommentParams" });
export interface ArtifactSaveCommentParams extends Schema.Schema.Type<typeof ArtifactSaveCommentParams> {}

export const ArtifactSaveCommentResult = MutableStruct({
	comment: ArtifactComment,
}).annotate({ identifier: "ArtifactSaveCommentResult" });
export interface ArtifactSaveCommentResult extends Schema.Schema.Type<typeof ArtifactSaveCommentResult> {}

export const ArtifactDeleteCommentParams = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
	commentId: Schema.String,
}).annotate({ identifier: "ArtifactDeleteCommentParams" });
export interface ArtifactDeleteCommentParams extends Schema.Schema.Type<typeof ArtifactDeleteCommentParams> {}

export const ArtifactDeleteCommentResult = MutableStruct({
	deleted: Schema.Boolean,
}).annotate({ identifier: "ArtifactDeleteCommentResult" });
export interface ArtifactDeleteCommentResult extends Schema.Schema.Type<typeof ArtifactDeleteCommentResult> {}

export const ArtifactSendCommentsParams = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
	/** Default every draft. */
	commentIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/**
	 * Send the draft decisions too, in the same message (DESIGN.md "Artifacts", Decisions).
	 * Default: true when `commentIds` is absent (a "Send all"), false when it names comments.
	 */
	includeDecisions: Schema.optionalKey(Schema.Boolean),
	/**
	 * A review target (guided review): `id` is then a thread id, and the drafts are that thread's
	 * review comments (`review.setState`), sent to the thread with the code they point at.
	 * Decisions do not apply.
	 */
	review: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ArtifactSendCommentsParams" });
export interface ArtifactSendCommentsParams extends Schema.Schema.Type<typeof ArtifactSendCommentsParams> {}

export const ArtifactSendCommentsResult = MutableStruct({
	/** The comments sent, now marked sent. */
	sent: Schema.mutable(Schema.Array(ArtifactComment)),
	/** The decisions sent with them, now marked sent. */
	decisions: Schema.optionalKey(Schema.mutable(Schema.Array(DecisionAnswer))),
	/** With `review`: the review comments sent, now marked sent (`sent` is then empty). */
	reviewSent: Schema.optionalKey(Schema.mutable(Schema.Array(ReviewComment))),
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
	agentId: Schema.String,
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
	/** Agents and threads: their own agent (omit). */
	agentId: Schema.optionalKey(Schema.String),
	/** The artifact. */
	id: Schema.String,
	/** The question's comment id (from the message that asked it). */
	commentId: Schema.String,
	/** Markdown. */
	text: Schema.String,
	/**
	 * A change the answer proposes (markdown, one short paragraph or a list), shown under the
	 * answer with Accept and Dismiss: accepting makes it a comment on the question's passage.
	 */
	proposal: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactReplyParams" });
export interface ArtifactReplyParams extends Schema.Schema.Type<typeof ArtifactReplyParams> {}

export const ArtifactReplyResult = MutableStruct({
	comment: ArtifactComment,
	reply: ArtifactCommentReply,
}).annotate({ identifier: "ArtifactReplyResult" });
export interface ArtifactReplyResult extends Schema.Schema.Type<typeof ArtifactReplyResult> {}

export const ARTIFACT_PROPOSAL_ACTIONS = ["accept", "dismiss"] as const;

/**
 * The user accepts or dismisses the change an answer proposes (`artifact.resolveProposal`).
 * Accept adds a draft revision comment on the question's version and passage, written as the
 * user's (the proposal, or `text` when they edited it, then `note`), sent with the next Send like
 * any draft. Deleting that draft before it is sent opens the proposal again.
 */
export const ArtifactResolveProposalParams = MutableStruct({
	agentId: Schema.String,
	/** The artifact. */
	id: Schema.String,
	/** The question's comment id. */
	commentId: Schema.String,
	/** The reply whose proposal it is. */
	replyId: Schema.String,
	action: Schema.Literals(ARTIFACT_PROPOSAL_ACTIONS),
	/** Accept: the proposal as the user edited it (default the proposal as written). */
	text: Schema.optionalKey(Schema.String),
	/** Accept: the user's note, added after the proposal. */
	note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactResolveProposalParams" });
export interface ArtifactResolveProposalParams extends Schema.Schema.Type<typeof ArtifactResolveProposalParams> {}

export const ArtifactResolveProposalResult = MutableStruct({
	/** The question, its reply's proposal now accepted or dismissed. */
	comment: ArtifactComment,
	/** Accept: the draft comment it became. */
	draft: Schema.optionalKey(ArtifactComment),
}).annotate({ identifier: "ArtifactResolveProposalResult" });
export interface ArtifactResolveProposalResult extends Schema.Schema.Type<typeof ArtifactResolveProposalResult> {}

// ---------------------------------------------------------------- decisions (the user's answers)

export const ArtifactDecisionsParams = MutableStruct({
	/** Agents and threads: their own agent (omit). */
	agentId: Schema.optionalKey(Schema.String),
	/** The artifact. */
	id: Schema.String,
}).annotate({ identifier: "ArtifactDecisionsParams" });
export interface ArtifactDecisionsParams extends Schema.Schema.Type<typeof ArtifactDecisionsParams> {}

export const ArtifactDecisionsResult = MutableStruct({
	/** The latest version, whose blocks these are. */
	version: Schema.Finite,
	blocks: Schema.mutable(Schema.Array(DecisionBlock)),
	/** Every answer (one per block id), `stale` set against the latest version. */
	answers: Schema.mutable(Schema.Array(DecisionAnswer)),
	/**
	 * Ids of the latest version's open blocks, in document order (see `DecisionSummary.open`);
	 * none while the plan is cancelled.
	 */
	open: Schema.mutable(Schema.Array(Schema.String)),
	/** The user cancelled the latest version's decisions (`artifact.cancelDecisions`). */
	cancelled: Schema.optionalKey(DecisionsCancelled),
}).annotate({ identifier: "ArtifactDecisionsResult" });
export interface ArtifactDecisionsResult extends Schema.Schema.Type<typeof ArtifactDecisionsResult> {}

export const ArtifactDecideParams = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
	/** The version shown; it must be the latest (older versions are read-only). */
	version: Schema.Finite,
	blockId: Schema.String,
	/** Option keys (`choose`: at most one; `text`: none). */
	picks: Schema.mutable(Schema.Array(Schema.String)),
	/** `text`: the answer; else an optional note. */
	text: Schema.optionalKey(Schema.String),
	/** Take the draft back (a changed sent answer goes back to what was sent). */
	clear: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ArtifactDecideParams" });
export interface ArtifactDecideParams extends Schema.Schema.Type<typeof ArtifactDecideParams> {}

export const ArtifactDecideResult = MutableStruct({
	/** The block's answer now; absent after `clear` took back a draft that was never sent. */
	answer: Schema.optionalKey(DecisionAnswer),
}).annotate({ identifier: "ArtifactDecideResult" });
export interface ArtifactDecideResult extends Schema.Schema.Type<typeof ArtifactDecideResult> {}

/**
 * The user cancels the plan (`artifact.cancelDecisions`, DESIGN.md "Artifacts", Decisions): the
 * latest version's open decisions are cancelled, their unsent drafts discarded, the doc's
 * needs-you item dropped, and the publisher told once not to act on them.
 */
export const ArtifactCancelDecisionsParams = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
	/** The version shown; it must be the latest (omit: the latest, e.g. from the needs-you item). */
	version: Schema.optionalKey(Schema.Finite),
	/** Why, in the user's words; sent to the publisher. */
	reason: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ArtifactCancelDecisionsParams" });
export interface ArtifactCancelDecisionsParams extends Schema.Schema.Type<typeof ArtifactCancelDecisionsParams> {}

export const ArtifactCancelDecisionsResult = MutableStruct({
	cancelled: DecisionsCancelled,
	/** Blocks whose unsent drafts were discarded. */
	discarded: Schema.mutable(Schema.Array(Schema.String)),
	to: ArtifactCommentTarget,
	delivery: DeliveryOutcome,
	messageId: Schema.String,
}).annotate({ identifier: "ArtifactCancelDecisionsResult" });
export interface ArtifactCancelDecisionsResult extends Schema.Schema.Type<typeof ArtifactCancelDecisionsResult> {}

/**
 * Undo a cancel (`artifact.reopenDecisions`): the latest version's decisions are open again, the
 * needs-you item comes back, and the publisher is told once.
 */
export const ArtifactReopenDecisionsParams = MutableStruct({
	agentId: Schema.String,
	id: Schema.String,
}).annotate({ identifier: "ArtifactReopenDecisionsParams" });
export interface ArtifactReopenDecisionsParams extends Schema.Schema.Type<typeof ArtifactReopenDecisionsParams> {}

export const ArtifactReopenDecisionsResult = MutableStruct({
	/** Ids of the open blocks now. */
	open: Schema.mutable(Schema.Array(Schema.String)),
	to: ArtifactCommentTarget,
	delivery: DeliveryOutcome,
	messageId: Schema.String,
}).annotate({ identifier: "ArtifactReopenDecisionsResult" });
export interface ArtifactReopenDecisionsResult extends Schema.Schema.Type<typeof ArtifactReopenDecisionsResult> {}
