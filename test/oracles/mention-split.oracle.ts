/*
This oracle owns the mention split's promise, checked on what `splitByMentions(text, captains)`
returns for a message whose lines start with captain mentions: the shared preamble, then one part
per captain holding that captain's lines verbatim, with its delivery mode. It owns
`src/extension/dispatch/split.ts#splitByMentions` and `#maskCode`.

```ts
splitByMentions("Context.\n@ops rotate keys\n@board ship it", captains)
// → { preamble: "Context.", parts: [ops: "rotate keys", board: "ship it"] }
// → parts in first-mention order, modes from `!steer` after a mention, else from a leading one
splitByMentions("See `😀😀` first.\n@ops rotate keys\n@board ship it", captains)
// → the same split: code is masked for finding mentions, never shifts the cut
splitByMentions("@ops rotate keys", captains) // → undefined: one captain is no split
```

Why can an emoji in a code span move a cut? Mentions are found in a copy of the text with code
blanked out (the mask) so that `` `@board` `` is not a split point, and the cut positions found in
the mask are then applied to the original text. That only works when the mask keeps every UTF-16
offset: a character outside the Basic Multilingual Plane is two code units, so blanking it to one
space shifts every later cut left by one.

The mechanism has three parts: the mask, the split points (a mention at the start of a line, after
an optional list marker), and runs (consecutive split points for one captain are one segment, so
only the run's first mention and its directives are removed; a captain's separate runs merge with
a blank line between). DESIGN.md "Split messages" is the authority: "A segment runs to the next
split point of a different captain; one captain's segments merge (blank line between); a mention
with an empty body is dropped. Fewer than two captains left: no split. Text before the first split
point is a preamble prefixed to every part … `!steer`/`!queue` after a mention sets that part's
mode; one before the first mention is the default for the rest."

Laws. *Segments*: for every message of preamble lines and mention lines, the result is undefined
exactly when fewer than two captains keep a non-empty segment, and otherwise its preamble and its
parts (captain and segment, in first-mention order) are those the runs predict, every character of
the original text kept. A caller that breaks it sends a captain a segment with the wrong first or
last characters (a sentence's tail goes to the next captain). *Modes*: each part's mode is the
first mode given after a mention of that captain whose run has a body, else the leading one.

The model builds the expected split from the history's structure (which line names which captain)
and never scans the rendered text. Histories draw words, inline code spans over an alphabet with
astral characters, combining marks and `@`/`.` inside code, list markers, case variants of the
captains' ids and alias, and directives. The driver records the split with captains reduced to ids.

Limits: no fenced code blocks, no sentence-start mentions (`a. @ops`), no mid-line mentions outside
code, and no ambiguous or unknown names (they cancel or create; other code owns that). Code span
content comes from a fixed alphabet of 16 characters rather than every string.
*/

