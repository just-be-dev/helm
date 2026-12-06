/** Picked-element selectors (on a small fake DOM) and the context block sent with a message. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	composeMessage,
	formatContextBlock,
	type PageContext,
	type PickedElement,
	truncate,
} from "../../browser/src/context.ts";
import { cssEscape, looksGenerated, type SelectorNode, selectorFor } from "../../browser/src/selector.ts";
import { BROWSER_HEADER, splitBrowserContext } from "../../src/browser/context-block.ts";

class FakeEl implements SelectorNode {
	readonly tagName: string;
	readonly id: string;
	parentElement: FakeEl | null = null;
	readonly children: FakeEl[] = [];
	readonly attrs: Record<string, string>;
	constructor(tag: string, attrs: Record<string, string> = {}, children: FakeEl[] = []) {
		this.tagName = tag.toUpperCase();
		this.attrs = attrs;
		this.id = attrs.id ?? "";
		for (const c of children) {
			c.parentElement = this;
			this.children.push(c);
		}
	}
	getAttribute(name: string): string | null {
		return this.attrs[name] ?? null;
	}
	*all(): Generator<FakeEl> {
		yield this;
		for (const c of this.children) yield* c.all();
	}
}

/** Matches one compound selector step: tag, #id, .class, [attr="v"], :nth-of-type(n). */
function matchesStep(el: FakeEl, step: string): boolean {
	const re = /^([a-z0-9]+)?((?:#[\w-]+|\.[\w-]+|\[[\w-]+="[^"]*"\]|:nth-of-type\(\d+\))*)$/;
	const m = re.exec(step);
	if (!m) throw new Error(`fake DOM cannot parse ${step}`);
	if (m[1] && el.tagName.toLowerCase() !== m[1]) return false;
	for (const part of m[2]?.match(/#[\w-]+|\.[\w-]+|\[[\w-]+="[^"]*"\]|:nth-of-type\(\d+\)/g) ?? []) {
		if (part.startsWith("#") && el.id !== part.slice(1)) return false;
		if (part.startsWith(".") && !(el.attrs.class ?? "").split(/\s+/).includes(part.slice(1))) return false;
		if (part.startsWith("[")) {
			const [, name, value] = /^\[([\w-]+)="(.*)"\]$/.exec(part) ?? [];
			if (!name || el.attrs[name] !== value) return false;
		}
		if (part.startsWith(":nth")) {
			const n = Number(/\d+/.exec(part)?.[0]);
			const same = el.parentElement?.children.filter((c) => c.tagName === el.tagName) ?? [el];
			if (same.indexOf(el) + 1 !== n) return false;
		}
	}
	return true;
}

function matches(el: FakeEl, steps: string[]): boolean {
	const last = steps.at(-1);
	if (!last || !matchesStep(el, last)) return false;
	if (steps.length === 1) return true;
	return el.parentElement !== null && matches(el.parentElement, steps.slice(0, -1));
}

function counter(root: FakeEl) {
	return (selector: string) => [...root.all()].filter((el) => matches(el, selector.split(" > "))).length;
}

describe("selectorFor", () => {
	const save = new FakeEl("button", { class: "btn primary" });
	const cancel = new FakeEl("button", { class: "btn" });
	const testid = new FakeEl("a", { "data-testid": "signup" });
	const hashed = new FakeEl("div", { id: "r1a", class: "css-1x2y3z Card_root__a1B2c card" });
	const deep = new FakeEl("span", {}, []);
	const item2 = new FakeEl("li", {}, [deep]);
	const root = new FakeEl("html", {}, [
		new FakeEl("body", {}, [
			new FakeEl("main", { id: "app" }, [
				new FakeEl("form", {}, [save, cancel]),
				testid,
				hashed,
				new FakeEl("ul", {}, [new FakeEl("li"), item2]),
			]),
		]),
	]);
	const count = counter(root);

	it("prefers a unique id, then a test attribute", () => {
		assert.equal(selectorFor(root.children[0]!.children[0]!, count), "#app");
		assert.equal(selectorFor(testid, count), 'a[data-testid="signup"]');
	});

	it("builds a short path from the nearest anchor, with nth-of-type between same-tag siblings", () => {
		assert.equal(selectorFor(save, count), "form > button.btn.primary:nth-of-type(1)");
		assert.equal(selectorFor(deep, count), "li:nth-of-type(2) > span");
		for (const el of [save, cancel, deep]) assert.equal(count(selectorFor(el, count)), 1);
	});

	it("skips generated ids and classes", () => {
		const s = selectorFor(hashed, count);
		assert.ok(!s.includes("css-1x2y3z") && !s.includes("Card_root") && !s.includes("#r1a"), s);
		assert.match(s, /div\.card/);
		assert.ok(looksGenerated("css-1x2y3z"));
		assert.ok(looksGenerated(":r1a:"));
		assert.ok(looksGenerated("Button_root__a1B2c"));
		assert.ok(!looksGenerated("primary"));
		assert.ok(!looksGenerated("nav-item"));
	});

	it("escapes CSS identifiers", () => {
		assert.equal(cssEscape("a.b"), "a\\.b");
		assert.equal(cssEscape("1x"), "\\31 x");
		assert.equal(cssEscape("-"), "\\-");
		assert.equal(cssEscape("ok_name-2"), "ok_name-2");
	});
});

describe("context block", () => {
	const el: PickedElement = {
		selector: "main > button.primary",
		tag: "button",
		id: "save",
		classes: ["btn", "primary"],
		text: "Save   changes",
		html: `<button id="save" class="btn primary">${"x".repeat(1000)}</button>`,
		styles: { color: "rgb(255, 255, 255)", "background-color": "rgb(109, 93, 252)" },
		box: { x: 10.4, y: 20.6, width: 120, height: 32 },
		source: "src/Form.tsx:42:7",
		component: "SaveButton",
	};
	const ctx: PageContext = {
		url: "http://localhost:5173/settings",
		title: "Settings",
		viewport: { width: 1280, height: 800 },
		elements: [el],
		consoleErrors: Array.from({ length: 7 }, (_, i) => ({ kind: "error", message: `boom ${i}` })),
		screenshot: "screenshot.png",
		hints: [
			{
				captainId: "acme-site",
				name: "Acme site",
				why: "dev server cwd /Users/me/acme (port 5173)",
				projectDir: "/Users/me/acme",
			},
			{ captainId: "acme", name: "Acme", why: "monorepo parent: dev server cwd /Users/me/acme (port 5173)" },
		],
	};

	it("is compact and has everything Dispatch and the captain need", () => {
		const block = formatContextBlock(ctx);
		const lines = block.split("\n");
		assert.deepEqual(lines.slice(0, 6), [
			"[browser] Sent from the Helm browser extension, about this page:",
			"- URL: http://localhost:5173/settings",
			"- Origin: http://localhost:5173",
			"- Title: Settings",
			"- Matched captain (hint): Acme site [acme-site], by dev server cwd /Users/me/acme (port 5173); project dir /Users/me/acme",
			"- Matched captain (hint): Acme [acme], by monorepo parent: dev server cwd /Users/me/acme (port 5173)",
		]);
		assert.ok(block.includes("- Viewport: 1280×800"));
		assert.ok(block.includes("Screenshot of the visible tab attached (screenshot.png)"));
		assert.ok(block.includes("1. `main > button.primary`"));
		assert.ok(block.includes('<button id="save" class="btn primary">, 120×32 at (10, 21)'));
		assert.ok(block.includes('text: "Save changes"'));
		assert.ok(block.includes("source: component SaveButton at src/Form.tsx:42:7"));
		assert.ok(block.includes("styles: color: rgb(255, 255, 255); background-color: rgb(109, 93, 252)"));
		assert.ok(block.includes("Recent console errors (last 5 of 7):"));
		assert.ok(!block.includes("boom 1") && block.includes("boom 6"));
		assert.ok(block.length < 1500, `block is ${block.length} chars`);
	});

	it("puts the block after the typed text and a blank line, or sends the text alone without context", () => {
		assert.equal(composeMessage(undefined, "  hi  "), "hi");
		const msg = composeMessage({ url: "https://a.dev/", title: "", elements: [] }, "make it blue");
		assert.equal(
			msg,
			[
				"make it blue",
				"",
				"[browser] Sent from the Helm browser extension, about this page:",
				"- URL: https://a.dev/",
				"- Origin: https://a.dev",
				"- Matched captain (hint): none (no captain lists this site as a deployment or runs its dev server)",
			].join("\n"),
		);
	});

	it("splits back into the typed text, the block, the URL and the hints", () => {
		const parts = splitBrowserContext(composeMessage(ctx, "@docs make it violet"));
		assert.equal(parts?.body, "@docs make it violet");
		assert.equal(parts?.url, "http://localhost:5173/settings");
		assert.deepEqual(parts?.hints, [
			{ captainId: "acme-site", name: "Acme site", why: "dev server cwd /Users/me/acme (port 5173)" },
			{ captainId: "acme", name: "Acme", why: "monorepo parent: dev server cwd /Users/me/acme (port 5173)" },
		]);
		assert.ok(parts?.block.startsWith("[browser] Sent from"));
		assert.ok(parts?.block.includes("Elements they picked"));
		assert.deepEqual(
			splitBrowserContext(composeMessage({ url: "https://a.dev/", title: "", elements: [] }, ""))?.hints,
			[],
		);
		assert.equal(splitBrowserContext("just text"), undefined);
		assert.equal(splitBrowserContext("a [browser] mention inside\nthe text"), undefined);
	});

	it("escapes the hint name, so a name holding ' [x], by ' reads back whole; old blocks still read", () => {
		const hint = { captainId: "acme", name: "Docs [v2], by Acme \\ co", why: "deployment [x], by y" };
		const sent = composeMessage({ url: "https://a.dev/", title: "", elements: [], hints: [hint] }, "hi");
		assert.ok(sent.includes("Docs \\[v2], by Acme \\\\ co [acme], by deployment [x], by y"));
		assert.deepEqual(splitBrowserContext(sent)?.hints, [hint]);
		// Written before the escaping: unchanged reading (and its URL line makes it a block).
		const old = `${BROWSER_HEADER}\n- URL: https://a.dev/\n- Matched captain (hint): Acme site [acme-site], by dev server cwd /a (port 5173)`;
		assert.deepEqual(splitBrowserContext(old)?.hints, [
			{ captainId: "acme-site", name: "Acme site", why: "dev server cwd /a (port 5173)" },
		]);
	});

	it("takes the block only where a writer puts it: last, or first as older panels did", () => {
		const block = `${BROWSER_HEADER}\n- URL: https://a.dev/`;
		// Typed text whose paragraph starts with [browser] is text, before or after the block.
		const first = splitBrowserContext(`${block}\n\n[browser] Make it violet.\n\n[browser] really`);
		assert.equal(first?.block, block);
		assert.equal(first?.body, "[browser] Make it violet.\n\n[browser] really");
		const last = splitBrowserContext(`[browser] Make it violet.\n\n${block}`);
		assert.equal(last?.block, block);
		assert.equal(last?.body, "[browser] Make it violet.");
		// An older panel's header, block first.
		const old = splitBrowserContext("[browser] The user is looking at this page:\n- URL: https://a.dev/\n\nhi");
		assert.equal(old?.url, "https://a.dev/");
		assert.equal(old?.body, "hi");
		assert.equal(splitBrowserContext("[browser] just text\n\nmore"), undefined);
	});

	it("truncate collapses whitespace and adds an ellipsis", () => {
		assert.equal(truncate(" a \n  b ", 10), "a b");
		assert.equal(truncate("abcdef", 4), "abc…");
	});
});
