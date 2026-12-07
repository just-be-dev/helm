/**
 * Comments on highlighted text (DESIGN.md "Browser extension", "Comment bubble"): while the side
 * panel is open for a tab, selecting text on the page opens a small comment bubble at the selection;
 * submitting it sends the comment, with the highlighted text in the `[browser]` block, the same way
 * the panel's Send does.
 *
 * This module is the pure part, shared by the page script (`selection-page.ts`) and the panel, and
 * tested in node: the port protocol, the gate that keeps the page script idle unless a panel is
 * connected, the selection context, where the bubble goes, and which pages can host it.
 */

import { truncate } from "./context.ts";

/** The panel's port to the page script (`chrome.tabs.connect(tabId, { name })`). */
export const SELECTION_PORT = "helm-selection";

/** Highlighted text is cut to this many characters. */
export const SELECTION_MAX = 1000;
/** The text before and after the highlight, each cut to this many characters. */
export const SURROUND_MAX = 160;

/** The element around the highlighted text (a subset of `PickedElement`). */
export interface SelectionAnchor {
	selector: string;
	tag: string;
	id?: string;
	classes: string[];
	source?: string;
	component?: string;
}

/** Highlighted text and where it is on the page. */
export interface SelectedText {
	/** The highlighted text, whitespace collapsed, cut to `SELECTION_MAX`. */
	text: string;
	/** The text just before it in the anchor element (its end), `…` first when cut. */
	before?: string;
	/** The text just after it (its start), `…` last when cut. */
	after?: string;
	/** The innermost element containing the whole highlight. */
	anchor: SelectionAnchor;
}

/** Messages from the page script to the panel. */
export type FromPage = {
	type: "comment";
	id: number;
	text: string;
	selection: SelectedText;
	viewport: { width: number; height: number };
};
/** Messages from the panel to the page script. */
export type ToPage =
	| { type: "result"; id: number; ok: true }
	| { type: "result"; id: number; ok: false; error: string }
	/** Who a comment goes to, shown in the bubble (`→ Docs`, `Dispatch decides`). */
	| { type: "target"; label: string };

function flat(text: string): string {
	return text.replace(/\s+/g, " ");
}

/** The selection context from the raw strings the page script reads; undefined for blank text. */
export function buildSelectionContext(raw: {
	text: string;
	before?: string;
	after?: string;
	anchor: SelectionAnchor;
}): SelectedText | undefined {
	const text = truncate(raw.text, SELECTION_MAX);
	if (!text) return undefined;
	const out: SelectedText = { text, anchor: raw.anchor };
	const before = flat(raw.before ?? "").trimStart();
	if (before.trim()) {
		out.before = before.length > SURROUND_MAX ? `…${before.slice(-(SURROUND_MAX - 1))}` : before;
	}
	const after = flat(raw.after ?? "").trimEnd();
	if (after.trim()) {
		out.after = after.length > SURROUND_MAX ? `${after.slice(0, SURROUND_MAX - 1)}…` : after;
	}
	return out;
}

/**
 * Whether a selection gets a bubble: some non-blank text, not inside a text field or editable
 * region (selecting there is editing), and not inside the bubble itself.
 */
export function offersBubble(sel: {
	text: string;
	collapsed: boolean;
	inEditable: boolean;
	inBubble: boolean;
}): boolean {
	return !sel.collapsed && !sel.inEditable && !sel.inBubble && sel.text.trim().length > 0;
}

export interface Rect {
	left: number;
	top: number;
	width: number;
	height: number;
}

/** Margin kept between the bubble and the viewport's edges, and the gap to the selection. */
export const EDGE = 8;
export const GAP = 8;

/**
 * Where the bubble goes: just below the selection when it fits, else just above when that fits,
 * else on the roomier side; always inside the viewport. `left` starts at the selection's left edge.
 */
export function placeBubble(
	selection: Rect,
	bubble: { width: number; height: number },
	viewport: { width: number; height: number },
): { left: number; top: number; side: "below" | "above" } {
	const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, Math.max(min, max)));
	const left = clamp(selection.left, EDGE, viewport.width - bubble.width - EDGE);
	const bottom = selection.top + selection.height;
	const roomBelow = viewport.height - bottom - GAP - EDGE;
	const roomAbove = selection.top - GAP - EDGE;
	const side = roomBelow >= bubble.height || roomBelow >= roomAbove ? "below" : "above";
	const want = side === "below" ? bottom + GAP : selection.top - GAP - bubble.height;
	return { left, top: clamp(want, EDGE, viewport.height - bubble.height - EDGE), side };
}

/** Pages Chrome lets an extension script: web pages and files, not the browser's own or the store. */
export function canComment(url: string | undefined): boolean {
	if (!url) return false;
	if (!/^(https?|file):/i.test(url)) return false;
	return !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}

/**
 * The page script's gate: listeners are installed when the first panel connects and removed when
 * the last one goes (Chrome disconnects a port when the panel closes, navigates or reloads), so a
 * page without an open panel does no work on selection. A comment goes to the latest panel.
 */
export class PanelGate<P> {
	private readonly ports: P[] = [];
	private readonly hooks: { enable(): void; disable(): void };

	constructor(hooks: { enable(): void; disable(): void }) {
		this.hooks = hooks;
	}

	get open(): boolean {
		return this.ports.length > 0;
	}

	/** The panel comments go to: the one that connected last. */
	get panel(): P | undefined {
		return this.ports.at(-1);
	}

	connected(port: P): void {
		if (this.ports.includes(port)) return;
		this.ports.push(port);
		if (this.ports.length === 1) this.hooks.enable();
	}

	disconnected(port: P): void {
		const i = this.ports.indexOf(port);
		if (i < 0) return;
		this.ports.splice(i, 1);
		if (this.ports.length === 0) this.hooks.disable();
	}
}