import { type Calibration, differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import type { RouteCaptain } from "../../src/extension/dispatch/router.ts";
import { splitByMentions } from "../../src/extension/dispatch/split.ts";

const CAPTAINS: RouteCaptain[] = [
	{ id: "ops", name: "Ops", purpose: "", needsYou: [] },
	{ id: "board", name: "Board", purpose: "", needsYou: [] },
	{ id: "site", name: "Docs Site", alias: "docs", purpose: "", needsYou: [] },
];
/** How a line may write each captain's mention (all resolve to exactly that captain). */
const SPELLINGS = [
	["ops", "Ops", "OPS"],
	["board", "Board"],
	["docs", "site"],
] as const;

type Token = { word: string } | { code: string };
type Mode = "" | "!queue" | "!steer";
interface MentionLine {
	captain: number;
	spelling: number;
	marker: string;
	mode: Mode;
	body: Token[];
}
interface History {
	lead: Mode;
	preamble: Token[][];
	lines: MentionLine[];
}

const WORDS = ["fix", "the", "build", "ship", "it", "now.", "ok?", "déjà", "日本", "😀", "e2e"];
/** Code span content: astral characters, a ZWJ sequence, a combining mark, and mention-like text. */
const CODE_UNITS = ["a", " ", "@", "ops", ".", "!", "😀", "𝒳", "👩‍💻", "e\u0301", "中", "🇫🇷", "x", "-", "?", "@board"];

const token: fc.Arbitrary<Token> = fc.oneof(
	{ arbitrary: fc.record({ word: fc.constantFrom(...WORDS) }), weight: 3 },
	{
		arbitrary: fc.record({ code: fc.string({ unit: fc.constantFrom(...CODE_UNITS), minLength: 1, maxLength: 4 }) }),
		weight: 1,
	},
);
const mode = fc.constantFrom<Mode>("", "!queue", "!steer");
const arbitrary: fc.Arbitrary<History> = fc.record({
	lead: mode,
	preamble: fc.array(fc.array(token, { minLength: 1, maxLength: 4 }), { maxLength: 2 }),
	lines: fc.array(
		fc.record({
			captain: fc.nat(2),
			spelling: fc.nat(2),
			marker: fc.constantFrom("", "- ", "* ", "1. ", "  "),
			mode,
			body: fc.array(token, { maxLength: 4 }),
		}),
		{ minLength: 1, maxLength: 5 },
	),
});

const renderTokens = (tokens: readonly Token[]): string =>
	tokens.map((t) => ("word" in t ? t.word : `\`${t.code}\``)).join(" ");
const spelling = (l: MentionLine): string => {
	const forms = SPELLINGS[l.captain]!;
	return forms[l.spelling % forms.length]!;
};
const renderLine = (l: MentionLine): string =>
	[`${l.marker}@${spelling(l)}`, l.mode, renderTokens(l.body)].filter(Boolean).join(" ");

interface Plan {
	history: History;
	text: string;
}
function resolve(history: History): Plan {
	const head = history.preamble.map(renderTokens);
	if (history.lead) head[0] = head.length > 0 ? `${history.lead} ${head[0]}` : history.lead;
	return { history, text: [...head, ...history.lines.map(renderLine)].join("\n") };
}

interface ExpectedPart {
	captain: string;
	segment: string;
	mode: string | null;
}
type Expected = { preamble: string; parts: ExpectedPart[] } | null;

/** The split the runs predict, from the history's structure. */
function model(plan: Plan): Expected {
	const { lines, lead, preamble } = plan.history;
	const byCaptain = new Map<number, { segments: string[]; mode: Mode }>();
	for (let i = 0; i < lines.length; ) {
		let j = i + 1;
		while (j < lines.length && lines[j]!.captain === lines[i]!.captain) j++;
		// A run: the first line's body, then the run's later lines as typed.
		const first = lines[i]!;
		const segment = [renderTokens(first.body), ...lines.slice(i + 1, j).map(renderLine)].join("\n").trim();
		if (segment) {
			const entry = byCaptain.get(first.captain) ?? { segments: [], mode: "" };
			entry.segments.push(segment);
			if (!entry.mode) entry.mode = first.mode;
			byCaptain.set(first.captain, entry);
		}
		i = j;
	}
	if (new Set(lines.map((l) => l.captain)).size < 2 || byCaptain.size < 2) return null;
	const modeName = (m: Mode): string | null => (m ? m.slice(1) : null);
	return {
		preamble: preamble.map(renderTokens).join("\n"),
		parts: [...byCaptain].map(([c, e]) => ({
			captain: CAPTAINS[c]!.id,
			segment: e.segments.join("\n\n"),
			mode: modeName(e.mode || lead),
		})),
	};
}

function reached(plan: Plan, _trace: unknown, expected: Expected): string[] {
	const { history } = plan;
	const states = [expected ? "split" : "no-split"];
	const tokens = [...history.preamble.flat(), ...history.lines.flatMap((l) => l.body)];
	if (tokens.some((t) => "code" in t && /[\u{10000}-\u{10FFFF}]/u.test(t.code))) states.push("astral-code");
	const { lines } = history;
	if (lines.some((l, i) => i > 0 && lines[i - 1]!.captain === l.captain)) states.push("same-captain-run");
	if (
		lines.some(
			(l, i) =>
				i >= 2 && lines[i - 1]!.captain !== l.captain && lines.slice(0, i - 1).some((p) => p.captain === l.captain),
		)
	)
		states.push("captain-revisited");
	if (history.lead) states.push("lead-mode");
	if (lines.some((l) => l.mode)) states.push("line-mode");
	if (lines.some((l) => l.marker.trim())) states.push("list-marker");
	return states;
}

function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
	try {
		const split = splitByMentions(plan.text, CAPTAINS);
		observe(
			"split",
			split
				? {
						preamble: split.preamble,
						parts: split.parts.map((p) => ({
							captain: p.target.kind === "captain" ? p.target.captain.id : `new:${p.target.name}`,
							segment: p.segment,
							mode: p.mode ?? null,
						})),
					}
				: null,
		);
	} catch (error) {
		observe("split", { threw: String(error) });
	}
}

