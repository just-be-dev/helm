import assert from "node:assert/strict";
import { test } from "node:test";
import { blank, parseFile, resolveRef, type SourceFile } from "../../src/daemon/review/symbols.ts";
import { CALLSTACK_MAX_ROWS, parseCallstacks } from "../../src/daemon/review/callstack.ts";
import { checkGuideRefs, proseRefs } from "../../src/daemon/review/refs.ts";
import type { ReviewGuide } from "../../src/protocol/review.ts";
import type { DiffHunk } from "../../src/daemon/review/diff.ts";

function hunk(id: string, oldStart: number, newStart: number, lines: DiffHunk["lines"]): DiffHunk {
	const oldLines = lines.filter((l) => l.kind !== "+").length;
	const newLines = lines.filter((l) => l.kind !== "-").length;
	return { id, path: "x", oldStart, oldLines, newStart, newLines, lines };
}

test("blank hides strings, comments and regexes but keeps lines", () => {
	const src = 'const a = "f(x) {"; // g()\nconst r = /\\{/;\n';
	const out = blank(src, "ts");
	assert.equal(out.length, src.length);
	assert.equal(out.split("\n").length, 3);
	assert.ok(!out.includes("f(x)") && !out.includes("g()") && !out.includes("\\{"));
});

test("parseFile finds TS functions, arrows and methods with their extents", () => {
	const src = [
		"export function a(x: number): { y: number } {", // 1
		"  return { y: b(x) };",
		"}",
		"const b = (x: number) => {", // 4
		"  return x;",
		"};",
		"const notFn = (1 + 2);", // 7
		"declare function c(): void;",
		"class K {", // 9
		"  run(n: number) {",
		"    this.go(n);",
		"  }",
		"  private go(n: number) { return n; }",
		"}",
	].join("\n");
	const f = parseFile("a.ts", src, "ts");
	assert.deepEqual(
		f.defs.map((d) => [d.name, d.start, d.end]),
		[
			["a", 1, 3],
			["b", 4, 6],
			["K.run", 10, 12],
			["K.go", 13, 13],
		],
	);
});

test("parseFile qualifies Rust impl methods and skips test modules and trait declarations", () => {
	const src = [
		"impl<'a> Foo<'a> {",
		"    pub fn new() -> Self { Foo }",
		"}",
		"trait T { fn decl(&self); }",
		"fn free<T>(x: T) -> Result<(), E>",
		"where T: Clone,",
		"{",
		"    let c = 'x';",
		"}",
		"#[cfg(test)]",
		"mod tests {",
		"    fn helper() {}",
		"}",
	].join("\n");
	assert.deepEqual(
		parseFile("a.rs", src, "rust").defs.map((d) => d.name),
		["Foo::new", "free"],
	);
});

// ------------------------------------------------------------------ refs to hunks

/** `src/x.rs`: `a` gains a call, `c` is added, `gone` removed, `b` and `quiet` untouched. */
function rustFile(): SourceFile {
	const oldSrc = ["fn a() {", "    b();", "}", "fn b() {}", "fn gone() {}", "fn quiet() {}"].join("\n");
	const newSrc = ["fn a() {", "    b();", "    c();", "}", "fn b() {}", "fn c() {}", "fn quiet() {}"].join("\n");
	const hunks = [
		hunk("x#1", 1, 1, [
			{ kind: " ", text: "fn a() {" },
			{ kind: " ", text: "    b();" },
			{ kind: "+", text: "    c();" },
			{ kind: " ", text: "}" },
			{ kind: " ", text: "fn b() {}" },
			{ kind: "-", text: "fn gone() {}" },
			{ kind: "+", text: "fn c() {}" },
		]),
	];
	return { path: "src/x.rs", oldSrc, newSrc, hunks };
}

