/*
This oracle owns the `::decision` block parser, `parseDecisionBlocks` in
`src/store/decision-blocks.ts` (the fence scan, `parseBlock`, the YAML subset and `checkProps`).

```ts
parseDecisionBlocks("::decision{#db}\nWhere?\n\n```yaml [props]\noptions:\n  - key: a\n    label: A\n```\n::\n")
// → { blocks: [{ id: "db", question: "Where?", type: "choose", options: [{ key: "a", label: "A" }],
//                start: 0, end: 52, line: 1 }], errors: [] }
```

Why does the parser matter beyond "the agent gets an error"? A block that parses to the wrong
thing is shown to the user as the wrong question: a label cut at a `#`, a settled key the card
does not know, or a block whose `start`/`end` byte range is off, which the app uses to cut the
document into Markdown and cards (`blood/decide.blood` `segments`): a range one byte off shows a
stray `::` or eats a line of prose.

Law *round trip*: a document whose live blocks are written in the subset the module doc
promises (plain, `"double"` and `'single'` quoted scalars, `|` and `>` block scalars, `#`
comments, flow `[a, b]` and block `- a` lists for `settled`, the keys of an option in any order,
LF or CRLF lines) parses with no errors to exactly those blocks, in order, and nothing else:
example blocks inside code fences are not live. Law *ranges*: each block's UTF-8 byte range
`start..end` is exactly its text, from `::decision` through the closing `::` line and its newline,
and `line` is the 1-based line of `::decision`. Law *refusals*: a block broken in one of the ways
the parser documents (no id, an unknown prop, a tab indent, a duplicate option key, two
recommended options, a settled list of two non-options (one answer for text), an unclosed quote, a `{…}` map, a missing
label, a nested block, a missing `::`, and the rest of `BREAKS`: one per error the parser
names) gives at least one error naming a line inside the block,
and the block is not returned; the other blocks still are. Authority: the module doc of
`src/store/decision-blocks.ts` ("a small subset of YAML … Anything else is an error naming its
line", "Fence lines inside code blocks are ignored"), and `DecisionBlock`'s field docs in
`src/protocol/artifacts.ts` (`start`, `end`: "UTF-8 byte offset just past the closing `::` line
(its newline included)", `line`).

The model is the block specs themselves: the arbitrary draws 1–3 blocks (and prose and fenced
examples around them), each a spec of id, question, type, options, default, settled and optional,
plus how each value is written; `render` writes the document. Values come from a pool that holds
the characters the subset treats specially (`#`, `:`, quotes, brackets, `true`, non-ASCII).

Limits: the 50-block document limit is not tested, nor the over-long label, why and default
(which the parser cuts, not refuses); no `{id="…"}` form; one breakage per refusal history.
*/

