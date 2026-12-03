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

Limits: no picked elements or console errors in the block (their lines never match the hint or URL
prefix), URLs from `fc.webUrl()`, and `why` never contains `; project dir ` (production strips
from it on purpose).
*/

import { differs, type Observation, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { composeMessage } from "../../browser/src/context.ts";
import { type CaptainHint, splitBrowserContext } from "../../src/browser/context-block.ts";

interface History {
	body: string[];
	url: string;
	hints: Array<{ captainId: string[]; name: string[]; why: string[]; projectDir: string }>;
}

const NAME_WORDS = ["Acme", "site", "[beta]", "[v2],", "by", "Docs", "&", "(old)", "x", "[", "]", ",", "日本"];
const WHY_WORDS = ["deployment", "URL", "https://acme.dev", "dev", "server", "cwd", "/Users/me/Code/a", "(port", "5173)", "[x]", "by"];
const BODY_WORDS = ["Make", "it", "violet.", "@ops", "[browser]", "\n", "\n\n", "ok"];

const arbitrary: fc.Arbitrary<History> = fc.record({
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

interface Plan {
	body: string;
	url: string;
	hints: CaptainHint[];
}

function resolve(h: History): Plan {
	return {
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

type Readback = { body: string; url: string | null; hints: Array<{ captainId: string; name: string; why: string }> } | null;

function model(plan: Plan): Readback {
	return {
		body: plan.body.trim(),
		url: plan.url,
		hints: plan.hints.map(({ captainId, name, why }) => ({ captainId, name, why })),
	};
}

function reached(plan: Plan): string[] {
	const states = [plan.hints.length > 0 ? "hinted" : "no-hint"];
	if (plan.hints.some((h) => /\[\S+\], by /.test(` ${h.name}`))) states.push("separator-in-name");
	if (!plan.body.trim()) states.push("empty-body");
	if (plan.hints.some((h) => h.projectDir)) states.push("project-dir");
	return states;
}

function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
	const sent = composeMessage({ url: plan.url, title: "Page", elements: [], hints: plan.hints }, plan.body);
	const parts = splitBrowserContext(sent);
	observe("readback", parts ? { body: parts.body, url: parts.url ?? null, hints: parts.hints } : null);
}

const readback = (obs: ReadonlyArray<Observation>) => obs.find((o) => o.checkpoint === "readback")?.value;

const hint = (captainId: string[], name: string[], why: string[], projectDir = "") => ({ captainId, name, why, projectDir });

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
		states: ["hinted", "no-hint", "separator-in-name", "empty-body", "project-dir"],
		runs: 200,
		fixedSeeds: [61],
		constructed: [
			{
				name: "two hints with a project dir",
				enters: ["hinted", "project-dir"],
				build: (h: History): History => ({
					...h,
					body: ["Make", "it", "violet."],
					hints: [hint(["acme"], ["Acme", "site"], ["dev", "server", "cwd", "/Users/me/Code/a"], "/Users/me/Code/acme"), hint(["x"], ["Docs"], ["by"])],
				}),
			},
			{
				name: "a name that holds the separator",
				enters: ["hinted", "separator-in-name"],
				build: (h: History): History => ({ ...h, hints: [hint(["acme"], ["Docs", "[v2],", "by", "Acme"], ["deployment"])] }),
			},
			{
				name: "no hint and no text",
				enters: ["no-hint", "empty-body"],
				build: (h: History): History => ({ ...h, body: [], hints: [] }),
			},
		],
	},
	resolve,
	model,
	reached,
	driver,
	check: (_plan, obs, expected) => differs("readback", "round trip", readback(obs), expected, "the read-back differs") ?? pass,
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
	],
});