test("resolveRef lands a changed, added or removed function on its hunk with its lines", () => {
	const files = [rustFile()];
	assert.deepEqual(resolveRef("src/x.rs#a", files), { ok: true, ref: { hunk: "x#1", line: 1, endLine: 4 } });
	assert.deepEqual(resolveRef("src/x.rs#c", files), { ok: true, ref: { hunk: "x#1", line: 6, endLine: 6 } });
	assert.deepEqual(resolveRef("src/x.rs#gone", files), {
		ok: true,
		ref: { hunk: "x#1", line: 5, endLine: 5, removed: true },
	});
	assert.deepEqual(resolveRef("src/x.rs", files), { ok: true, ref: { hunk: "x#1" } }, "a bare path: the first hunk");
});

test("resolveRef says why a ref lands nowhere", () => {
	const files = [rustFile()];
	const reason = (ref: string) => {
		const r = resolveRef(ref, files);
		return r.ok ? "resolved" : r.reason;
	};
	assert.match(reason("src/y.rs#a"), /src\/y\.rs is not changed on the branch/);
	assert.match(reason("src/x.rs#quiet"), /quiet in src\/x\.rs is not changed by any hunk/);
	assert.match(reason("src/x.rs#nope"), /no function nope in src\/x\.rs; changed functions there: a, c, gone/);
});

test("resolveRef qualifies methods and finds a symbol in a file without a parser by its mention", () => {
	const newSrc = ["class Page {", "  open() {", "    go();", "  }", "}"].join("\n");
	const ts: SourceFile = {
		path: "p.ts",
		newSrc,
		hunks: [
			hunk(
				"p#1",
				0,
				1,
				newSrc.split("\n").map((text) => ({ kind: "+" as const, text })),
			),
		],
	};
	const md: SourceFile = {
		path: "docs/x.md",
		hunks: [
			hunk("d#1", 10, 10, [
				{ kind: " ", text: "intro" },
				{ kind: "-", text: "old retryLimit" },
				{ kind: "+", text: "new retryLimit: 2" },
			]),
		],
	};
	assert.deepEqual(resolveRef("p.ts#Page.open", [ts]), { ok: true, ref: { hunk: "p#1", line: 2, endLine: 4 } });
	assert.deepEqual(resolveRef("p.ts#open", [ts]), { ok: true, ref: { hunk: "p#1", line: 2, endLine: 4 } });
	assert.deepEqual(resolveRef("docs/x.md#retryLimit", [md]), {
		ok: true,
		ref: { hunk: "d#1", line: 11, endLine: 11, removed: true },
	});
});

// ------------------------------------------------------------------ callstack blocks

test("parseCallstacks reads the title, marks, tree text and refs, and skips other fences", () => {
	const md = [
		"Before the block.",
		"```ts",
		"```callstack diff [not a block: inside another fence]",
		"```",
		"",
		"```callstack diff [Create a thread from the app]",
		" thread = createThread(task) [[src/daemon/threads.ts#createThread]]",
		"-└── return spawnPi(task)",
		"",
		"+├── worktree = ensureWorktree(task) # new: one per thread",
		"+└── return spawnPi(task, worktree) [[src/pi-child/spawn.ts#spawnPi]] [[src/x.ts]]",
		"```",
		"~~~callstack Plain title",
		"run()",
		"~~~",
	].join("\n");
	const blocks = parseCallstacks(md);
	assert.equal(blocks.length, 2);
	assert.deepEqual(blocks[0], {
		diff: true,
		title: "Create a thread from the app",
		rows: [
			{ mark: " ", text: "thread = createThread(task)", refs: ["src/daemon/threads.ts#createThread"] },
			{ mark: "-", text: "└── return spawnPi(task)", refs: [] },
			{ mark: "+", text: "├── worktree = ensureWorktree(task) # new: one per thread", refs: [] },
			{ mark: "+", text: "└── return spawnPi(task, worktree)", refs: ["src/pi-child/spawn.ts#spawnPi", "src/x.ts"] },
		],
	});
	assert.deepEqual(blocks[1], { diff: false, title: "Plain title", rows: [{ mark: " ", text: "run()", refs: [] }] });
});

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

