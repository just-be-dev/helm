/** The comment bubble's pure parts: selection context, block format, gating, placement, addressing. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addressComment, leadingAddress } from "../../browser/src/compose-text.ts";
import { composeMessage } from "../../browser/src/context.ts";
import {
	buildSelectionContext,
	canComment,
	EDGE,
	GAP,
	offersBubble,
	PanelGate,
	placeBubble,
	SELECTION_MAX,
	SURROUND_MAX,
} from "../../browser/src/selection.ts";
import { splitBrowserContext } from "../../src/browser/context-block.ts";

const anchor = { selector: "main > p:nth-of-type(2)", tag: "p", classes: ["lead"] };

describe("buildSelectionContext", () => {
	it("keeps the text, the anchor and the surrounding text, whitespace collapsed", () => {
		const ctx = buildSelectionContext({
			text: "  the  quick\nbrown fox ",
			before: "Once upon a time\n ",
			after: " jumped over",
			anchor,
		});
		assert.deepEqual(ctx, {
			text: "the quick brown fox",
			before: "Once upon a time ",
			after: " jumped over",
			anchor,
		});
	});

	it("is undefined for blank text and drops blank surroundings", () => {
		assert.equal(buildSelectionContext({ text: " \n ", anchor }), undefined);
		const ctx = buildSelectionContext({ text: "x", before: "  ", after: "\n", anchor });
		assert.equal(ctx?.before, undefined);
		assert.equal(ctx?.after, undefined);
	});

	it("truncates: the text at its end, before at its start, after at its end", () => {
		const ctx = buildSelectionContext({
			text: "a".repeat(SELECTION_MAX + 50),
			before: `START${"b".repeat(SURROUND_MAX * 2)}END`,
			after: `START${"c".repeat(SURROUND_MAX * 2)}END`,
			anchor,
		});
		assert.ok(ctx);
		assert.equal(ctx.text.length, SELECTION_MAX);
		assert.ok(ctx.text.endsWith("…"));
		assert.equal(ctx.before?.length, SURROUND_MAX);
		assert.ok(ctx.before?.startsWith("…") && ctx.before.endsWith("END"), "before keeps the part next to the text");
		assert.equal(ctx.after?.length, SURROUND_MAX);
		assert.ok(ctx.after?.startsWith("START") && ctx.after.endsWith("…"), "after keeps the part next to the text");
	});
});

describe("the [browser] block with highlighted text", () => {
	it("names the text, the element, the surrounding text and the source", () => {
		const selection = buildSelectionContext({
			text: "Save changes",
			before: "Click ",
			after: " when done.",
			anchor: { ...anchor, id: "intro", source: "src/Intro.tsx:4", component: "Intro" },
		});
		const text = composeMessage(
			{ url: "http://localhost:5173/settings", title: "Settings", elements: [], ...(selection ? { selection } : {}) },
			"Make this say Save",
		);
		const parts = splitBrowserContext(text);
		assert.equal(parts?.body, "Make this say Save");
		assert.match(text, /Text they highlighted \(their comment is about it\):\n {3}"Save changes"\n/);
		assert.match(text, / {3}in `main > p:nth-of-type\(2\)` <p id="intro" class="lead">\n/);
		assert.match(
			text,
			/ {3}before: "Click "\n {3}after: " when done."\n {3}source: component Intro at src\/Intro.tsx:4/,
		);
	});
});

describe("offersBubble", () => {
	const base = { text: "hello", collapsed: false, inEditable: false, inBubble: false };
	it("offers for a non-empty page selection only", () => {
		assert.equal(offersBubble(base), true);
		assert.equal(offersBubble({ ...base, collapsed: true }), false);
		assert.equal(offersBubble({ ...base, text: "  \n" }), false);
		assert.equal(offersBubble({ ...base, inEditable: true }), false, "inputs, textareas, contenteditable");
		assert.equal(offersBubble({ ...base, inBubble: true }), false, "the bubble's own text");
	});
});

describe("PanelGate", () => {
	function gate() {
		const calls: string[] = [];
		const g = new PanelGate<string>({ enable: () => calls.push("enable"), disable: () => calls.push("disable") });
		return { g, calls };
	}

	it("does nothing until a panel connects", () => {
		const { g, calls } = gate();
		assert.equal(g.open, false);
		assert.equal(g.panel, undefined);
		g.disconnected("a");
		assert.deepEqual(calls, []);
	});

	it("enables on the first panel, disables when the last one goes", () => {
		const { g, calls } = gate();
		g.connected("a");
		g.connected("a");
		g.connected("b");
		assert.deepEqual(calls, ["enable"]);
		assert.equal(g.panel, "b", "comments go to the latest panel");
		g.disconnected("b");
		assert.equal(g.panel, "a");
		assert.deepEqual(calls, ["enable"]);
		g.disconnected("a");
		assert.deepEqual(calls, ["enable", "disable"]);
		assert.equal(g.open, false);
		g.connected("c");
		assert.deepEqual(calls, ["enable", "disable", "enable"]);
	});
});

describe("placeBubble", () => {
	const viewport = { width: 1000, height: 800 };
	const bubble = { width: 320, height: 100 };
	it("goes just below the selection, at its left edge", () => {
		assert.deepEqual(placeBubble({ left: 100, top: 200, width: 50, height: 20 }, bubble, viewport), {
			left: 100,
			top: 220 + GAP,
			side: "below",
		});
	});
	it("goes above when there is no room below", () => {
		const at = placeBubble({ left: 100, top: 700, width: 50, height: 20 }, bubble, viewport);
		assert.deepEqual(at, { left: 100, top: 700 - GAP - 100, side: "above" });
	});
	it("stays inside the viewport", () => {
		const right = placeBubble({ left: 950, top: 10, width: 40, height: 20 }, bubble, viewport);
		assert.equal(right.left, 1000 - 320 - EDGE);
		// A selection taller than the viewport: clamped, not off-screen.
		const tall = placeBubble({ left: -50, top: -400, width: 300, height: 2000 }, bubble, viewport);
		assert.equal(tall.left, EDGE);
		assert.ok(tall.top >= EDGE && tall.top <= 800 - 100 - EDGE);
	});
});

describe("canComment", () => {
	it("allows web pages and files, not browser pages or the store", () => {
		assert.equal(canComment("https://example.com/a"), true);
		assert.equal(canComment("http://localhost:5173/"), true);
		assert.equal(canComment("file:///tmp/a.html"), true);
		assert.equal(canComment("chrome://extensions"), false);
		assert.equal(canComment("chrome-extension://abc/sidepanel.html"), false);
		assert.equal(canComment("https://chromewebstore.google.com/detail/x"), false);
		assert.equal(canComment(undefined), false);
	});
});

describe("addressing a comment like the panel's draft", () => {
	it("reads the leading address", () => {
		assert.equal(leadingAddress("@docs fix this"), "@docs");
		assert.equal(leadingAddress("  @docs, fix this"), "@docs");
		assert.equal(leadingAddress('agent="Acme site" hi'), 'agent="Acme site"');
		assert.equal(leadingAddress("fix @docs"), undefined);
		assert.equal(leadingAddress("@types/node is old"), undefined);
	});
	it("prefixes the draft's address unless the comment has its own", () => {
		assert.equal(addressComment("Typo here", "@docs "), "@docs Typo here");
		assert.equal(addressComment("Typo here", ""), "Typo here");
		assert.equal(addressComment("@site Typo here", "@docs "), "@site Typo here");
		assert.equal(addressComment(" Typo ", "please @docs"), "Typo");
	});
});