const observed = (obs: ReadonlyArray<Observation>): Expected =>
	// SAFETY: the driver records exactly this shape (or a `threw` object, which then differs).
	obs.find((o) => o.checkpoint === "split")?.value as Expected;
/** A split without its modes; anything else (a `threw` record) as it is, so the comparison reports it. */
const withoutModes = (s: Expected) =>
	s && Array.isArray(s.parts)
		? { preamble: s.preamble, parts: s.parts.map((p) => ({ captain: p.captain, segment: p.segment })) }
		: s;

const constructed = [
	{
		name: "astral characters in a preamble code span",
		enters: ["split", "astral-code"],
		build: (): History => ({
			lead: "",
			preamble: [[{ word: "the" }, { code: "😀😀" }, { word: "now." }]],
			lines: [
				{ captain: 0, spelling: 0, marker: "", mode: "", body: [{ word: "fix" }, { word: "the" }, { word: "build" }] },
				{ captain: 1, spelling: 0, marker: "", mode: "", body: [{ word: "ship" }, { word: "it" }] },
			],
		}),
	},
	{
		name: "astral characters in a part's code span",
		enters: ["split", "astral-code"],
		build: (): History => ({
			lead: "",
			preamble: [],
			lines: [
				{ captain: 2, spelling: 0, marker: "", mode: "", body: [{ code: "𝒳" }, { word: "fix" }] },
				{ captain: 0, spelling: 1, marker: "- ", mode: "", body: [{ word: "ok?" }] },
				{ captain: 1, spelling: 1, marker: "- ", mode: "", body: [{ code: "🇫🇷@board" }] },
			],
		}),
	},
	{
		name: "a run and a revisit",
		enters: ["split", "same-captain-run", "captain-revisited", "line-mode"],
		build: (): History => ({
			lead: "",
			preamble: [],
			lines: [
				{ captain: 0, spelling: 0, marker: "", mode: "", body: [{ word: "fix" }] },
				{ captain: 0, spelling: 2, marker: "", mode: "", body: [{ word: "the" }] },
				{ captain: 1, spelling: 0, marker: "", mode: "", body: [{ word: "ship" }] },
				{ captain: 0, spelling: 0, marker: "", mode: "!steer", body: [{ word: "now." }] },
			],
		}),
	},
	{
		name: "a leading mode and a list",
		enters: ["split", "lead-mode", "line-mode", "list-marker"],
		build: (): History => ({
			lead: "!steer",
			preamble: [[{ word: "ok?" }]],
			lines: [
				{ captain: 1, spelling: 0, marker: "1. ", mode: "!queue", body: [{ word: "build" }] },
				{ captain: 2, spelling: 1, marker: "1. ", mode: "", body: [{ word: "it" }] },
			],
		}),
	},
	{
		name: "an empty part leaves one captain",
		enters: ["no-split"],
		build: (): History => ({
			lead: "",
			preamble: [],
			lines: [
				{ captain: 0, spelling: 0, marker: "", mode: "", body: [{ word: "fix" }] },
				{ captain: 1, spelling: 0, marker: "", mode: "", body: [] },
			],
		}),
	},
];

