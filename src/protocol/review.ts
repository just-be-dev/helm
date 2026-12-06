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
 * Hunk ids are `<path>#<hash>`: `hash` is 8 hex digits of the SHA-1 of the hunk's change (the
 * path, the old path of a rename, and its removed and added lines, not line numbers or context),
 * so an id survives commits that do not touch that hunk. A second identical change in the same
 * file gets `.2`, then `.3`. Changes without text (pure renames, binary files, mode changes) get
 * one file-level hunk with the same scheme.
 */

import * as Schema from "effect/Schema";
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

/** A hunk in a guide group, with the author's optional note shown above it. */
export const ReviewHunkRef = MutableStruct({
	id: Schema.String,
	note: Schema.optionalKey(Schema.String),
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
}).annotate({ identifier: "ReviewGuide" });
export interface ReviewGuide extends Schema.Schema.Type<typeof ReviewGuide> {}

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

/** Excerpt size per skeleton hunk. */
export const REVIEW_EXCERPT = { lines: 6, chars: 160 } as const;

/** Where a comment points: a group, a hunk, or lines of a hunk (new-side line numbers). */
export const ReviewAnchor = MutableStruct({
	groupId: Schema.optionalKey(Schema.String),
	hunkId: Schema.optionalKey(Schema.String),
	startLine: Schema.optionalKey(Schema.Finite),
	endLine: Schema.optionalKey(Schema.Finite),
	/** Which side the line numbers count on; `new` when absent. */
	side: Schema.optionalKey(Schema.Literals(["old", "new"])),
}).annotate({ identifier: "ReviewAnchor" });
export interface ReviewAnchor extends Schema.Schema.Type<typeof ReviewAnchor> {}

export const ReviewComment = MutableStruct({
	id: Schema.String,
	anchor: ReviewAnchor,
	text: Schema.String,
	/** ISO 8601. */
	createdAt: Schema.String,
	/** When it was sent to the thread (drafts have none). */
	sentAt: Schema.optionalKey(Schema.String),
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
}).annotate({ identifier: "ReviewVerdict" });
export interface ReviewVerdict extends Schema.Schema.Type<typeof ReviewVerdict> {}

/** The user's progress on a review (`review.json`), written by helmd only. */
export const ReviewState = MutableStruct({
	version: Schema.Finite,
	threadId: Schema.String,
	/** The head the marks were made against. */
	head: Schema.String,
	reviewedGroups: Schema.mutable(Schema.Array(Schema.String)),
	reviewedHunks: Schema.mutable(Schema.Array(Schema.String)),
	comments: Schema.mutable(Schema.Array(ReviewComment)),
	verdict: Schema.optionalKey(ReviewVerdict),
	/** ISO 8601. */
	updatedAt: Schema.String,
}).annotate({ identifier: "ReviewState" });
export interface ReviewState extends Schema.Schema.Type<typeof ReviewState> {}
