/*
This oracle owns the browser context block's round trip, checked on what Dispatch reads back
(`splitBrowserContext`) from a message the side panel composed (`composeMessage`): the typed text,
the page URL, and the matched captains. It owns `src/browser/context-block.ts` and
`browser/src/context.ts#composeMessage`.

```ts
const sent = composeMessage({ url, title, elements: [], hints: [{ captainId: "acme", name: "Acme", why: "deployment URL https://acme.dev" }] }, "Make it violet.")
splitBrowserContext(sent)
// → { body: "Make it violet.", url, hints: [{ captainId: "acme", name: "Acme", why: "deployment URL https://acme.dev" }], block }
```

Why does it matter that the hint survives? Dispatch keeps only hints whose `captainId` is a known
captain (dispatch.ts `browser.hints.filter(…known.has(h.captainId))`), and gives their names to the
classifier as the page's match. A hint read back with the wrong id is silently dropped, or worse,
names another captain.

The mechanism: the block is lines; each hint is one line `- Matched captain (hint): <name>
[<captainId>], by <why>[; project dir <dir>]`, with name and why flattened to one line. The parser
reads it with a regular expression whose name group is lazy, so the first ` [<id>], by ` in the line
ends the name. A name that itself contains ` [x], by ` therefore ends early.

Law *round trip*: for every typed text, URL, and up to three hints (captain ids are slugs as
`slugify` makes them; names are non-empty and trimmed with whitespace collapsed, as
`captain.create` stores them; whys are any one-line text without `; project dir `), the parts read
back are the typed text trimmed, the URL, and the hints in order with id, name and why unchanged.
Authority: the module's doc comment ("Dispatch's router splits the block off … gives the hint to the
classifier") and DESIGN.md "Browser extension".

The model is the input itself (the identity a round trip owes). Histories draw names from words that
include brackets, commas and `by`, so the parser's separators occur inside names.

Two open defects break the law (see the findings report): a name holding ` [id], by ` (the lazy name
group), and a block-first message whose text starts a paragraph with `[browser] ` (`lastIndexOf` takes
the text for the block). Their inputs are generated only with `ORACLE_KNOWN_FAILING=1`
(`mise run oracles:known-failing`), so the default run passes and the gap check can judge mutants.

Limits: no picked elements or console errors in the block (their lines never match the hint or URL
prefix), URLs from `fc.webUrl()`, and `why` never contains `; project dir ` (production strips
from it on purpose).
*/

import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { composeMessage, formatContextBlock } from "../../browser/src/context.ts";
import {
	BROWSER_HEADER,
	type CaptainHint,
	NO_HINT_LINE,
	splitBrowserContext,
} from "../../src/browser/context-block.ts";

interface History {
	/** The block before the text (as panels put it before Dispatch routing) instead of after. */
	blockFirst: boolean;
	body: string[];
	url: string;
	hints: Array<{ captainId: string[]; name: string[]; why: string[]; projectDir: string }>;
}

const NAME_WORDS = ["Acme", "site", "[beta]", "[v2],", "by", "Docs", "&", "(old)", "x", "[", "]", ",", "日本"];
const WHY_WORDS = [
	"deployment",
	"URL",
	"https://acme.dev",
	"dev",
	"server",
	"cwd",
	"/Users/me/Code/a",
	"(port",
	"5173)",
	"[x]",
	"by",
];
const BODY_WORDS = ["Make", "it", "violet.", "@ops", "[browser]", "\n", "\n\n", "ok"];

/**
 * Whether to generate the inputs that hit the two open defects (a name holding ` [id], by `; a block-first
 * message whose text starts a paragraph with `[browser] `). Off by default so the gap check can judge
 * mutants; `mise run oracles:known-failing` turns it on and the law fails on both.
 */
const DEFECTS = process.env.ORACLE_KNOWN_FAILING === "1";
const SEPARATOR = /\[[^\]\s]+\], by /;
const hitsDefect = (h: History): boolean => {
	const body = h.body.join(" ").trim();
	return (
		h.hints.some((x) => SEPARATOR.test(`${x.name.join(" ")} `)) ||
		(h.blockFirst && (body.startsWith("[browser] ") || body.includes("\n\n[browser] ")))
	);
};

