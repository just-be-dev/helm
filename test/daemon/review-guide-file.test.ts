/**
 * Review guide files (src/daemon/review/guide-file.ts): the Markdown format, JSON with `head`,
 * and every parse problem reported at once with its line. No helmd, no model calls.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseJsonGuide, parseMarkdownGuide, readGuideFile } from "../../src/daemon/review/guide-file.ts";
import { REVIEW_GUIDE_FILE_MAX } from "../../src/protocol/review.ts";
import { tempHome } from "../helpers.ts";

const GUIDE = `# Accept guides from a file
head: abc1234

## Overview
Asked: make review_guide cheaper.

## Details inside the overview
Still the overview (not one of the four sections).

\`\`\`md
## Group fake: inside a fence
\`\`\`

## Group g1: The core change
summary: Reads the file.
attention: judgment
risk: High

The parser is new; risk: it may misread.

- a bullet in why

hunks:
- src/a.ts#1a2b3c4d  the entry point
- \`src/b c.ts#5e6f7a8b\`: a path with a space
- src/c.ts#00000000.2

## Mechanical m1: lockfile bump
kind: lockfile
sample: package-lock.json#11111111
hunks:
- package-lock.json#11111111

## Checks
- mise run check passed
- node --test
  (continued)
`;

describe("review guide files", () => {
	it("parses the Markdown format into a submission", () => {
		const r = parseMarkdownGuide(GUIDE);
		assert.deepEqual(r.errors, []);
		assert.equal(r.head, "abc1234");
		const sub = r.submission as Record<string, unknown>;
		assert.equal(sub.title, "Accept guides from a file");
		assert.match(String(sub.overview), /^Asked: make review_guide cheaper\./);
		assert.match(String(sub.overview), /## Details inside the overview/);
		assert.match(String(sub.overview), /## Group fake: inside a fence/);
		assert.deepEqual(sub.groups, [
			{
				id: "g1",
				title: "The core change",
				summary: "Reads the file.",
				attention: "judgment",
				risk: "high",
				why: "The parser is new; risk: it may misread.\n\n- a bullet in why",
				hunks: [
					{ id: "src/a.ts#1a2b3c4d", note: "the entry point" },
					{ id: "src/b c.ts#5e6f7a8b", note: "a path with a space" },
					{ id: "src/c.ts#00000000.2" },
				],
			},
		]);
		assert.deepEqual(sub.mechanical, [
			{
				id: "m1",
				reason: "lockfile bump",
				kind: "lockfile",
				hunks: ["package-lock.json#11111111"],
				sample: ["package-lock.json#11111111"],
			},
		]);
		assert.deepEqual(sub.checks, ["mise run check passed", "node --test (continued)"]);
	});

	it("keeps a mermaid block in the overview and a group's why, even with field-like lines", () => {
		const seq = "```mermaid\nsequenceDiagram\n  risk: high\n  P->>A: charge\n```";
		const r = parseMarkdownGuide(
			`# T\n## Overview\n\`\`\`mermaid\nflowchart LR\n  a --> b\n\`\`\`\n## Group g1: Core\nsummary: s\nattention: skim\nrisk: low\nWhy:\n${seq}\nhunks:\n- a.ts#1\n`,
		);
		assert.deepEqual(r.errors, []);
		const sub = r.submission as { overview: string; groups: { why: string; risk: string }[] };
		assert.equal(sub.overview, "```mermaid\nflowchart LR\n  a --> b\n```");
		assert.equal(sub.groups[0]?.why, `Why:\n${seq}`);
		assert.equal(sub.groups[0]?.risk, "low");
	});

	it("reports every parse problem at once, with lines", () => {
		const r = parseMarkdownGuide(
			[
				"## Overview",
				"No title.",
				"## Group g1",
				"attention: maybe",
				"hunks:",
				"src/a.ts#1a2b3c4d",
				"## Mechanical m1: x",
				"kind: nonsense",
				"stray text",
				"## Checks",
				"not a bullet",
			].join("\n"),
		);
		const text = r.errors.join("\n");
		assert.match(text, /line 3: write "## Group <id>: <title>"/);
		assert.match(text, /line 6: under hunks:, write each hunk as "- <hunk id> \[note\]"/);
		assert.match(text, /line 9: a mechanical group has only kind:, sample: and hunks:/);
		assert.match(text, /line 11: under ## Checks/);
		assert.match(text, /needs a "# <title>" line/);
		assert.match(text, /## Group g1 \(line 3\): missing "summary:"/);
		assert.match(text, /## Group g1 \(line 3\): attention "maybe" must be judgment, skim/);
		assert.match(text, /## Group g1 \(line 3\): missing "risk:"/);
		assert.match(text, /## Mechanical m1 \(line 7\): kind "nonsense" must be one of/);
		assert.equal(r.errors.length, 9);
	});

	it("reads JSON with an optional head, and refuses what is not a guide", () => {
		const r = parseJsonGuide(JSON.stringify({ head: "abc", title: "T", overview: "", groups: [] }));
		assert.equal(r.head, "abc");
		assert.deepEqual(r.submission, { title: "T", overview: "", groups: [] });
		assert.match(parseJsonGuide("{").errors[0] ?? "", /not valid JSON/);
		assert.match(parseJsonGuide("[]").errors[0] ?? "", /JSON object/);
	});

	it("picks the format by extension or content, and refuses missing or huge files", () => {
		const { home, cleanup } = tempHome("helm-gf-");
		try {
			const json = join(home, "guide.txt");
			writeFileSync(json, JSON.stringify({ title: "T", overview: "", groups: [] }));
			assert.equal((readGuideFile(json).submission as { title: string }).title, "T");
			const md = join(home, "guide.md");
			writeFileSync(md, GUIDE);
			assert.equal(readGuideFile(md).head, "abc1234");
			assert.match(readGuideFile(join(home, "nope.md")).errors[0] ?? "", /cannot read the guide file/);
			const big = join(home, "big.md");
			writeFileSync(big, "x".repeat(REVIEW_GUIDE_FILE_MAX + 1));
			const r = readGuideFile(big);
			assert.equal(r.submission, undefined);
			assert.match(r.errors[0] ?? "", /a guide file is at most/);
		} finally {
			cleanup();
		}
	});
});
