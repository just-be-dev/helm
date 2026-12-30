/**
 * Guided review (the design artifact `guided-review-design`): the branch a thread worked on is
 * reviewed as a whole (`merge-base(base, branch)..branch`), in an order and grouping the author
 * thread writes, over hunks helmd computes from git.
 *
 * Three shapes cross process boundaries:
 * - `ReviewSkeleton`: what helmd computes, no model: every changed file and hunk with its stable
 *   id, a short excerpt and the mechanical classifier's tag. The thread gets it from
 *   `review_skeleton`, so it never invents ids.
 * - `ReviewGuide`: the story (groups ordered by review leverage, risk, why, overview), stored as
 *   `drive/reviews/<threadId>/<headSha>/guide.json`. It references hunk ids only; the diff is
 *   served from git. `source: "flat"` is helmd's fallback when there is no valid author guide.
 * - `ReviewState`: the user's progress next to it (`review.json`): reviewed marks, comments, the
 *   verdict.
 *
 * Versions: every author guide the thread submits for a new head is a new version of the review
 * (`ReviewGuide.revision`, 1-based; a resubmit for the same head replaces that version). Old
 * guides stay stored, so `review.get` can serve any version (`head`) with its own diff, and the
 * app can show "v2 of 3" and offer a newer version without moving the reader to it. Group ids are
 * the author's and differ between versions, so group marks name the version they were made on
 * (`ReviewState.guideHead`) and helmd carries them to another version only for groups with the
 * same hunks. Comments and the verdict name their version too.
 *
 * Hunk ids are `<path>#<hash>`: `hash` is 8 hex digits of the SHA-1 of the hunk's change (the
 * path, the old path of a rename, and its removed and added lines, not line numbers or context),
 * so an id survives commits that do not touch that hunk. A second identical change in the same
 * file gets `.2`, then `.3`. Changes without text (pure renames, binary files, mode changes) get
 * one file-level hunk with the same scheme.
 */

import * as Schema from "effect/Schema";
import { ImageAttachment, ImagePoint, ImageRef, ImageRegion } from "./attachments.ts";
import { DeliveryOutcome } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/** Guide and state format version. */
export const REVIEW_VERSION = 1;

/** Why the classifier calls a hunk mechanical (off the main review path). */
export const MechanicalKind = Schema.Literals([
	"generated",
	"lockfile",
	"snapshot",
	"rename",
	"whitespace",
	"docs",
	"repeated",
]).annotate({ identifier: "MechanicalKind" });
export type MechanicalKind = typeof MechanicalKind.Type;

export const MECHANICAL_KINDS: readonly MechanicalKind[] = [
	"generated",
	"lockfile",
	"snapshot",
	"rename",
	"whitespace",
	"docs",
	"repeated",
];

/** How a file changed on the branch (git's name-status letters, spelled out). */
export const ReviewFileStatus = Schema.Literals([
	"added",
	"modified",
	"deleted",
	"renamed",
	"copied",
	"typechange",
]).annotate({ identifier: "ReviewFileStatus" });
export type ReviewFileStatus = typeof ReviewFileStatus.Type;

/** One hunk of the branch diff, as the skeleton lists it (no full text). */
export const ReviewHunk = MutableStruct({
	/** `<path>#<hash>` (see the module doc). */
	id: Schema.String,
	path: Schema.String,
	/** `@@ -a,b +c,d @@ context` line; absent for a file-level hunk (rename, binary, mode change). */
	header: Schema.optionalKey(Schema.String),
	/** First old and new line numbers and line counts (0 for a file-level hunk). */
	oldStart: Schema.Finite,
	oldLines: Schema.Finite,
	newStart: Schema.Finite,
	newLines: Schema.Finite,
	/** Lines added and removed. */
	added: Schema.Finite,
	removed: Schema.Finite,
	/** The first changed lines with their `+`/`-` marks, shortened (see `REVIEW_EXCERPT`). */
	excerpt: Schema.mutable(Schema.Array(Schema.String)),
	/** Set when the classifier calls it mechanical; absent means it needs judgment. */
	mechanical: Schema.optionalKey(MechanicalKind),
}).annotate({ identifier: "ReviewHunk" });
export interface ReviewHunk extends Schema.Schema.Type<typeof ReviewHunk> {}