import { type Observation, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import type { DecisionBlock, DecisionOption, DecisionType } from "../../src/protocol/artifacts.ts";
import { parseDecisionBlocks } from "../../src/store/decision-blocks.ts";

// ---------------------------------------------------------------- specs and the arbitrary

/** How a scalar is written: the style picks among those that can hold the value. */
const STYLES = ["plain", "double", "single", "literal", "folded"] as const;
type Style = (typeof STYLES)[number];

interface Written {
	value: string;
	style: Style;
	comment: boolean;
}
interface OptionSpec {
	label: Written;
	why?: Written;
	recommended: boolean;
	/** Write `label` before `key`. */
	labelFirst: boolean;
}
interface BlockSpec {
	question: string[];
	/** A code fence inside the question that holds a `::` line. */
	fenceInQuestion: boolean;
	type: DecisionType;
	/** Write `type: choose` (it is the default). */
	writeType: boolean;
	options: OptionSpec[];
	default?: Written;
	/** Indexes into options (choose, multi), or the text answer. */
	settled?: { keys: number[]; text: string; style: SettledStyle };
	optional: boolean;
	blankBeforeProps: boolean;
	commentLines: boolean;
}
/** `flow+comment`: a flow list followed by a comment that holds brackets; `flow+quoted`: its items quoted. */
type SettledStyle = "flow" | "flow+comment" | "flow+quoted" | "block" | "scalar";
type Segment = { kind: "prose"; text: string } | { kind: "example" } | { kind: "block"; spec: BlockSpec };
interface History {
	segments: Segment[];
	crlf: boolean;
	trailingNewline: boolean;
}

const VALUES = [
	"One reusable link per show",
	"it's fine",
	'say "hi"',
	"Use: colons",
	"a #b",
	"[bracketed] text",
	"true",
	"- dash first",
	"café — ✓ naïve",
	"100%",
	"ends with colon:",
	"x",
];
const WHYS = [
	"What was asked for.",
	"Two lines\nof reason.",
	"Steps:\n  1. keep this indent",
	"Cheap # but slow",
	"Needs 'quotes' and \"more\"",
];
const QUESTIONS = [
	"Which booking link model for v1?",
	"Ship **now** or wait?",
	"Use `::` in a path?",
	"café — ✓ which one?",
	"Line with # hash",
	"  indented line",
];
const PROSE = ["Some prose before.", "## A heading", "::not-a-decision here", "- a list item", "Ünïcode ✓ prose"];
const KEYS = ["a", "b", "use-sqlite", "kv_2", "C3"];

const written = (pool: readonly string[]) =>
	fc.record({ value: fc.constantFrom(...pool), style: fc.constantFrom(...STYLES), comment: fc.boolean() });

const optionArb = fc.record({
	label: written(VALUES),
	why: fc.option(written(WHYS), { nil: undefined }),
	recommended: fc.boolean(),
	labelFirst: fc.boolean(),
});

const blockArb = fc.record({
	question: fc.array(fc.constantFrom(...QUESTIONS), { minLength: 1, maxLength: 2 }),
	fenceInQuestion: fc.boolean(),
	type: fc.constantFrom<DecisionType>("choose", "multi", "text"),
	writeType: fc.boolean(),
	options: fc.array(optionArb, { minLength: 1, maxLength: 5 }),
	default: fc.option(written(VALUES), { nil: undefined }),
	settled: fc.option(
		fc.record({
			keys: fc.array(fc.nat(3), { minLength: 1, maxLength: 2 }),
			text: fc.constantFrom(...VALUES),
			style: fc.constantFrom<SettledStyle>("flow", "flow+comment", "flow+quoted", "block", "scalar"),
		}),
		{ nil: undefined },
	),
	optional: fc.boolean(),
	blankBeforeProps: fc.boolean(),
	commentLines: fc.boolean(),
});

const segmentArb: fc.Arbitrary<Segment> = fc.oneof(
	fc.record({ kind: fc.constant("prose" as const), text: fc.constantFrom(...PROSE) }),
	fc.record({ kind: fc.constant("example" as const) }),
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("block" as const), spec: blockArb }) },
);

const arbitrary: fc.Arbitrary<History> = fc.record({
	segments: fc.array(segmentArb, { minLength: 1, maxLength: 5 }),
	crlf: fc.boolean(),
	trailingNewline: fc.boolean(),
});

// ---------------------------------------------------------------- resolving a spec

/** The block a spec means, after the drawn values are made consistent (keys unique, one recommended for choose, settled keys the type allows). */
interface Plan {
	text: string;
	blocks: Array<Omit<DecisionBlock, "start" | "end" | "line">>;
	/** Each block's exact text and line. */
	ranges: Array<{ text: string; line: number }>;
	states: string[];
	/** For a refusal plan: the broken block's id and its line range. */
	broken?: { id: string; from: number; to: number; how: string };
}

const isBool = (s: string) => s === "true" || s === "false";

