import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMermaidDiffs, isMermaidDiff, parseMermaidDiffs } from "../../src/daemon/review/mermaid-diff.ts";
import type { ReviewGuide } from "../../src/protocol/review.ts";

function guideWith(overview: string, why = ""): ReviewGuide {
	return {
		version: 1,
		threadId: "t-1",
		base: "b",
		head: "h",
		source: "author",
		title: "T",
		overview,
		groups: [{ id: "g1", title: "G", summary: "s", attention: "skim", risk: "low", why, hunks: [{ id: "x#1" }] }],
		mechanical: [],
		checks: [],
		createdAt: "2026-01-01T00:00:00Z",
	};
}

test("isMermaidDiff reads the info string", () => {
	assert.ok(isMermaidDiff("mermaid diff"));
	assert.ok(isMermaidDiff(" Mermaid diff [Flow]"));
	assert.ok(!isMermaidDiff("mermaid"));
	assert.ok(!isMermaidDiff("mermaid different"));
	assert.ok(!isMermaidDiff("callstack diff"));
});

test("parseMermaidDiffs counts marked lines and reads the diagram type", () => {
	const md = [
		"Intro",
		"```mermaid diff",
		"%% a comment",
		" flowchart LR",
		"   A --> B",
		"-  B --> C",
		"+  B --> D",
		"+  D --> C",
		"```",
		"```mermaid",
		"-graph LR",
		"```",
	].join("\n");
	assert.deepEqual(parseMermaidDiffs(md), [{ kind: "flowchart", added: 2, removed: 1 }]);
});

test("checkMermaidDiffs warns on a block with no marks and on one it cannot colour", () => {
	const none = "```mermaid diff\n flowchart LR\n A --> B\n```";
	const seq = "~~~mermaid diff\nsequenceDiagram\n+A->>B: hi\n~~~";
	const ok = "```mermaid diff\nerDiagram\n-USER ||--o{ THREAD : starts\n```";
	const warnings = checkMermaidDiffs(guideWith(`${none}\n\n${ok}`, seq));
	assert.equal(warnings.length, 2, warnings.join("\n"));
	assert.match(warnings[0] ?? "", /^overview, mermaid diff \(flowchart\): no line starts with \+ or -/);
	assert.match(warnings[1] ?? "", /^group g1, mermaid diff \(sequenceDiagram\): the app colours changes only in/);
	assert.deepEqual(checkMermaidDiffs(guideWith(ok)), []);
});