const generated: fc.Arbitrary<History> = fc.record({
	blockFirst: fc.boolean(),
	body: fc.array(fc.constantFrom(...BODY_WORDS), { maxLength: 6 }),
	url: fc.webUrl(),
	hints: fc.array(
		fc.record({
			captainId: fc.array(fc.constantFrom("acme", "site", "v2", "x"), { minLength: 1, maxLength: 2 }),
			name: fc.array(fc.constantFrom(...NAME_WORDS), { minLength: 1, maxLength: 4 }),
			why: fc.array(fc.constantFrom(...WHY_WORDS), { minLength: 1, maxLength: 4 }),
			projectDir: fc.constantFrom("", "/Users/me/Code/acme"),
		}),
		{ maxLength: 3 },
	),
});
const arbitrary = DEFECTS ? generated : generated.filter((h) => !hitsDefect(h));

interface Plan {
	blockFirst: boolean;
	body: string;
	url: string;
	hints: CaptainHint[];
}

function resolve(h: History): Plan {
	return {
		blockFirst: h.blockFirst,
		body: h.body.join(" "),
		url: h.url,
		hints: h.hints.map((x) => ({
			captainId: x.captainId.join("-"),
			name: x.name.join(" "),
			why: x.why.join(" "),
			...(x.projectDir ? { projectDir: x.projectDir } : {}),
		})),
	};
}

type Readback = {
	body: string;
	url: string | null;
	hints: Array<{ captainId: string; name: string; why: string }>;
} | null;

function model(plan: Plan): Readback {
	return {
		body: plan.body.trim(),
		url: plan.url,
		hints: plan.hints.map(({ captainId, name, why }) => ({ captainId, name, why })),
	};
}

function reached(plan: Plan): string[] {
	const states = [plan.hints.length > 0 ? "hinted" : "no-hint"];
	if (plan.hints.some((h) => SEPARATOR.test(`${h.name} `))) states.push("separator-in-name");
	if (plan.blockFirst && plan.body.trim().startsWith("[browser] ")) states.push("text-like-a-block");
	if (!plan.body.trim()) states.push("empty-body");
	if (plan.hints.some((h) => h.projectDir)) states.push("project-dir");
	states.push(plan.blockFirst ? "block-first" : "block-last");
	return states;
}

/**
 * Sends the page the way the side panel does (block last, `composeMessage`) or block first, then reads it
 * back. Records the read-back parts and, at "block", the block read back beside the block sent.
 */
function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
	try {
		const page = { url: plan.url, title: "Page", elements: [], hints: plan.hints };
		const sentBlock = formatContextBlock(page);
		const body = plan.body.trim();
		const sent = plan.blockFirst ? (body ? `${sentBlock}\n\n${body}` : sentBlock) : composeMessage(page, plan.body);
		const parts = splitBrowserContext(sent);
		observe("readback", parts ? { body: parts.body, url: parts.url ?? null, hints: parts.hints } : null);
		observe("block", { sent: sentBlock, read: parts?.block ?? null });
	} catch (error) {
		observe("readback", { threw: String(error) });
	}
}

const readback = (obs: ReadonlyArray<Observation>) => obs.find((o) => o.checkpoint === "readback")?.value;

/**
 * The block law: the block read back is the block sent, which starts with the header, has the URL line,
 * and has the "none" hint line exactly when there is no hint.
 */
function checkBlock(plan: Plan, obs: ReadonlyArray<Observation>) {
	// SAFETY: the driver records this shape at "block"; a missing one is a throw, judged at "readback".
	const b = obs.find((o) => o.checkpoint === "block")?.value as { sent: string; read: string | null } | undefined;
	if (!b) return pass;
	const lines = b.sent.split("\n");
	return (
		differs("block", "block", b.read, b.sent, "the block read back is not the block sent") ??
		differs("block", "block", lines[0], BROWSER_HEADER, "the block does not start with the header") ??
		differs("block", "block", lines[1], `- URL: ${plan.url}`, "the URL line is not second") ??
		differs("block", "block", lines.includes(NO_HINT_LINE), plan.hints.length === 0, "the none line ≠ no hints") ??
		pass
	);
}

const hint = (captainId: string[], name: string[], why: string[], projectDir = "") => ({
	captainId,
	name,
	why,
	projectDir,
});