/** The style actually used: the drawn one if it can hold the value, else double quotes. */
function styleFor(w: Written): Style {
	const v = w.value;
	const multiline = v.includes("\n");
	if (w.style === "plain") {
		const unsafe =
			multiline ||
			isBool(v) ||
			/^[-?:,[\]{}#&*!|>'"%@`]/.test(v) ||
			/:\s|:$|\s#/.test(v) ||
			/^\d/.test(v) ||
			v !== v.trim();
		return unsafe ? "double" : "plain";
	}
	if (w.style === "single") return multiline ? "double" : "single";
	if (w.style === "folded") return multiline ? "literal" : "folded";
	return w.style;
}

function quoteDouble(v: string): string {
	return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

/** The lines of `key: value` at `pad`, with continuation lines indented under the key. */
function scalarLines(key: string, w: Written, pad: string, states: Set<string>): string[] {
	const style = styleFor(w);
	states.add(`style ${style}`);
	const note = w.comment ? "  # a note" : "";
	if (w.comment && (style === "plain" || style === "double" || style === "single")) states.add("trailing comment");
	switch (style) {
		case "plain":
			return [`${key}: ${w.value}${note}`];
		case "double":
			return [`${key}: ${quoteDouble(w.value)}${note}`];
		case "single":
			return [`${key}: '${w.value.replace(/'/g, "''")}'${note}`];
		case "literal":
			return [`${key}: |${note}`, ...w.value.split("\n").map((l) => `${pad}  ${l}`)];
		case "folded": {
			// Fold a one-line value at its first space: the parser joins the lines with one space.
			const at = w.value.indexOf(" ");
			const parts = at < 0 ? [w.value] : [w.value.slice(0, at), w.value.slice(at + 1)];
			return [`${key}: >${note}`, ...parts.map((p) => `${pad}  ${p}`)];
		}
	}
}

function resolveBlock(spec: BlockSpec, n: number, states: Set<string>) {
	const id = `${["booking-link", "db", "Q_2", "x"][n % 4]}-${n}`;
	const type = spec.type;
	const options: Array<OptionSpec & { key: string }> =
		type === "text" ? [] : spec.options.map((o, i) => ({ ...o, key: KEYS[i] ?? `k${i}` }));
	if (type === "choose") {
		// At most one recommended.
		let seen = false;
		for (const o of options) {
			if (o.recommended && seen) o.recommended = false;
			seen ||= o.recommended;
		}
	}
	const block: Omit<DecisionBlock, "start" | "end" | "line"> = {
		id,
		question: "",
		type,
		options: options.map((o) => {
			const opt: DecisionOption = { key: o.key, label: o.label.value };
			if (o.why) opt.why = o.why.value;
			if (o.recommended) opt.recommended = true;
			return opt;
		}),
	};
	const props: string[] = [];
	if (spec.writeType || type !== "choose") props.push(`type: ${type}`);
	if (spec.commentLines) {
		props.push("# options follow");
		states.add("comment line");
	}
	if (type !== "text") {
		props.push(spec.commentLines ? "options: # the choices" : "options:");
		for (const o of options) {
			const keyLine = `key: ${o.key}`;
			const label = scalarLines("label", o.label, "    ", states);
			const first = o.labelFirst ? label : [keyLine];
			const rest = o.labelFirst ? [keyLine] : label;
			if (o.labelFirst) states.add("label first");
			props.push(
				`  - ${first[0]}`,
				...first.slice(1),
				...rest.map((l, i) => (i === 0 || !l.startsWith(" ") ? `    ${l}` : l)),
			);
			if (o.why) props.push(...scalarLines("why", o.why, "    ", states).map((l, i) => (i === 0 ? `    ${l}` : l)));
			if (o.recommended) props.push("    recommended: true");
		}
	}
	if (type === "text" && spec.default) {
		block.default = spec.default.value;
		props.push(...scalarLines("default", spec.default, "", states));
	}
	if (spec.settled) {
		const s = spec.settled;
		let values: string[];
		if (type === "text") values = [s.text];
		else {
			const keys = [...new Set(s.keys.map((k) => options[k % options.length]!.key))];
			values = type === "choose" ? keys.slice(0, 1) : keys;
		}
		block.settled = values;
		states.add(`settled ${s.style}`);
		if (s.style === "block" && type !== "text") props.push("settled:", ...values.map((v) => `  - ${v}`));
		else if (s.style === "flow" && type !== "text") props.push(`settled: [${values.join(", ")}]`);
		else if (s.style === "flow+quoted" && type !== "text")
			props.push(`settled: [${values.map((v, i) => (i % 2 ? `'${v}'` : `"${v}"`)).join(", ")}]`);
		else if (s.style === "flow+comment" && type !== "text")
			props.push(`settled: [${values.join(", ")}] # not [${options[0]!.key}] yet`);
		else if (type === "text")
			props.push(...scalarLines("settled", { value: s.text, style: "double", comment: false }, "", states));
		else props.push(`settled: ${values[0]}`);
		if (type === "multi" && s.style === "scalar" && values.length > 1) block.settled = values.slice(0, 1);
	}
	if (spec.optional) {
		block.optional = true;
		props.push("optional: true");
	}
	const question = [...spec.question];
	if (spec.fenceInQuestion) {
		question.push("", "```sh", "::", "echo ::decision{#inner}", "```");
		states.add("fence in question");
	}
	block.question = question.join("\n").trim();
	const lines = [
		`::decision{#${id}}`,
		...question,
		...(spec.blankBeforeProps ? [""] : []),
		"```yaml [props]",
		...props,
		"```",
		"::",
	];
	states.add(`type ${type}`);
	return { block, lines };
}

const EXAMPLE = [
	"````md",
	"::decision{#example}",
	"An example, not live?",
	"",
	"```yaml [props]",
	"type: text",
	"```",
	"::",
	"````",
];

function render(h: History, breakBlock?: (lines: string[], id: string) => { lines: string[]; how: string }): Plan {
	const nl = h.crlf ? "\r\n" : "\n";
	const states = new Set<string>();
	const all: string[] = [];
	const blocks: Plan["blocks"] = [];
	const spans: Array<{ from: number; count: number }> = [];
	let broken: Plan["broken"];
	let n = 0;
	for (const [i, seg] of h.segments.entries()) {
		if (i > 0) all.push("");
		if (seg.kind === "prose") all.push(seg.text);
		else if (seg.kind === "example") {
			all.push(...EXAMPLE);
			states.add("fenced example");
		} else {
			const r = resolveBlock(seg.spec, n++, states);
			let lines = r.lines;
			if (breakBlock && !broken) {
				const b = breakBlock(lines, r.block.id);
				lines = b.lines;
				broken = { id: r.block.id, from: all.length + 1, to: all.length + lines.length, how: b.how };
			} else {
				blocks.push(r.block);
				spans.push({ from: all.length, count: lines.length });
			}
			all.push(...lines);
		}
	}
	const text = all.join(nl) + (h.trailingNewline ? nl : "");
	const ranges = spans.map(({ from, count }) => {
		const last = from + count - 1 === all.length - 1;
		return {
			text: all.slice(from, from + count).join(nl) + (last && !h.trailingNewline ? "" : nl),
			line: from + 1,
		};
	});
	if (h.crlf) states.add("crlf");
	if (blocks.length > 1) states.add("several blocks");
	if (/[^\p{ASCII}]/u.test(text)) states.add("non-ascii");
	if (spans.some((s) => s.from + s.count === all.length) && !h.trailingNewline) states.add("block at end, no newline");
	const plan: Plan = { text, blocks, ranges, states: [...states] };
	if (broken) plan.broken = broken;
	return plan;
}

// ---------------------------------------------------------------- the driver and laws

interface Parsed {
	blocks: DecisionBlock[];
	errors: string[];
	/** Each block's bytes start..end, decoded. */
	slices: string[];
	/** The parser threw (it never should: errors are its answer). */
	threw?: string;
}

const threw = (got: Parsed, law: string) =>
	violation("parse", `the parser threw: ${got.threw}`, law, { actual: got.threw, expected: "a result" });

function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
	let result: ReturnType<typeof parseDecisionBlocks>;
	try {
		result = parseDecisionBlocks(plan.text);
	} catch (error) {
		observe("parse", { blocks: [], errors: [], slices: [], threw: String(error) } satisfies Parsed);
		return;
	}
	const bytes = Buffer.from(plan.text, "utf8");
	observe("parse", {
		blocks: result.blocks,
		errors: result.errors,
		slices: result.blocks.map((b) => bytes.subarray(b.start, b.end).toString("utf8")),
	} satisfies Parsed);
}

// SAFETY: the driver records exactly one Parsed at "parse".
const parsedOf = (obs: ReadonlyArray<Observation>) => obs.find((o) => o.checkpoint === "parse")?.value as Parsed;

/** JSON with object keys sorted, so field order does not count. */
const canon = (v: unknown): string =>
	JSON.stringify(v, (_k, x) =>
		x && typeof x === "object" && !Array.isArray(x)
			? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
			: x,
	);

const strip = (b: DecisionBlock) => {
	const { start: _s, end: _e, line: _l, ...rest } = b;
	return rest;
};

function checkRoundTrip(plan: Plan, obs: ReadonlyArray<Observation>) {
	const got = parsedOf(obs);
	if (got.threw) return threw(got, "round trip");
	if (got.errors.length > 0)
		return violation("parse", `errors: ${got.errors.join("; ")}`, "round trip", { actual: got.errors, expected: [] });
	const actual = got.blocks.map(strip);
	if (canon(actual) !== canon(plan.blocks))
		return violation("parse", "the blocks differ from the specs", "round trip", { actual, expected: plan.blocks });
	return pass;
}

function checkRanges(plan: Plan, obs: ReadonlyArray<Observation>) {
	const got = parsedOf(obs);
	if (got.threw) return threw(got, "ranges");
	if (got.errors.length > 0 || got.blocks.length !== plan.ranges.length) return pass; // the round trip law's case
	for (const [i, r] of plan.ranges.entries()) {
		const b = got.blocks[i]!;
		if (got.slices[i] !== r.text || b.line !== r.line)
			return violation("parse", `block ${b.id}: bytes ${b.start}..${b.end}, line ${b.line}`, "ranges", {
				actual: { text: got.slices[i], line: b.line },
				expected: r,
			});
	}
	return pass;
}

function checkRefusal(plan: Plan, obs: ReadonlyArray<Observation>) {
	const got = parsedOf(obs);
	const broken = plan.broken!;
	if (got.threw) return threw(got, "refusals");
	const inside = got.errors.filter((e) => {
		const m = /^line (\d+):/.exec(e);
		// An unclosed block is reported where the next one opens, naming the unclosed one's line.
		return (m && Number(m[1]) >= broken.from && Number(m[1]) <= broken.to) || e.includes(`line ${broken.from} `);
	});
	if (inside.length === 0)
		return violation("parse", `${broken.how}: no error on lines ${broken.from}–${broken.to}`, "refusals", {
			actual: got.errors,
			expected: `an error naming a line in ${broken.from}–${broken.to}`,
		});
	// A duplicate id keeps the first block and refuses the second.
	if (got.blocks.filter((b) => b.id === broken.id).length > (broken.how === "a duplicate id" ? 1 : 0))
		return violation("parse", `${broken.how}: block ${broken.id} returned`, "refusals", {
			actual: got.blocks.map((b) => b.id),
			expected: `no block ${broken.id}`,
		});
	// A missing `::` or props fence swallows the rest of the document, so later blocks may go with it.
	if (broken.how !== "no closing ::" && broken.how !== "an unclosed props block") {
		// The inner block of "a nested block" may parse on its own (the outer one ends before it);
		// the first copy of "a duplicate id" is kept.
		const ids = got.blocks.map((b) => b.id).filter((id) => id !== "nested" && id !== broken.id);
		const want = plan.blocks.map((b) => b.id);
		if (JSON.stringify(ids) !== JSON.stringify(want))
			return violation("parse", `${broken.how}: the other blocks are ${ids.join(", ")}`, "refusals", {
				actual: ids,
				expected: want,
			});
	}
	return pass;
}

// ---------------------------------------------------------------- breakages

const propsAt = (lines: string[]) => lines.indexOf("```yaml [props]");
const insertProp = (lines: string[], prop: string) => {
	const at = propsAt(lines) + 1;
	return [...lines.slice(0, at), prop, ...lines.slice(at)];
};

/** Replace the props body (between the fences) with `props`. */
const withProps = (lines: string[], props: string) => {
	const from = propsAt(lines);
	const to = lines.indexOf("```", from + 1);
	return [...lines.slice(0, from + 1), ...props.split("\n"), ...lines.slice(to)];
};
const ONE = "options:\n  - key: a\n    label: A";
const many = (n: number) =>
	`options:\n${Array.from({ length: n }, (_, i) => `  - key: k${i}\n    label: L${i}`).join("\n")}`;

const BREAKS: Record<string, (lines: string[], id: string) => string[]> = {
	"no id": (l) => ["::decision", ...l.slice(1)],
	"an id with a dot": (l, id) => [`::decision{#${id}.x}`, ...l.slice(1)],
	"a 65-character id": (l) => [`::decision{#${"a".repeat(65)}}`, ...l.slice(1)],
	"a duplicate id": (l) => [...l, "", ...l],
	"no question": (l) => [l[0]!, ...l.slice(propsAt(l))],
	"a question over 2000 characters": (l) => [l[0]!, "q".repeat(2001), ...l.slice(propsAt(l))],
	"text after the props": (l) => [...l.slice(0, -1), "more text", "::"],
	"two props blocks": (l) => [...l.slice(0, -1), "```yaml [props]", "type: text", "```", "::"],
	"an unclosed props block": (l) => l.filter((x, i) => !(x === "```" && i > propsAt(l))),
	"an unknown prop": (l) => insertProp(l, "colour: red"),
	"a prop given twice": (l) => insertProp(l, "optional: true\noptional: false"),
	"a tab indent": (l) => insertProp(l, "\ttype: choose"),
	"an indented top-level key": (l) => withProps(l, ` type: choose\n${ONE}`),
	"a line with no colon": (l) => withProps(l, `type choose\n${ONE}`),
	"a {…} map": (l) => insertProp(l, "default: {a: 1}"),
	"an unclosed quote": (l) => insertProp(l, 'default: "open'),
	"an unclosed single quote": (l) => withProps(l, `${ONE}\n    why: 'open`),
	"text after a double-quoted value": (l) => withProps(l, `${ONE}\n    why: "x" y`),
	"text after a single-quoted value": (l) => withProps(l, `${ONE}\n    why: 'x' y`),
	"a bad escape": (l) => insertProp(l, 'default: "a\\qb"'),
	"a plain value starting with &": (l) => withProps(l, `${ONE}\n    why: &x`),
	"a plain value holding ': '": (l) => withProps(l, `${ONE}\n    why: a: b`),
	"a key with no value": (l) => withProps(l, "options:\n  - key:\n    label: A"),
	"list items out of line": (l) => withProps(l, `${ONE}\n   - key: b\n    label: B`),
	"an empty list item": (l) => withProps(l, `options:\n  -\n  - key: b\n    label: B`),
	"an unclosed flow list": (l) => withProps(l, `${ONE}\nsettled: [a`),
	"text after a flow list": (l) => withProps(l, `${ONE}\nsettled: [a] x`),
	"an unknown type": (l) => withProps(l, `type: pick\n${ONE}`),
	"a choose with no options": (l) => withProps(l, "type: choose"),
	"options as a scalar": (l) => withProps(l, "options: a"),
	"empty options": (l) => withProps(l, "options: []"),
	"21 options": (l) => withProps(l, many(21)),
	"an option key with a space": (l) => withProps(l, "options:\n  - key: a b\n    label: A"),
	"an unknown option key": (l) => withProps(l, `${ONE}\n    colour: red`),
	"recommended not a boolean": (l) => withProps(l, `${ONE}\n    recommended: yes`),
	"optional not a boolean": (l) => withProps(l, `${ONE}\noptional: yes`),
	"options on a text decision": (l) => withProps(l, `type: text\n${ONE}`),
	"a text decision settled with a list": (l) => withProps(l, "type: text\nsettled: [a, b]"),
	"a default on a choose": (l) => withProps(l, `${ONE}\ndefault: a`),
	"a choose settled with two keys": (l) => withProps(l, `${many(2)}\nsettled: [k0, k1]`),
	"a list mixing values and maps": (l) => withProps(l, `type: multi\n${ONE}\nsettled:\n  - a\n  - key: b`),
	"a list item holding a list": (l) => withProps(l, `type: multi\n${ONE}\nsettled:\n  - [a]`),
	"a scalar prop given a list": (l) => withProps(l, `type: [text]\n${ONE}`),
	"a nested block": (l) => [...l.slice(0, 2), "::decision{#nested}", ...l.slice(2)],
	"no closing ::": (l) => l.slice(0, -1),
	"no props": (l) => l.filter((_, i) => i < propsAt(l) || i === l.length - 1),
	"a duplicate option key": (l) => insertProp(l, "options:\n  - key: a\n    label: A\n  - key: a\n    label: B"),
	"two recommended": (l) =>
		insertProp(
			l,
			"options:\n  - key: a\n    label: A\n    recommended: true\n  - key: b\n    label: B\n    recommended: true",
		),
	"a settled list of non-options": (l) => insertProp(l, "settled: [zz-none, zz-other]"),
	"a missing label": (l) => insertProp(l, "options:\n  - key: a\n    why: no label"),
};

/** Break a block: the insertions may duplicate a prop the block has, which is also an error. */
function breakWith(how: string) {
	return (lines: string[], id: string) => ({
		lines: BREAKS[how]!(lines, id).join("\n").split("\n"),
		how,
	});
}

const breakArb = fc.record({ history: arbitrary, how: fc.constantFrom(...Object.keys(BREAKS)) });
type BrokenHistory = { history: History; how: string };

// ---------------------------------------------------------------- histories and properties

const W = (value: string, style: Style, comment = false): Written => ({ value, style, comment });
const opt = (label: Written, extra: Partial<OptionSpec> = {}): OptionSpec => ({
	label,
	why: undefined,
	recommended: false,
	labelFirst: false,
	...extra,
});
const spec = (extra: Partial<BlockSpec>): BlockSpec => ({
	question: ["Which booking link model for v1?"],
	fenceInQuestion: false,
	type: "choose",
	writeType: true,
	options: [opt(W("One reusable link per show", "plain"))],
	default: undefined,
	settled: undefined,
	optional: false,
	blankBeforeProps: true,
	commentLines: false,
	...extra,
});
const doc = (segments: Segment[], crlf = false, trailingNewline = true): History => ({
	segments,
	crlf,
	trailingNewline,
});

const roundTripStates = [
	"style plain",
	"style double",
	"style single",
	"style literal",
	"style folded",
	"trailing comment",
	"comment line",
	"label first",
	"settled flow",
	"settled flow+comment",
	"settled flow+quoted",
	"settled block",
	"settled scalar",
	"type choose",
	"type multi",
	"type text",
	"fence in question",
	"fenced example",
	"crlf",
	"several blocks",
	"non-ascii",
	"block at end, no newline",
];

const roundTripHistories = {
	arbitrary,
	states: roundTripStates,
	runs: 200,
	fixedSeeds: [82],
	constructed: [
		{
			name: "every scalar style, with comments",
			enters: [
				"style plain",
				"style double",
				"style single",
				"style literal",
				"style folded",
				"trailing comment",
				"comment line",
				"label first",
				"type choose",
				"settled flow",
			],
			build: (): History =>
				doc([
					{
						kind: "block",
						spec: spec({
							commentLines: true,
							options: [
								opt(W("a #b", "plain", true), { why: W("Two lines\nof reason.", "literal") }),
								opt(W("it's fine", "single", true), { labelFirst: true, recommended: true }),
								opt(W("café — ✓ naïve", "folded")),
								opt(W("true", "double", true)),
								opt(W("x", "plain", true)),
							],
							settled: { keys: [1], text: "x", style: "flow" },
						}),
					},
				]),
		},
		{
			name: "multi and text blocks around a fenced example, CRLF",
			enters: [
				"type multi",
				"type text",
				"settled flow+quoted",
				"settled scalar",
				"fenced example",
				"crlf",
				"several blocks",
				"non-ascii",
				"fence in question",
			],
			build: (): History =>
				doc(
					[
						{ kind: "prose", text: "Ünïcode ✓ prose" },
						{
							kind: "block",
							spec: spec({
								type: "multi",
								fenceInQuestion: true,
								options: [opt(W("x", "plain")), opt(W("[bracketed] text", "plain"))],
								settled: { keys: [0, 1], text: "x", style: "flow+quoted" },
							}),
						},
						{ kind: "example" },
						{
							kind: "block",
							spec: spec({
								type: "text",
								default: W("Use: colons", "plain"),
								settled: { keys: [0], text: "Use: colons", style: "scalar" },
								optional: true,
							}),
						},
					],
					true,
				),
		},
		{
			// Round 2 findings: a comment after `>`/`|`, an indent inside `|`, brackets in a comment after [..].
			name: "comments after headers and lists, an indented literal",
			enters: ["settled flow+comment", "style literal", "style folded", "type multi"],
			build: (): History =>
				doc([
					{
						kind: "block",
						spec: spec({
							type: "multi",
							options: [
								opt(W("One reusable link per show", "folded", true), {
									why: W("Steps:\n  1. keep this indent", "literal", true),
								}),
								opt(W("x", "plain")),
							],
							settled: { keys: [1], text: "x", style: "flow+comment" },
						}),
					},
				]),
		},
		{
			name: "a block at the end without a newline",
			enters: ["block at end, no newline", "type choose", "settled block"],
			build: (): History =>
				doc(
					[
						{ kind: "prose", text: "Some prose before." },
						{ kind: "block", spec: spec({ settled: { keys: [0], text: "x", style: "block" } }) },
					],
					false,
					false,
				),
		},
	],
};

const corruptParse = (trace: ReadonlyArray<Observation>, f: (p: Parsed) => Parsed) =>
	// SAFETY: as in `parsedOf`.
	trace.map((o) => (o.checkpoint === "parse" ? { ...o, value: f(o.value as Parsed) } : o));

oracleProperty({
	id: "decision-blocks-round-trip",
	law: {
		statement:
			"A document whose live ::decision blocks are written in the documented YAML subset parses with no errors to exactly those blocks, in order; blocks inside code fences are not live.",
		authority:
			'src/store/decision-blocks.ts module doc (the subset: plain, quoted and block scalars, comments, flow and block lists; "Fence lines inside code blocks are ignored")',
		limits: "No size limits, no {id=…} form, values from a fixed pool of tricky strings.",
	},
	owns: ["src/store/decision-blocks.ts"],
	histories: roundTripHistories,
	resolve: (h: History) => render(h),
	model: (plan: Plan) => plan.blocks,
	reached: (plan: Plan) => plan.states,
	driver,
	check: (plan, obs) => checkRoundTrip(plan, obs),
	calibrations: [
		{
			name: "a label cut at its #",
			law: "round trip",
			history: { constructed: "every scalar style, with comments" },
			corrupt: (trace) =>
				corruptParse(trace, (p) => ({
					...p,
					blocks: p.blocks.map((b) => ({
						...b,
						options: b.options.map((o) => ({ ...o, label: o.label.split(" #")[0]! })),
					})),
				})),
		},
	],
});

oracleProperty({
	id: "decision-blocks-ranges",
	law: {
		statement:
			"Each parsed block's UTF-8 byte range start..end is exactly its text, from ::decision through the closing :: line and its newline, and line is the 1-based line of ::decision.",
		authority:
			'src/protocol/artifacts.ts DecisionBlock (start: "UTF-8 byte offset of the ::decision line"; end: "just past the closing :: line (its newline included)"; line); blood/decide.blood segments cuts the text at them',
		limits: "As for the round-trip law.",
	},
	owns: ["src/store/decision-blocks.ts"],
	histories: roundTripHistories,
	resolve: (h: History) => render(h),
	model: (plan: Plan) => plan.ranges,
	reached: (plan: Plan) => plan.states,
	driver,
	check: (plan, obs) => checkRanges(plan, obs),
	calibrations: [
		{
			name: "end counted in characters",
			law: "ranges",
			history: { constructed: "multi and text blocks around a fenced example, CRLF" },
			corrupt: (trace) => corruptParse(trace, (p) => ({ ...p, slices: p.slices.map((s) => s.slice(0, -1)) })),
		},
	],
});

oracleProperty({
	id: "decision-blocks-refusals",
	law: {
		statement:
			"A block broken in a documented way gives an error naming a line inside it and is not returned; the other blocks still parse (all before it when it is not closed).",
		authority:
			'src/store/decision-blocks.ts module doc ("Anything else is an error naming its line, so a publish fails and the agent fixes the block at once")',
		limits: "One breakage per document, from a fixed catalog.",
	},
	owns: ["src/store/decision-blocks.ts"],
	histories: {
		arbitrary: breakArb,
		states: Object.keys(BREAKS),
		runs: 200,
		fixedSeeds: [82],
		constructed: Object.keys(BREAKS).map((how) => ({
			name: how,
			enters: [how],
			build: (): BrokenHistory => ({
				how,
				history: doc([
					{ kind: "block", spec: spec({}) },
					{ kind: "block", spec: spec({ type: "text" }) },
				]),
			}),
		})),
	},
	resolve: (b: BrokenHistory) => render(b.history, breakWith(b.how)),
	model: (plan: Plan) => plan.broken,
	reached: (plan: Plan) => (plan.broken ? [plan.broken.how] : []),
	driver,
	check: (plan, obs) => (plan.broken ? checkRefusal(plan, obs) : pass),
	calibrations: [
		{
			name: "the error names the line after the block",
			law: "refusals",
			history: { constructed: "an unknown prop" },
			corrupt: (trace) => corruptParse(trace, (p) => ({ ...p, errors: ["line 999: x"] })),
		},
	],
});
