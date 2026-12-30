// The steps of `mise run app:try` (scripts/app-try/steps.ts): how a script is read, and what a name means.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { aim, type Element, type Look, parseKey, parseScript, says } from "../scripts/app-try/steps.ts";

const FLOWS = join(import.meta.dirname, "../blood/try");
const steps = (text: string) => parseScript(text).steps.map(({ line, source, ...s }) => s);

test("each step is read", () => {
	assert.deepEqual(steps('click "Board"\nright-click button "Board" #2 in "Helm"\nhover 30,40 in "Helm visitor 1"'), [
		{ do: "click", target: { kind: "name", name: "Board" } },
		{ do: "right-click", target: { kind: "name", name: "Board", role: "button", nth: 2, window: "Helm" } },
		{ do: "hover", target: { kind: "at", x: 30, y: 40, window: "Helm visitor 1" } },
	]);
	assert.deepEqual(steps('scroll down 200 "Feed"\ndrag left 60 10,20\nwait 50\nclose\nminimise "Other"\ndock'), [
		{ do: "scroll", direction: "down", by: 200, target: { kind: "name", name: "Feed" } },
		{ do: "drag", direction: "left", by: 60, target: { kind: "at", x: 10, y: 20 } },
		{ do: "wait", ms: 50 },
		{ do: "close", window: "Helm" },
		{ do: "minimise", window: "Other" },
		{ do: "dock" },
	]);
	assert.deepEqual(
		steps(
			'expect "a"\nexpect no "b"\nexpect window "Helm" front\nexpect clipboard "c"\nexpect log "d"\nexpect cursor hand',
		),
		[
			{ do: "expect", there: true, text: "a" },
			{ do: "expect", there: false, text: "b" },
			{ do: "expect-window", window: "Helm", state: "front" },
			{ do: "expect-clipboard", text: "c" },
			{ do: "expect-log", text: "d" },
			{ do: "expect-cursor", text: "hand" },
		],
	);
});

test("quotes, comments and the start line", () => {
	const s = parseScript('# what it is for\nstart visitors=2 size=900x700 light\n\n  type "a \\"b\\" # c\\n"  # why\n');
	assert.deepEqual(s.options, ["--visitors", "2", "--size", "900x700", "--light"]);
	assert.equal(s.steps.length, 1);
	assert.equal(s.steps[0]!.line, 4);
	assert.deepEqual(steps('type "a \\"b\\" # c\\n"  # why'), [{ do: "type", text: 'a "b" # c\n' }]);
});

test("what is wrong is said, with its line", () => {
	const cases: [string, RegExp][] = [
		["", /there are no steps/],
		["tap 1,2", /line 1: no step "tap"/],
		["click", /what to act on is missing/],
		['click "Board', /not closed/],
		['click "Board" now', /"now" is not expected here/],
		['click "Board" #0', /"#0" is not expected here/],
		['click "Board" in', /window's title is missing/],
		["type hello", /the text is missing/],
		["key hyper+a", /no modifier "hyper"/],
		["key constructor", /no key "constructor"/],
		['scroll 200 "Feed"', /which way/],
		["wait 60000", /at most 10000/],
		['expect window "Helm" open', /shown, hidden, minimised or front/],
		["dock\nstart light", /line 2: start comes once/],
		["start colour=red\ndock", /start has no option "colour=red"/],
		["tap\ndock\npoke", /line 1:[\s\S]*line 3:/],
	];
	for (const [text, why] of cases) assert.throws(() => parseScript(text), why, text);
});

test("keys have macOS's codes", () => {
	assert.deepEqual(parseKey("cmd+a"), { code: 0, chars: "a", plain: "a", mods: 1 << 20 });
	assert.deepEqual(parseKey("cmd+shift+f"), { code: 3, chars: "F", plain: "f", mods: (1 << 20) | (1 << 17) });
	assert.equal(parseKey("return").code, 36);
	for (const [name, code] of [
		["c", 8],
		["v", 9],
		["1", 18],
		["0", 29],
		["p", 35],
		["l", 37],
		["m", 46],
		[",", 43],
		[".", 47],
		["/", 44],
	] as const)
		assert.equal(parseKey(name).code, code, name);
});

const el = (
	depth: number,
	role: string,
	label: string,
	box: [number, number, number, number],
	more: Partial<Element> = {},
): Element => ({
	win: 1,
	depth,
	role: `AX${role}`,
	label,
	value: "",
	x: box[0],
	y: box[1],
	w: box[2],
	h: box[3],
	enabled: true,
	...more,
});
const look: Look = {
	windows: [
		{ id: 1, title: "Helm", w: 400, h: 300, seen: true, minimised: false, key: true },
		{ id: 2, title: "Helm visitor 1", w: 64, h: 72, seen: true, minimised: false, key: false },
	],
	elements: [
		el(0, "Group", "", [0, 0, 400, 300]),
		el(1, "Button", "Board", [10, 10, 100, 20]),
		el(2, "StaticText", "", [12, 12, 40, 14], { value: "Board" }),
		el(1, "ScrollArea", "", [0, 100, 400, 100]),
		el(2, "Button", "Half out", [0, 180, 100, 40]),
		el(2, "Button", "Scrolled away", [0, 220, 100, 20]),
		el(1, "Button", "Send", [300, 270, 50, 20], { enabled: false }),
		el(1, "Button", "Open", [0, 40, 50, 20]),
		el(1, "Button", "Open", [0, 70, 50, 20]),
		el(0, "Group", "warp needs you: x", [0, 0, 64, 72], { win: 2 }),
	],
};
const at = (name: string, more = {}) => {
	const a = aim(look, { kind: "name", name, ...more });
	return typeof a === "string" ? a : [a.win.title, a.x, a.y];
};

test("a name finds its element, in its window", () => {
	// The button, and not also the text on it.
	assert.deepEqual(at("Board"), ["Helm", 60, 20]);
	assert.deepEqual(at("Board", { role: "text" }), ["Helm", 32, 19]);
	assert.deepEqual(at("warp"), ["Helm visitor 1", 32, 36]);
	// The middle of what is in view of it.
	assert.deepEqual(at("Half out"), ["Helm", 50, 190]);
	assert.deepEqual(at("Open", { nth: 2 }), ["Helm", 25, 80]);
});

test("a name that is nowhere, twice, disabled or scrolled away is not acted on", () => {
	assert.match(String(at("Nope")), /nothing in view is called "Nope"/);
	assert.match(String(at("Scrolled away")), /nothing in view/);
	assert.match(String(at("warp", { window: "Helm" })), /Helm|nothing/);
	assert.match(String(at("Open")), /2 are called that[\s\S]*#2 Button "Open" at 0,70/);
	assert.match(String(at("Open", { nth: 3 })), /only 2/);
	assert.match(String(at("Send")), /disabled/);
	assert.match(String(aim(look, { kind: "at", x: 500, y: 1 })), /outside the window/);
	assert.match(String(aim(look, { kind: "at", x: 1, y: 1, window: "Gone" })), /no window "Gone"/);
	assert.equal(says(look, "Scrolled"), false);
	assert.equal(says(look, "needs you"), true);
});

test("the flows in blood/try can be read", () => {
	const files = readdirSync(FLOWS).filter((f) => f.endsWith(".try"));
	assert.ok(files.length >= 3);
	for (const f of files) assert.ok(parseScript(readFileSync(join(FLOWS, f), "utf8")).steps.length > 0, f);
});
