/**
 * Guided review in helmd (the design artifact `guided-review-design`, build plan item 1): the
 * branch diff with stable hunk ids, the mechanical classifier, the guide validator and the flat
 * fallback. Pure git and code, no model. The `review.*` methods and storage come on top of this.
 */

export { classifyDiff, findGeneratedByMarker, hasGeneratedMarker, REPEATED_MIN_HUNKS } from "./classify.ts";
export type { BranchDiff, DiffFile, DiffHunk, DiffLine } from "./diff.ts";
export { computeBranchDiff, parseDiff } from "./diff.ts";
export {
	buildFlatGuide,
	type GuideOptions,
	type GuideValidation,
	mechanicalGroupsByKind,
	validateGuide,
} from "./guide.ts";
export { type BranchReview, buildBranchReview, skeletonHunks, toSkeleton } from "./skeleton.ts";
export {
	applyChanges,
	defaultReviewPlugin,
	type ReviewPluginOptions,
	reviewPlugin,
	verdictAnswer,
	verdictItem,
} from "./plugin.ts";
export {
	currentReview,
	quotedLines,
	type ReviewTarget,
	resolveTarget,
	appendReply,
	reviewCommentsMessage,
	reviewFollowUpMessage,
	sendReviewComments,
	sendReviewFollowUp,
	withReplyIds,
} from "./service.ts";
export { guidePath, latestGuide, listGuides, readGuide, readState, reviewsDir, statePath } from "./store.ts";