/** One changed file. */
export const ReviewFile = MutableStruct({
	path: Schema.String,
	/** The path on the base, for renames and copies. */
	oldPath: Schema.optionalKey(Schema.String),
	status: ReviewFileStatus,
	/** Rename/copy similarity in percent. */
	similarity: Schema.optionalKey(Schema.Finite),
	binary: Schema.optionalKey(Schema.Boolean),
	added: Schema.Finite,
	removed: Schema.Finite,
	hunks: Schema.mutable(Schema.Array(ReviewHunk)),
}).annotate({ identifier: "ReviewFile" });
export interface ReviewFile extends Schema.Schema.Type<typeof ReviewFile> {}

/** The deterministic part of a review: the whole branch diff against its base, classified. */
export const ReviewSkeleton = MutableStruct({
	version: Schema.Finite,
	/** The base ref and branch as named (`WorktreeInfo.baseBranch`, `.branch`). */
	baseRef: Schema.String,
	branch: Schema.String,
	/** `merge-base(baseRef, branch)` and the branch head, full shas. */
	base: Schema.String,
	head: Schema.String,
	/** Commits on the branch since the base (a footnote; never drives navigation). */
	commits: Schema.Finite,
	files: Schema.mutable(Schema.Array(ReviewFile)),
	totals: MutableStruct({
		files: Schema.Finite,
		hunks: Schema.Finite,
		added: Schema.Finite,
		removed: Schema.Finite,
		/** Hunks the classifier tagged mechanical. */
		mechanical: Schema.Finite,
	}).annotate({ identifier: "ReviewTotals" }),
}).annotate({ identifier: "ReviewSkeleton" });
export interface ReviewSkeleton extends Schema.Schema.Type<typeof ReviewSkeleton> {}

/**
 * Where a guide's `[[path#symbol]]` (or `[[path]]`) ref lands (helmd resolves the refs in its
 * prose and `callstack` blocks when the guide is submitted): the hunk, and the function's lines in it.
 */
