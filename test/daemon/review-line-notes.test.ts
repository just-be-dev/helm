import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarkdownGuide } from "../../src/daemon/review/guide-file.ts";
import { validateGuide } from "../../src/daemon/review/guide.ts";
import type { ReviewHunk, ReviewSkeleton } from "../../src/protocol/review.ts";

function hunk(id: string, newStart: number, newLines: number): ReviewHunk {
	return {
		id,
		path: "src/a.ts",
		oldStart: newStart,
		oldLines: 1,
		newStart,
		newLines,
		added: 1,
		removed: 1,
		excerpt: [],
	};
}

/** `src/a.ts` with a hunk on new lines 10–14 and a pure deletion. */
function skeleton(): ReviewSkeleton {
	const hunks = [hunk("src/a.ts#00000001", 10, 5), hunk("src/a.ts#00000002", 30, 0)];
	return {
		version: 1,
		baseRef: "main",
		branch: "b",
		base: "base",
		head: "head",
		commits: 1,
		files: [{ path: "src/a.ts", status: "modified", added: 2, removed: 2, hunks }],
		totals: { files: 1, hunks: 2, added: 2, removed: 2, mechanical: 0 },
	};
}

test("line notes inside the hunk stay; the others are dropped with a warning", () => {
	const r = validateGuide(
		skeleton(),
		{
			title: "T",
			overview: "O",
			groups: [
				{
					id: "g1",
					title: "G",
					summary: "s",
					attention: "judgment",
					risk: "low",
					why: "w",
					hunks: [
						{
							id: "src/a.ts#00000001",
							notes: [
								{ line: 10, text: "first line" },
								{ line: 14, text: "last line" },
								{ line: 15, text: "past the end" },
								{ line: 12, text: "  " },
							],
						},
						{ id: "src/a.ts#00000002", notes: [{ line: 30, text: "a deletion has no new lines" }] },
					],
				},
			],
		},
		{ threadId: "t-1" },
	);
	assert.ok(r.ok);
	const [a, b] = r.guide.groups[0]?.hunks ?? [];
	assert.deepEqual(a?.notes, [
		{ line: 10, text: "first line" },
		{ line: 14, text: "last line" },
	]);
	assert.equal(b?.notes, undefined, "no note left: the key goes");
	assert.equal(r.warnings.length, 3, r.warnings.join("\n"));
	assert.match(
		r.warnings[0] ?? "",
		/notes\[2\]: line 15 is not in hunk src\/a\.ts#00000001 \(its new-side lines are 10–14\)/,
	);
	assert.match(r.warnings[1] ?? "", /notes\[3\]: empty note on line 12/);
	assert.match(r.warnings[2] ?? "", /line 30 is not in hunk src\/a\.ts#00000002 \(it has no new-side lines\)/);
});

test("a guide file writes line notes as L<n> items under a hunk", () => {
	const md = [
		"# T",
		"## Group g1: G",
		"summary: s",
		"attention: skim",
		"risk: low",
		"why",
		"hunks:",
		"- src/a.ts#00000001 the hunk's note",
		"  - L10: calls [[src/a.ts#f]] now",
		"  - L12 no colon",
		"- src/a.ts#00000002",
	].join("\n");
	const out = parseMarkdownGuide(md);
	assert.deepEqual(out.errors, []);
	const groups = out.submission?.groups as { hunks: unknown[] }[];
	assert.deepEqual(groups[0]?.hunks, [
		{
			id: "src/a.ts#00000001",
			note: "the hunk's note",
			notes: [
				{ line: 10, text: "calls [[src/a.ts#f]] now" },
				{ line: 12, text: "no colon" },
			],
		},
		{ id: "src/a.ts#00000002" },
	]);
});