const histories = {
	arbitrary,
	states: [
		"split",
		"no-split",
		"astral-code",
		"same-captain-run",
		"captain-revisited",
		"lead-mode",
		"line-mode",
		"list-marker",
	],
	runs: 200,
	fixedSeeds: [61],
	constructed,
};

const segmentCalibrations: Array<Calibration<History, Plan>> = [
	{
		name: "a cut one code unit early",
		law: "segments",
		history: { constructed: "a run and a revisit" },
		corrupt: (trace) =>
			trace.map((o) => {
				const s = o.value as Expected;
				if (o.checkpoint !== "split" || !s) return o;
				const [a, b, ...rest] = s.parts;
				return { ...o, value: { ...s, parts: [{ ...a!, segment: a!.segment.slice(0, -1) }, b!, ...rest] } };
			}),
	},
	{
		name: "parts in captain order instead of mention order",
		law: "segments",
		history: { constructed: "a leading mode and a list" },
		corrupt: (trace) =>
			trace.map((o) => {
				const s = o.value as Expected;
				if (o.checkpoint !== "split" || !s) return o;
				return { ...o, value: { ...s, parts: [...s.parts].reverse() } };
			}),
	},
	{
		name: "a split where none is owed",
		law: "segments",
		history: { constructed: "an empty part leaves one captain" },
		corrupt: (trace) =>
			trace.map((o) =>
				o.checkpoint === "split"
					? { ...o, value: { preamble: "", parts: [{ captain: "ops", segment: "fix", mode: null }] } }
					: o,
			),
	},
];

oracleProperty({
	id: "mention-split-segments",
	law: {
		statement:
			"For every message of preamble lines and captain-mention lines, splitByMentions returns the preamble and, in first-mention order, one part per captain whose segment is its runs' text as typed (each run's first mention and directive removed, runs joined by a blank line), or undefined when fewer than two captains keep a non-empty segment.",
		authority:
			'DESIGN.md "Split messages" (Mention split) and the rule in the header of src/extension/dispatch/split.ts',
		limits:
			"Line-start mentions only (no sentence starts, fences, ambiguous or unknown names); code content from a 16-character alphabet.",
	},
	owns: ["src/extension/dispatch/split.ts#splitByMentions", "src/extension/dispatch/split.ts#maskCode"],
	histories,
	resolve,
	model,
	reached,
	driver,
	check: (_plan, obs, expected) =>
		differs("split", "segments", withoutModes(observed(obs)), withoutModes(expected), "the split differs") ?? pass,
	calibrations: segmentCalibrations,
});

oracleProperty({
	id: "mention-split-modes",
	law: {
		statement:
			"For every split message, each part's mode is the first !queue/!steer written after a mention of that captain whose run has a body, else the message's leading one, else none.",
		authority:
			'DESIGN.md "Split messages": "`!steer`/`!queue` after a mention sets that part\'s mode; one before the first mention is the default for the rest."',
		limits: "As for the segments law; a message that is not split has no modes to judge.",
	},
	owns: ["src/extension/dispatch/split.ts#splitByMentions"],
	histories,
	resolve,
	model,
	reached,
	driver,
	check: (_plan, obs, expected) => {
		const actual = observed(obs);
		// The segments law judges whether there is a split, and a throw.
		if (!actual || !expected || !Array.isArray(actual.parts)) return pass;
		return (
			differs(
				"split",
				"modes",
				actual.parts.map((p) => [p.captain, p.mode]),
				expected.parts.map((p) => [p.captain, p.mode]),
				"a part's delivery mode differs",
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "the leading mode ignored",
			law: "modes",
			history: { constructed: "a leading mode and a list" },
			corrupt: (trace) =>
				trace.map((o) => {
					const s = o.value as Expected;
					if (o.checkpoint !== "split" || !s) return o;
					return {
						...o,
						value: { ...s, parts: s.parts.map((p) => ({ ...p, mode: p.mode === "steer" ? null : p.mode })) },
					};
				}),
		},
	],
});