export const ReviewSymbolRef = MutableStruct({
	hunk: Schema.String,
	/** The function's first and last line (1-based): new-side numbers, old-side when `removed`. */
	line: Schema.optionalKey(Schema.Finite),
	endLine: Schema.optionalKey(Schema.Finite),
	/** The function is gone at the head (its lines are the base's). */
	removed: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ReviewSymbolRef" });
export interface ReviewSymbolRef extends Schema.Schema.Type<typeof ReviewSymbolRef> {}

/** An author's note on one line of a hunk, drawn as a row under that diff line. */
export const ReviewLineNote = MutableStruct({
	/** A new-side line number inside the hunk. */
	line: Schema.Finite,
	/** Markdown. */
	text: Schema.String,
}).annotate({ identifier: "ReviewLineNote" });
export interface ReviewLineNote extends Schema.Schema.Type<typeof ReviewLineNote> {}

/** A hunk in a guide group, with the author's optional note shown above it and notes on its lines. */
export const ReviewHunkRef = MutableStruct({
	id: Schema.String,
	note: Schema.optionalKey(Schema.String),
	notes: Schema.optionalKey(Schema.mutable(Schema.Array(ReviewLineNote))),
}).annotate({ identifier: "ReviewHunkRef" });
export interface ReviewHunkRef extends Schema.Schema.Type<typeof ReviewHunkRef> {}

export const ReviewAttention = Schema.Literals(["judgment", "skim"]).annotate({ identifier: "ReviewAttention" });
export type ReviewAttention = typeof ReviewAttention.Type;

export const ReviewRisk = Schema.Literals(["high", "medium", "low"]).annotate({ identifier: "ReviewRisk" });
export type ReviewRisk = typeof ReviewRisk.Type;

/** One group on the main review path, in `groups[]` order. */
export const ReviewGroup = MutableStruct({
	id: Schema.String,
	title: Schema.String,
	/** One sentence. */
	summary: Schema.String,
	attention: ReviewAttention,
	risk: ReviewRisk,
	/** Markdown: the reason for the risk. */
	why: Schema.String,
	hunks: Schema.mutable(Schema.Array(ReviewHunkRef)),
}).annotate({ identifier: "ReviewGroup" });
export interface ReviewGroup extends Schema.Schema.Type<typeof ReviewGroup> {}

/** Mechanical hunks off the main path, summarized, with a few to spot-check. */
export const ReviewMechanicalGroup = MutableStruct({
	id: Schema.String,
	/** e.g. "341 files: identical rename". */
	reason: Schema.String,
	kind: MechanicalKind,
	hunks: Schema.mutable(Schema.Array(Schema.String)),
	/** Hunk ids from `hunks` shown by default. */
	sample: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ReviewMechanicalGroup" });
export interface ReviewMechanicalGroup extends Schema.Schema.Type<typeof ReviewMechanicalGroup> {}

export const ReviewGuideSource = Schema.Literals(["author", "flat"]).annotate({ identifier: "ReviewGuideSource" });
export type ReviewGuideSource = typeof ReviewGuideSource.Type;

/** What the author thread submits (`review_guide`); helmd validates it into a `ReviewGuide`. */
export const ReviewGuideSubmission = MutableStruct({
	title: Schema.String,
	/** Markdown: what was asked, what changed, what behaves differently, what to check. */
	overview: Schema.String,
	groups: Schema.mutable(Schema.Array(ReviewGroup)),
	/** Optional: mechanical hunks the author leaves out are grouped by kind automatically. */
	mechanical: Schema.optionalKey(Schema.mutable(Schema.Array(ReviewMechanicalGroup))),
	/** Checks the author ran and their results. */
	checks: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ReviewGuideSubmission" });
export interface ReviewGuideSubmission extends Schema.Schema.Type<typeof ReviewGuideSubmission> {}

/** A validated guide (`guide.json`), keyed by thread and head sha. */
export const ReviewGuide = MutableStruct({
	version: Schema.Finite,
	threadId: Schema.String,
	/** Merge-base and head shas the hunk ids were computed against. */
	base: Schema.String,
	head: Schema.String,
	/** `author`: written by the thread; `flat`: helmd's fallback, grouped by directory. */
	source: ReviewGuideSource,
	title: Schema.String,
	overview: Schema.String,
	groups: Schema.mutable(Schema.Array(ReviewGroup)),
	mechanical: Schema.mutable(Schema.Array(ReviewMechanicalGroup)),
	checks: Schema.mutable(Schema.Array(Schema.String)),
	/** ISO 8601. */
	createdAt: Schema.String,
	/**
	 * The version: 1 for the thread's first author guide, then one more per new head. Absent on
	 * a flat guide and on guides stored before versioning (helmd numbers those by `createdAt`).
	 */
	revision: Schema.optionalKey(Schema.Finite),
	/** `path#symbol` or `path` (as written between `[[ ]]` in prose or a callstack block) → where it lands; resolved refs only. */
	refs: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(ReviewSymbolRef))),
	/**
	 * The images of its `:::gallery` blocks: each `src` as written → the file name helmd copied it
	 * to at submit, in the version's `assets/` dir (`drive/reviews/<threadId>/<head>/assets/`).
	 */
	assets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}).annotate({ identifier: "ReviewGuide" });
export interface ReviewGuide extends Schema.Schema.Type<typeof ReviewGuide> {}

/** One version of a review: an author guide, without its groups. */
export const ReviewVersion = MutableStruct({
	revision: Schema.Finite,
	/** The branch head the guide was written for (pass it as `head` to `review.get`). */
	head: Schema.String,
	title: Schema.String,
	/** ISO 8601. */
	createdAt: Schema.String,
}).annotate({ identifier: "ReviewVersion" });
export interface ReviewVersion extends Schema.Schema.Type<typeof ReviewVersion> {}

/** Group id helmd gives the hunks an author guide leaves out. */
export const UNASSIGNED_GROUP_ID = "unassigned";

/** Limits on an author guide (the fallback and the Unassigned group are exempt). */
export const REVIEW_LIMITS = {
	groups: 8,
	hunksPerGroup: 14,
	title: 120,
	overview: 1500,
	summary: 300,
	why: 600,
	note: 300,
	reason: 200,
	sample: 5,
	checks: 20,
	check: 300,
} as const;

/**
 * Text limits for a guide submitted as a file (`review.submitGuide` with `path`): a file is not
 * re-sent on every retry, so its prose may be longer. The review panel scrolls the overview and
 * wraps notes, so these stay readable; structure limits (groups, hunks) are the same.
 */
export const REVIEW_FILE_LIMITS = {
	...REVIEW_LIMITS,
	overview: 6000,
	summary: 400,
	why: 1500,
	note: 800,
} as const;

/**
 * `:::gallery side-by-side` blocks (before/after screenshots): images per block, per guide, and
 * the largest image file helmd copies (bytes). `none` as an item's src is a missing side (a
 * scene new on the branch has no before).
 */
export const REVIEW_GALLERY_LIMITS = { items: 4, images: 16, bytes: 10 * 1024 * 1024 } as const;
export const REVIEW_GALLERY_NONE = "none";
/** Where `mise run review:capture` writes, in the worktree; a gallery src resolves against it first. */
export const REVIEW_ASSET_DIR = ".review-assets";

/** The largest guide file helmd reads (bytes). */
export const REVIEW_GUIDE_FILE_MAX = 256 * 1024;

/** Excerpt size per skeleton hunk. */
export const REVIEW_EXCERPT = { lines: 6, chars: 160 } as const;

/**
 * A place on one of the guide's gallery pictures: a point, a region, or neither (the whole picture),
 * in the picture's own pixels, as on an image artifact. `asset` is the picture's stored file, named by
 * its content hash, so a mark never moves to a later version's picture unless it is the same picture.
 */
export const ReviewImageMark = MutableStruct({
	/** The picture as the guide writes it (a key of `ReviewGuide.assets`). */
	src: Schema.String,
	/** Its file name among the version's assets (`<content hash>.<ext>`). */
	asset: Schema.String,
	/** Its caption in the guide ("Before: …"); helmd fills it in. */
	caption: Schema.optionalKey(Schema.String),
	/** The picture's size in pixels. */
	width: Schema.Finite,
	height: Schema.Finite,
	point: Schema.optionalKey(ImagePoint),
	region: Schema.optionalKey(ImageRegion),
}).annotate({ identifier: "ReviewImageMark" });
export interface ReviewImageMark extends Schema.Schema.Type<typeof ReviewImageMark> {}

/**
 * Where a comment points: a group, a hunk, lines of a hunk (new-side line numbers), or a place on a
 * gallery picture (`image`, with the group whose why shows it; without one, the overview's).
 */
export const ReviewAnchor = MutableStruct({
	groupId: Schema.optionalKey(Schema.String),
	hunkId: Schema.optionalKey(Schema.String),
	startLine: Schema.optionalKey(Schema.Finite),
	endLine: Schema.optionalKey(Schema.Finite),
	/** Which side the line numbers count on; `new` when absent. */
	side: Schema.optionalKey(Schema.Literals(["old", "new"])),
	image: Schema.optionalKey(ReviewImageMark),
}).annotate({ identifier: "ReviewAnchor" });
export interface ReviewAnchor extends Schema.Schema.Type<typeof ReviewAnchor> {}

/** The author of a review reply that the user wrote (a follow-up); otherwise a thread id. */
export const REVIEW_REPLY_USER = "user";

/**
 * One turn of a review comment's conversation, after the comment itself: the thread's answer
 * (`review.reply`, the thread's `review_reply` tool) or the user's follow-up (`review.followUp`).
 * Older files hold answers only, without `id` and `author`: read them as `r<n>` by the thread.
 */
export const ReviewCommentReply = MutableStruct({
	/** `r1`, `r2`, … in order; absent in older files (then `r<position>`). */
	id: Schema.optionalKey(Schema.String),
	/** `"user"` for a follow-up, else the id of the thread that answered (absent: the thread). */
	author: Schema.optionalKey(Schema.String),
	/** Markdown. */
	text: Schema.String,
	/** ISO 8601. */
	createdAt: Schema.String,
	/** The guide head (version) the user was on when it was written; absent before versioning. */
	guideHead: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewCommentReply" });
export interface ReviewCommentReply extends Schema.Schema.Type<typeof ReviewCommentReply> {}

export const ReviewComment = MutableStruct({
	id: Schema.String,
	anchor: ReviewAnchor,
	text: Schema.String,
	/** ISO 8601. */
	createdAt: Schema.String,
	/** When it was sent to the thread (drafts have none). */
	sentAt: Schema.optionalKey(Schema.String),
	/** Sent on its own as a question (`review.ask`), not with a verdict; the review stays open. */
	asked: Schema.optionalKey(Schema.Boolean),
	/** The conversation after the comment, oldest first: the thread's answers and the user's follow-ups. */
	replies: Schema.optionalKey(Schema.mutable(Schema.Array(ReviewCommentReply))),
	/** The guide head (version) it was written on; absent before versioning. */
	guideHead: Schema.optionalKey(Schema.String),
	/**
	 * The user folded its conversation to one line in the review (`review.setState` `collapse`).
	 * A new reply clears it, so the thread's answer is not missed.
	 */
	collapsed: Schema.optionalKey(Schema.Boolean),
	/** What `anchor.image` points at (the region, or the point ringed), stored with the attachments. */
	crop: Schema.optionalKey(ImageRef),
}).annotate({ identifier: "ReviewComment" });
export interface ReviewComment extends Schema.Schema.Type<typeof ReviewComment> {}

export const ReviewVerdictKind = Schema.Literals(["approved", "changes_requested"]).annotate({
	identifier: "ReviewVerdictKind",
});
export type ReviewVerdictKind = typeof ReviewVerdictKind.Type;

export const ReviewVerdict = MutableStruct({
	kind: ReviewVerdictKind,
	/** ISO 8601. */
	at: Schema.String,
	/** Approved while high-risk groups were unreviewed (the soft gate's "Approve anyway"). */
	overrode: Schema.optionalKey(Schema.Boolean),
	/** The guide head (version) it was given on; absent before versioning. */
	guideHead: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewVerdict" });
export interface ReviewVerdict extends Schema.Schema.Type<typeof ReviewVerdict> {}

/** The user's progress on a review (`review.json`), written by helmd only. */
export const ReviewState = MutableStruct({
	version: Schema.Finite,
	threadId: Schema.String,
	/** The head the marks were made against. */
	head: Schema.String,
	/**
	 * The guide head (version) whose group ids `reviewedGroups` names. Absent before versioning:
	 * then the marks are read as made on whatever guide is served.
	 */
	guideHead: Schema.optionalKey(Schema.String),
	reviewedGroups: Schema.mutable(Schema.Array(Schema.String)),
	reviewedHunks: Schema.mutable(Schema.Array(Schema.String)),
	comments: Schema.mutable(Schema.Array(ReviewComment)),
	verdict: Schema.optionalKey(ReviewVerdict),
	/**
	 * The draft general comment on the whole review (like a review summary body): sent with the
	 * next verdict or "Send comments", above the line comments, then cleared.
	 */
	summary: Schema.optionalKey(Schema.String),
	/** The images of that draft general comment; sent and cleared with it. They count as a comment without words. */
	summaryImages: Schema.optionalKey(Schema.mutable(Schema.Array(ImageRef))),
	/** ISO 8601. */
	updatedAt: Schema.String,
}).annotate({ identifier: "ReviewState" });
export interface ReviewState extends Schema.Schema.Type<typeof ReviewState> {}

// ------------------------------------------------------------------ methods (`review.*`)

/** The link that opens a thread's review in the app (on needs-you items, in chat). */
export const REVIEW_LINK_PREFIX = "helm://review/";
export function reviewLink(threadId: string): string {
	return `${REVIEW_LINK_PREFIX}${threadId}`;
}

/** A hunk's text, served from git (never stored): `lines` carry their ` `/`+`/`-` mark. */
export const ReviewHunkText = MutableStruct({
	id: Schema.String,
	path: Schema.String,
	header: Schema.optionalKey(Schema.String),
	oldStart: Schema.Finite,
	newStart: Schema.Finite,
	lines: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ReviewHunkText" });
export interface ReviewHunkText extends Schema.Schema.Type<typeof ReviewHunkText> {}

/** The served guide was written for an older head: "guide is for abc123, branch is now def456". */
export const ReviewStale = MutableStruct({
	guideHead: Schema.String,
	head: Schema.String,
}).annotate({ identifier: "ReviewStale" });
export interface ReviewStale extends Schema.Schema.Type<typeof ReviewStale> {}

/**
 * Which thread's review. `threadId` may be omitted by a thread (its own). An agent and a thread
 * reach only their own agent's threads; `agentId`, when given, must be the thread's agent.
 */
export const ReviewGetParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
	/** Hunk ids whose text to include in `hunks` (the app loads them per group). */
	hunks: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/**
	 * A version to serve (a `ReviewVersion.head`): its guide, and the diff, skeleton and hunks at
	 * that commit. Default: the guide served for the branch as it is now.
	 */
	head: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewGetParams" });
export interface ReviewGetParams extends Schema.Schema.Type<typeof ReviewGetParams> {}

export const ReviewGetResult = MutableStruct({
	agentId: Schema.String,
	threadId: Schema.String,
	/** The branch (now, or at the version asked for): its base ref and name, merge-base and head shas. */
	baseRef: Schema.String,
	branch: Schema.String,
	base: Schema.String,
	head: Schema.String,
	/**
	 * The author guide for `head`; else the newest author guide of an older head (then `stale`
	 * is set); else helmd's flat guide for `head` (`source: "flat"`, not stored).
	 */
	guide: ReviewGuide,
	stale: Schema.optionalKey(ReviewStale),
	/**
	 * True when the branch is already merged into `baseRef`: the diff is then against `base`, the
	 * base its guide was written against or the fork point, not the (empty) merge-base.
	 */
	merged: Schema.optionalKey(Schema.Boolean),
	/** Every version (author guide) of this review, oldest first; the last is the newest. */
	versions: Schema.optionalKey(Schema.mutable(Schema.Array(ReviewVersion))),
	/** The current diff's files and hunks (stats, headers, excerpts, mechanical tags). */
	skeleton: ReviewSkeleton,
	state: ReviewState,
	/** The text of the hunks asked for in `hunks` that exist at `head`, in the order asked. */
	hunks: Schema.optionalKey(Schema.mutable(Schema.Array(ReviewHunkText))),
	/** The link that opens this review (`helm://review/<threadId>`). */
	link: Schema.String,
	/** The guide's gallery images on this machine: each `src` as written → the file's absolute path. */
	assets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}).annotate({ identifier: "ReviewGetResult" });
export interface ReviewGetResult extends Schema.Schema.Type<typeof ReviewGetResult> {}

export const ReviewSkeletonParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewSkeletonParams" });
export interface ReviewSkeletonParams extends Schema.Schema.Type<typeof ReviewSkeletonParams> {}

export const ReviewSkeletonResult = MutableStruct({
	threadId: Schema.String,
	skeleton: ReviewSkeleton,
}).annotate({ identifier: "ReviewSkeletonResult" });
export interface ReviewSkeletonResult extends Schema.Schema.Type<typeof ReviewSkeletonResult> {}

/** A thread submits the guide for its own branch (the CLI may name a thread). */
export const ReviewSubmitGuideParams = MutableStruct({
	threadId: Schema.optionalKey(Schema.String),
	/** The head the guide was written against (the skeleton's); refused when the branch moved since. */
	head: Schema.optionalKey(Schema.String),
	/**
	 * A `ReviewGuideSubmission`. Typed loosely on purpose: helmd validates it against the real
	 * diff and returns every problem in `errors`, so the thread can fix them in one retry.
	 * Give `guide` or `path`, not both.
	 */
	guide: Schema.optionalKey(Schema.Unknown),
	/**
	 * Instead of `guide`: an absolute path (or one relative to the thread's worktree) to a guide
	 * file helmd reads, JSON (a `ReviewGuideSubmission`, optionally with `head`) or Markdown
	 * (the format in `src/daemon/review/guide-file.ts`). Allows the longer `REVIEW_FILE_LIMITS`.
	 */
	path: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewSubmitGuideParams" });
export interface ReviewSubmitGuideParams extends Schema.Schema.Type<typeof ReviewSubmitGuideParams> {}

export const ReviewSubmitGuideResult = MutableStruct({
	/** Stored as `drive/reviews/<threadId>/<head>/guide.json`. False: see `errors`. */
	accepted: Schema.Boolean,
	threadId: Schema.String,
	head: Schema.String,
	guide: Schema.optionalKey(ReviewGuide),
	errors: Schema.mutable(Schema.Array(Schema.String)),
	warnings: Schema.mutable(Schema.Array(Schema.String)),
	link: Schema.String,
}).annotate({ identifier: "ReviewSubmitGuideResult" });
export interface ReviewSubmitGuideResult extends Schema.Schema.Type<typeof ReviewSubmitGuideResult> {}

export const ReviewStateParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
	/** The version the reader is on: group marks are carried to its guide. */
	head: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewStateParams" });
export interface ReviewStateParams extends Schema.Schema.Type<typeof ReviewStateParams> {}

export const ReviewStateResult = MutableStruct({
	state: ReviewState,
}).annotate({ identifier: "ReviewStateResult" });
export interface ReviewStateResult extends Schema.Schema.Type<typeof ReviewStateResult> {}

export const ReviewMarks = MutableStruct({
	groups: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	hunks: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ReviewMarks" });
export interface ReviewMarks extends Schema.Schema.Type<typeof ReviewMarks> {}

/** A draft comment: new, or a draft's new text (same `id`). Sent comments cannot change. */
export const ReviewCommentDraft = MutableStruct({
	/** `[A-Za-z0-9_-]`, at most 64; the app makes it. */
	id: Schema.String,
	anchor: ReviewAnchor,
	text: Schema.String,
	/** What `anchor.image` points at, as an image (kept from the first save when a draft's text changes). */
	crop: Schema.optionalKey(ImageAttachment),
}).annotate({ identifier: "ReviewCommentDraft" });
export interface ReviewCommentDraft extends Schema.Schema.Type<typeof ReviewCommentDraft> {}

/**
 * The user's changes to a review, applied in this order: marks, comment edits, then the verdict.
 *
 * The verdict answers the agent's needs-you item for the review (`itemId`, else its open item
 * linked to `helm://review/<threadId>`, else its open item about the thread with an "Approve"
 * option) through `needsYou.answer`; the agent merges after an Approve as before. "changes_requested"
 * first sends the draft comments to the thread (`artifact.sendComments` with `review: true`).
 * Approving while high-risk groups are unreviewed is held back (see `gate`) unless `override`.
 */
export const ReviewSetStateParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.String,
	reviewed: Schema.optionalKey(ReviewMarks),
	unreviewed: Schema.optionalKey(ReviewMarks),
	comment: Schema.optionalKey(ReviewCommentDraft),
	/** A draft comment's id. */
	deleteComment: Schema.optionalKey(Schema.String),
	/** The draft general comment on the whole review (`ReviewState.summary`); "" clears it. */
	summary: Schema.optionalKey(Schema.String),
	/** All the images of that draft (`ReviewState.summaryImages`), new ones inline; [] clears them. */
	summaryImages: Schema.optionalKey(Schema.mutable(Schema.Array(ImageAttachment))),
	/** Fold or unfold a comment's conversation (`ReviewComment.collapsed`); allowed on any version. */
	collapse: Schema.optionalKey(
		MutableStruct({
			commentId: Schema.String,
			collapsed: Schema.Boolean,
		}).annotate({ identifier: "ReviewCollapse" }),
	),
	verdict: Schema.optionalKey(ReviewVerdictKind),
	/** "Approve anyway": approve with high-risk groups unreviewed. */
	override: Schema.optionalKey(Schema.Boolean),
	/** The needs-you item the verdict answers (default: found as above). */
	itemId: Schema.optionalKey(Schema.String),
	/**
	 * The version the user is on (a `ReviewVersion.head`): marks, comments and the verdict are
	 * checked against and recorded for its guide. Default: the guide served for the branch now.
	 */
	head: Schema.optionalKey(Schema.String),
	/**
	 * With an `approved` verdict: the commit whose diff the user had on screen. When the item it
	 * answers offers a merge of that commit, helmd merges it (`NeedsYouAnswerParams.mergeCommit`).
	 */
	mergeCommit: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewSetStateParams" });
export interface ReviewSetStateParams extends Schema.Schema.Type<typeof ReviewSetStateParams> {}

/** The thread answers a sent review comment (a question, usually); `threadId` omitted means "mine". */
export const ReviewReplyParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
	/** The comment's id, from the message that carried it. */
	commentId: Schema.String,
	/** Markdown. */
	text: Schema.String,
}).annotate({ identifier: "ReviewReplyParams" });
export interface ReviewReplyParams extends Schema.Schema.Type<typeof ReviewReplyParams> {}

export const ReviewReplyResult = MutableStruct({
	threadId: Schema.String,
	comment: ReviewComment,
	link: Schema.String,
}).annotate({ identifier: "ReviewReplyResult" });
export interface ReviewReplyResult extends Schema.Schema.Type<typeof ReviewReplyResult> {}

/**
 * The user's follow-up on a sent review comment (`review.followUp`): added to its replies and
 * sent at once to the thread, with the place, the comment and the exchange so far quoted. Refused
 * when the thread is archived or gone (nobody would answer).
 */
export const ReviewFollowUpParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.String,
	commentId: Schema.String,
	/** Markdown. */
	text: Schema.String,
	/** The guide head (version) the user follows up from; default: the version they are on. */
	guideHead: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewFollowUpParams" });
export interface ReviewFollowUpParams extends Schema.Schema.Type<typeof ReviewFollowUpParams> {}

export const ReviewFollowUpResult = MutableStruct({
	threadId: Schema.String,
	/** The comment, with the follow-up last in its replies. */
	comment: ReviewComment,
	reply: ReviewCommentReply,
	delivery: DeliveryOutcome,
	messageId: Schema.String,
	link: Schema.String,
}).annotate({ identifier: "ReviewFollowUpResult" });
export interface ReviewFollowUpResult extends Schema.Schema.Type<typeof ReviewFollowUpResult> {}

/**
 * The user asks the thread a question on the review now (`review.ask`), without a verdict: the
 * comment (new, or a draft with the same `id`) is stored as sent with `asked`, and delivered at
 * once with the place quoted; the thread answers with `review.reply`. Refused when the thread is
 * archived or gone (nobody would answer) and on an older version.
 */
export const ReviewAskParams = MutableStruct({
	agentId: Schema.optionalKey(Schema.String),
	threadId: Schema.String,
	comment: ReviewCommentDraft,
	/** The version the user is on (a `ReviewVersion.head`); default: the latest. */
	head: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ReviewAskParams" });
export interface ReviewAskParams extends Schema.Schema.Type<typeof ReviewAskParams> {}

export const ReviewAskResult = MutableStruct({
	threadId: Schema.String,
	/** The comment as stored: sent, `asked`, no replies yet. */
	comment: ReviewComment,
	delivery: DeliveryOutcome,
	messageId: Schema.String,
	link: Schema.String,
}).annotate({ identifier: "ReviewAskResult" });
export interface ReviewAskResult extends Schema.Schema.Type<typeof ReviewAskResult> {}

export const ReviewSetStateResult = MutableStruct({
	state: ReviewState,
	/** Approve was held back (nothing recorded): these high-risk groups are unreviewed. */
	gate: Schema.optionalKey(
		MutableStruct({
			unreviewedHighRisk: Schema.mutable(Schema.Array(Schema.String)),
		}).annotate({ identifier: "ReviewGate" }),
	),
	/** The needs-you item the verdict answered; absent when the agent had none open. */
	answered: Schema.optionalKey(
		MutableStruct({
			agentId: Schema.String,
			itemId: Schema.String,
			messageId: Schema.String,
		}).annotate({ identifier: "ReviewAnswered" }),
	),
	/** Draft comments sent to the thread with "changes_requested". */
	sent: Schema.optionalKey(
		MutableStruct({
			count: Schema.Finite,
			messageId: Schema.String,
		}).annotate({ identifier: "ReviewSent" }),
	),
	/**
	 * No needs-you item was open and no drafts went with it: the verdict was sent to this thread
	 * instead (the author thread, or the agent's own thread when the author is archived).
	 */
	notified: Schema.optionalKey(
		MutableStruct({
			threadId: Schema.String,
		}).annotate({ identifier: "ReviewNotified" }),
	),
}).annotate({ identifier: "ReviewSetStateResult" });
export interface ReviewSetStateResult extends Schema.Schema.Type<typeof ReviewSetStateResult> {}
