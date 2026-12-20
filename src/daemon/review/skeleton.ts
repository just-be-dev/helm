/** The review skeleton: the branch diff, classified, without hunk text (what `review_skeleton` returns). */

import {
	REVIEW_EXCERPT,
	REVIEW_VERSION,
	type MechanicalKind,
	type ReviewCallGraph,
	type ReviewFile,
	type ReviewHunk,
	type ReviewSkeleton,
} from "../../protocol/review.ts";
import { computeCallGraph } from "./callgraph.ts";
import { classifyDiff, findGeneratedByMarker } from "./classify.ts";
import { type BranchDiff, computeBranchDiff, type DiffHunk, hunkStats } from "./diff.ts";

/** A computed review: the diff with hunk text (for serving), the classifier's tags, the skeleton. */
export interface BranchReview {
	diff: BranchDiff;
	/** Hunk id → kind, mechanical hunks only. */
	kinds: Map<string, MechanicalKind>;
	skeleton: ReviewSkeleton;
	/** The diff's call graph (TypeScript and Rust); absent when there is none or it failed. */
	callGraph?: ReviewCallGraph;
}

/**
 * Compute the review of `branch` against `baseRef` in `repo` (git only, no model); against
 * `base` (a commit sha) instead of the merge-base when given.
 */
export async function buildBranchReview(
	repo: string,
	baseRef: string,
	branch: string,
	base?: string,
): Promise<BranchReview> {
	const diff = await computeBranchDiff(repo, baseRef, branch, base);
	const markers = await findGeneratedByMarker(repo, diff);
	const kinds = classifyDiff(diff, markers);
	const callGraph = await computeCallGraph(repo, diff, kinds).catch(() => undefined);
	return { diff, kinds, skeleton: toSkeleton(diff, kinds), ...(callGraph ? { callGraph } : {}) };
}

function excerpt(hunk: DiffHunk): string[] {
	const out: string[] = [];
	for (const line of hunk.lines) {
		if (line.kind === " ") continue;
		if (out.length >= REVIEW_EXCERPT.lines) break;
		const text = `${line.kind}${line.text}`;
		out.push(text.length > REVIEW_EXCERPT.chars ? `${text.slice(0, REVIEW_EXCERPT.chars - 1)}\u2026` : text);
	}
	return out;
}

/** The protocol shape of a diff and its classification. */
export function toSkeleton(diff: BranchDiff, kinds: Map<string, MechanicalKind>): ReviewSkeleton {
	const totals = { files: diff.files.length, hunks: 0, added: 0, removed: 0, mechanical: 0 };
	const files: ReviewFile[] = diff.files.map((file) => {
		let fileAdded = 0;
		let fileRemoved = 0;
		const hunks: ReviewHunk[] = file.hunks.map((hunk) => {
			const { added, removed } = hunkStats(hunk);
			fileAdded += added;
			fileRemoved += removed;
			const kind = kinds.get(hunk.id);
			if (kind) totals.mechanical++;
			return {
				id: hunk.id,
				path: hunk.path,
				...(hunk.header !== undefined ? { header: hunk.header } : {}),
				oldStart: hunk.oldStart,
				oldLines: hunk.oldLines,
				newStart: hunk.newStart,
				newLines: hunk.newLines,
				added,
				removed,
				excerpt: excerpt(hunk),
				...(kind ? { mechanical: kind } : {}),
			};
		});
		totals.hunks += hunks.length;
		totals.added += fileAdded;
		totals.removed += fileRemoved;
		return {
			path: file.path,
			...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
			status: file.status,
			...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
			...(file.binary ? { binary: true } : {}),
			added: fileAdded,
			removed: fileRemoved,
			hunks,
		};
	});
	return {
		version: REVIEW_VERSION,
		baseRef: diff.baseRef,
		branch: diff.branch,
		base: diff.base,
		head: diff.head,
		commits: diff.commits,
		files,
		totals,
	};
}

/** Every hunk of a skeleton by id. */
export function skeletonHunks(skeleton: ReviewSkeleton): Map<string, ReviewHunk> {
	const out = new Map<string, ReviewHunk>();
	for (const file of skeleton.files) for (const hunk of file.hunks) out.set(hunk.id, hunk);
	return out;
}