test("checkGuideRefs resolves refs and warns about unresolved refs and long blocks", async () => {
	const rows = Array.from({ length: CALLSTACK_MAX_ROWS + 1 }, (_, i) => `+step${i}()`).join("\n");
	const overview = `\`\`\`callstack diff [Long]\n${rows}\n\`\`\``;
	const why = "```callstack diff [Pay]\n a() [[src/x.rs#a]]\n+└── c() [[src/x.rs#nope]]\n```";
	const asked: string[][] = [];
	const { refs, warnings } = await checkGuideRefs(guideWith(overview, why), async (wanted) => {
		asked.push(wanted);
		return new Map(wanted.map((r) => [r, resolveRef(r, [rustFile()])]));
	});
	assert.deepEqual(asked, [["src/x.rs#a", "src/x.rs#nope"]]);
	assert.deepEqual(refs, { "src/x.rs#a": { hunk: "x#1", line: 1, endLine: 4 } });
	assert.equal(warnings.length, 2);
	assert.match(warnings[0] ?? "", /^overview, callstack "Long": 13 rows; keep a block to one scenario/);
	assert.match(
		warnings[1] ?? "",
		/^group g1, callstack "Pay": \[\[src\/x\.rs#nope\]\] does not resolve to a hunk \(no function nope/,
	);
});

test("checkGuideRefs asks nothing for a guide without refs", async () => {
	const out = await checkGuideRefs(guideWith("No blocks here."), async () => {
		throw new Error("not called");
	});
	assert.deepEqual(out, { refs: {}, warnings: [] });
});

// ------------------------------------------------------------------ refs in prose

test("proseRefs finds refs outside code spans and fenced blocks", () => {
	const md = [
		"See [[src/x.rs#a]] and [[ src/x.rs ]].",
		"Not `[[src/code.rs#x]]` nor ``a [[src/code.rs#y]] b``, but [[src/x.rs#c]].",
		"```ts",
		"[[src/fenced.ts#z]]",
		"```",
		"```callstack diff [Row]",
		" a() [[src/row.rs#a]]",
		"```",
		"After [[src/x.rs#gone]]",
	].join("\n");
	assert.deepEqual(proseRefs(md), ["src/x.rs#a", "src/x.rs", "src/x.rs#c", "src/x.rs#gone"]);
	assert.deepEqual(proseRefs("Unclosed `tick [[src/x.rs#a]]"), ["src/x.rs#a"]);
});

test("checkGuideRefs resolves refs in prose, hunk notes and line notes, and warns once per bad ref", async () => {
	const guide = guideWith(
		"The fix is in [[src/x.rs#a]]; [[src/x.rs]] too.",
		"Calls [[src/x.rs#nope]] twice: [[src/x.rs#nope]].",
	);
	const g = guide.groups[0];
	assert.ok(g);
	g.hunks = [{ id: "x#1", note: "Adds [[src/x.rs#c]].", notes: [{ line: 3, text: "Was [[src/x.rs#gone]]." }] }];
	const { refs, warnings } = await checkGuideRefs(guide, async (wanted) => {
		return new Map(wanted.map((r) => [r, resolveRef(r, [rustFile()])]));
	});
	assert.deepEqual(Object.keys(refs).sort(), ["src/x.rs", "src/x.rs#a", "src/x.rs#c", "src/x.rs#gone"]);
	assert.deepEqual(refs["src/x.rs"], { hunk: "x#1" });
	assert.equal(refs["src/x.rs#gone"]?.removed, true);
	assert.equal(warnings.length, 1, warnings.join("\n"));
	assert.match(warnings[0] ?? "", /^group g1: \[\[src\/x\.rs#nope\]\] does not resolve .*plain text, not a link$/);
});