/** Histories on the open defects, only with ORACLE_KNOWN_FAILING=1 (see `DEFECTS`). */
const defectHistories = [
	{
		name: "a name that holds the separator",
		enters: ["hinted", "separator-in-name", "block-last"],
		build: (h: History): History => ({
			...h,
			blockFirst: false,
			hints: [hint(["acme"], ["Docs", "[v2],", "by", "Acme"], ["deployment"])],
		}),
	},
	{
		name: "block first, text that starts like a block",
		enters: ["no-hint", "block-first", "text-like-a-block"],
		build: (h: History): History => ({
			...h,
			blockFirst: true,
			body: ["[browser]", "Make", "it", "violet."],
			hints: [],
		}),
	},
];

const withBlockLaw = (plan: Plan, obs: ReadonlyArray<Observation>, expected: Readback) =>
	differs("readback", "round trip", readback(obs), expected, "the read-back differs") ?? checkBlock(plan, obs);

oracleProperty({
	id: "browser-context-round-trip",
	law: {
		statement:
			"For every typed text, URL and up to three captain hints, splitBrowserContext(composeMessage(page, text)) reads back the trimmed text, the URL, and each hint's captainId, name and why unchanged, in order.",
		authority:
			'src/browser/context-block.ts module doc (the router splits the block off and gives the hint to the classifier); DESIGN.md "Browser extension"',
		limits:
			"No picked elements or console errors; why never contains '; project dir '; names are as captain.create stores them (non-empty, trimmed, one line).",
	},
	owns: ["src/browser/context-block.ts", "browser/src/context.ts#composeMessage"],
	histories: {
		arbitrary,
		states: [
			"hinted",
			"no-hint",
			"empty-body",
			"project-dir",
			"block-first",
			"block-last",
			...(DEFECTS ? ["separator-in-name", "text-like-a-block"] : []),
		],
		runs: 200,
		fixedSeeds: [61],
		constructed: [
			{
				name: "two hints with a project dir",
				enters: ["hinted", "project-dir", "block-last"],
				build: (h: History): History => ({
					...h,
					blockFirst: false,
					body: ["Make", "it", "violet."],
					hints: [
						hint(["acme"], ["Acme", "site"], ["dev", "server", "cwd", "/Users/me/Code/a"], "/Users/me/Code/acme"),
						hint(["x"], ["Docs"], ["by"]),
					],
				}),
			},
			{
				name: "no hint and no text",
				enters: ["no-hint", "empty-body", "block-last"],
				build: (h: History): History => ({ ...h, blockFirst: false, body: [], hints: [] }),
			},
			{
				name: "block first, then text",
				enters: ["hinted", "block-first"],
				build: (h: History): History => ({
					...h,
					blockFirst: true,
					body: ["Make", "it", "violet."],
					hints: [hint(["acme"], ["Acme"], ["deployment"])],
				}),
			},
			...(DEFECTS ? defectHistories : []),
		],
	},
	resolve,
	model,
	reached,
	driver,
	check: (plan, obs, expected) => withBlockLaw(plan, obs, expected),
	calibrations: [
		{
			name: "a hint's id lost",
			law: "round trip",
			history: { constructed: "two hints with a project dir" },
			corrupt: (trace) =>
				trace.map((o) => {
					// SAFETY: the driver records a Readback at this checkpoint.
					const r = o.value as Readback;
					return o.checkpoint === "readback" && r ? { ...o, value: { ...r, hints: r.hints.slice(1) } } : o;
				}),
		},
		{
			name: "the block left in the body",
			law: "round trip",
			history: { constructed: "no hint and no text" },
			corrupt: (trace) =>
				trace.map((o) => {
					// SAFETY: as above.
					const r = o.value as Readback;
					return o.checkpoint === "readback" && r ? { ...o, value: { ...r, body: "[browser] Sent" } } : o;
				}),
		},
		{
			name: "the block read back cut short",
			law: "block",
			history: { constructed: "block first, then text" },
			corrupt: (trace) =>
				trace.map((o) => {
					// SAFETY: the driver records this shape at "block".
					const b = o.value as { sent: string; read: string | null };
					return o.checkpoint === "block" ? { ...o, value: { ...b, read: b.read?.split("\n")[0] ?? null } } : o;
				}),
		},
	],
});
