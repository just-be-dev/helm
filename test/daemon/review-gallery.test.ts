import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkGalleries, parseGalleries, resolveAsset, storeAssets } from "../../src/daemon/review/gallery.ts";
import { parseMarkdownGuide } from "../../src/daemon/review/guide-file.ts";
import { validateGuide } from "../../src/daemon/review/guide.ts";
import type { ReviewSkeleton } from "../../src/protocol/review.ts";
import { png } from "../fixtures/images.ts";
import { tempHome } from "../helpers.ts";

test("parses side-by-side galleries with caption, src and what to look at", () => {
	const md = [
		"Intro.",
		"",
		":::gallery side-by-side [The group page]",
		'![Before: text only](before/a-dark.png "No pictures")',
		"",
		'![After: with the gallery](<after/a b.png> "Two shots in a row")',
		":::",
		"```md",
		":::gallery side-by-side",
		"```",
	].join("\n");
	const { galleries, errors } = parseGalleries(md);
	assert.deepEqual(errors, []);
	assert.deepEqual(galleries, [
		{
			line: 3,
			layout: "side-by-side",
			title: "The group page",
			items: [
				{ caption: "Before: text only", src: "before/a-dark.png", look: "No pictures" },
				{ caption: "After: with the gallery", src: "after/a b.png", look: "Two shots in a row" },
			],
		},
	]);
});

test("syntax errors: unknown layout, a non-image line, an unclosed block", () => {
	const { errors } = parseGalleries(
		':::gallery carousel\nnot an image\n:::\n\n:::gallery side-by-side\n![a](b.png "c")',
	);
	assert.deepEqual(errors, [
		'line 1: gallery layout "carousel" must be side-by-side',
		'line 2: in a gallery, write each image as ![caption](src "what to look at")',
		'line 5: the gallery is not closed (end it with a ":::" line)',
	]);
});

test("checks captions, what to look at, files; none is a missing side", async () => {
	const { home: wt, cleanup } = tempHome("helm-gallery-");
	try {
		mkdirSync(join(wt, ".review-assets", "after"), { recursive: true });
		writeFileSync(join(wt, ".review-assets", "after", "x.png"), png(4, 4));
		mkdirSync(join(wt, "docs"));
		writeFileSync(join(wt, "docs", "y.png"), png(4, 4));
		const md = [
			":::gallery side-by-side",
			'![Before](none "New scene")',
			'![After](after/x.png "The row")',
			'![](docs/y.png "")',
			'![Elsewhere](../z.png "z")',
			'![Remote](https://x.dev/a.png "a")',
			'![Text](notes.txt "t")',
			":::",
		].join("\n");
		const r = await checkGalleries([{ where: "groups[0].why", text: md }], wt);
		assert.deepEqual(
			[...r.files],
			[
				["after/x.png", join(wt, ".review-assets", "after", "x.png")],
				["docs/y.png", join(wt, "docs", "y.png")],
			],
		);
		const at = "groups[0].why: gallery at line 1";
		assert.deepEqual(r.errors, [
			`${at}: 6 images, at most 4`,
			`${at}, image 3: needs a caption (the alt text, e.g. "Before: …")`,
			`${at}, image 3: needs one sentence on what to look at, as its title: ![caption](src "what to look at")`,
			`${at}, image 4: "../z.png" leaves the worktree`,
			`${at}, image 5: "https://x.dev/a.png" must be a path relative to .review-assets/ or the worktree`,
			`${at}, image 6: "notes.txt" is not an image (.png, .jpg, .jpeg, .webp, .gif)`,
		]);
		assert.match(
			"error" in resolveAsset(wt, "before/x.png") ? (resolveAsset(wt, "before/x.png") as { error: string }).error : "",
			/not found in \.review-assets\/ or the worktree \(capture it with mise run review:capture/,
		);
		const dir = join(wt, "assets");
		const stored = storeAssets(dir, r.files);
		const name = stored["after/x.png"] ?? "";
		assert.match(name, /^[0-9a-f]{16}\.png$/);
		assert.equal(stored["docs/y.png"], name, "same bytes, same file");
		assert.deepEqual(readFileSync(join(dir, name)), png(4, 4));

		writeFileSync(join(wt, "docs", "y.png"), png(4, 4).subarray(0, -12));
		const cut = await checkGalleries(
			[{ where: "overview", text: ':::gallery side-by-side\n![After](docs/y.png "The row")\n:::' }],
			wt,
		);
		assert.match(cut.errors[0] ?? "", /image 1: the app cannot show "docs\/y\.png": it is cut short/);
		assert.equal(cut.files.size, 0);
	} finally {
		cleanup();
	}
});

test("a guide file keeps a gallery in the why, and a cut closes the block", () => {
	const file = parseMarkdownGuide(
		[
			"# T",
			"## Overview",
			"o",
			"## Group g1: G",
			"summary: s",
			"attention: skim",
			"risk: low",
			"Why.",
			":::gallery side-by-side",
			'![After](after/a.png "look")',
			":::",
			"hunks:",
			"- src/a.ts#00000001",
		].join("\n"),
	);
	assert.deepEqual(file.errors, []);
	const groups = file.submission?.groups as { why: string }[];
	assert.equal(groups[0]?.why, 'Why.\n:::gallery side-by-side\n![After](after/a.png "look")\n:::');

	const skeleton: ReviewSkeleton = {
		version: 1,
		baseRef: "main",
		branch: "b",
		base: "base",
		head: "head",
		commits: 1,
		files: [],
		totals: { files: 0, hunks: 0, added: 0, removed: 0, mechanical: 0 },
	};
	const long = `:::gallery side-by-side\n${'![After](after/a.png "look")\n'.repeat(80)}:::`;
	const v = validateGuide(skeleton, { title: "T", overview: long, groups: [] }, { threadId: "t" });
	assert.ok(v.ok);
	assert.deepEqual(parseGalleries(v.guide.overview).errors, []);
});
