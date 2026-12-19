import assert from "node:assert/strict";
import { test } from "node:test";
import { blank, callGraphFrom, parseFile, skippedPath } from "../../src/daemon/review/callgraph.ts";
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

test("callGraphFrom marks added, changed and removed functions and links their calls", () => {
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
	const other = { path: "src/user.rs", src: "fn user() {\n    a();\n}\nfn unrelated() {\n    quiet();\n}\n" };
	const g = callGraphFrom([{ path: "src/x.rs", oldSrc, newSrc, hunks }], [other]);
	assert.ok(g);
	const status = Object.fromEntries(g.nodes.map((n) => [n.name, n.status]));
	assert.deepEqual(status, { a: "changed", b: "context", c: "added", gone: "removed", user: "context" });
	const name = new Map(g.nodes.map((n) => [n.id, n.name]));
	const edges = g.edges.map((e) => `${name.get(e.from)}>${name.get(e.to)}`).sort();
	assert.deepEqual(edges, ["a>b", "a>c", "user>a"]);
	assert.equal(g.nodes.find((n) => n.name === "c")?.hunkId, "x#1");
	// Lines in the head's file, the base's for a removed function.
	const lines = Object.fromEntries(g.nodes.map((n) => [n.name, [n.line, n.endLine]]));
	assert.deepEqual(lines, { a: [1, 4], b: [5, 5], c: [6, 6], gone: [5, 5], user: [1, 3] });
	assert.equal(g.more, 0);
});

test("callGraphFrom draws no edge for an ambiguous or library-looking call", () => {
	const newSrc = "fn a() {\n    x.fit();\n    dup();\n}\n";
	const hunks = [
		hunk(
			"x#1",
			1,
			1,
			newSrc
				.trimEnd()
				.split("\n")
				.map((text) => ({ kind: "+" as const, text })),
		),
	];
	const others = [
		{ path: "p.rs", src: "impl P {\n    fn fit(&self) {}\n}\nfn dup() {}\n" },
		{ path: "q.rs", src: "fn dup() {}\n" },
	];
	const g = callGraphFrom([{ path: "x.rs", newSrc, hunks }], others);
	assert.deepEqual(g?.edges, []);
});

test("no graph without TS or Rust function changes; tests and generated files are skipped", () => {
	assert.equal(callGraphFrom([{ path: "a.md", newSrc: "# hi", hunks: [] }], []), undefined);
	assert.ok(skippedPath("app/src/video/tests.rs"));
	assert.ok(skippedPath("test/daemon/x.test.ts"));
	assert.ok(skippedPath("app/src/protocol_gen.rs"));
	assert.ok(!skippedPath("src/daemon/review/callgraph.ts"));
});
