/**
 * The `[browser]` block the side panel puts after the user's message (format in
 * src/browser/context-block.ts): the tab's URL, origin and title, the agent the native host
 * matched (a hint for Dispatch's router), the elements they picked, and the page's recent console
 * errors. Pure, so it is tested in node.
 */

import {
	BROWSER_HEADER,
	type AgentHint,
	formatAgentHints,
	joinBrowserContext,
} from "../../src/browser/context-block.ts";
import type { SelectedText } from "./selection.ts";

export interface PickedElement {
	selector: string;
	tag: string;
	id?: string;
	classes: string[];
	/** Visible text, whitespace collapsed, cut to `TEXT_MAX`. */
	text?: string;
	/** outerHTML, cut to `HTML_MAX`. */
	html: string;
	/** Key computed styles that differ from the defaults worth noting. */
	styles: Record<string, string>;
	/** Bounding box in CSS pixels, relative to the viewport. */
	box: { x: number; y: number; width: number; height: number };
	/** Where it comes from in the source, when the page's framework says (dev builds). */
	source?: string;
	/** The component that rendered it (React/Vue/Svelte dev builds), when known. */
	component?: string;
}

export interface ConsoleError {
	/** `error` (console.error), `exception` (uncaught), `rejection` (unhandled promise). */
	kind: string;
	message: string;
	time?: number;
}

export interface PageContext {
	url: string;
	title: string;
	viewport?: { width: number; height: number };
	elements: PickedElement[];
	/** The text they highlighted (a comment from the bubble on the page). */
	selection?: SelectedText;
	consoleErrors?: ConsoleError[];
	/** Name of the screenshot attached as an image, when one is. */
	screenshot?: string;
	/** The native host's match, best first (empty: no agent matched). */
	hints?: AgentHint[];
}

export const TEXT_MAX = 160;
export const HTML_MAX = 600;
export const CONSOLE_MAX = 5;
export const CONSOLE_MESSAGE_MAX = 300;

/** Cut to `max` characters with an ellipsis; whitespace runs collapse to one space. */
export function truncate(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatBox(box: PickedElement["box"]): string {
	const r = (n: number) => Math.round(n);
	return `${r(box.width)}×${r(box.height)} at (${r(box.x)}, ${r(box.y)})`;
}

function formatElement(el: PickedElement, index: number): string[] {
	const lines = [`${index}. \`${el.selector}\``];
	let what = `<${el.tag}`;
	if (el.id) what += ` id="${el.id}"`;
	if (el.classes.length > 0) what += ` class="${truncate(el.classes.join(" "), 120)}"`;
	what += ">";
	lines.push(`   ${what}, ${formatBox(el.box)}`);
	if (el.text) lines.push(`   text: "${truncate(el.text, TEXT_MAX)}"`);
	if (el.source || el.component) {
		const parts = [el.component ? `component ${el.component}` : "", el.source ?? ""].filter(Boolean);
		lines.push(`   source: ${parts.join(" at ")}`);
	}
	const styles = Object.entries(el.styles);
	if (styles.length > 0) lines.push(`   styles: ${styles.map(([k, v]) => `${k}: ${v}`).join("; ")}`);
	lines.push(`   html: ${truncate(el.html, HTML_MAX)}`);
	return lines;
}

function formatSelection(sel: SelectedText): string[] {
	const a = sel.anchor;
	let what = `<${a.tag}`;
	if (a.id) what += ` id="${a.id}"`;
	if (a.classes.length > 0) what += ` class="${truncate(a.classes.join(" "), 120)}"`;
	what += ">";
	const lines = [
		"Text they highlighted (their comment is about it):",
		`   "${sel.text}"`,
		`   in \`${a.selector}\` ${what}`,
	];
	if (sel.before) lines.push(`   before: "${sel.before}"`);
	if (sel.after) lines.push(`   after: "${sel.after}"`);
	if (a.source || a.component) {
		const parts = [a.component ? `component ${a.component}` : "", a.source ?? ""].filter(Boolean);
		lines.push(`   source: ${parts.join(" at ")}`);
	}
	return lines;
}

function originOf(url: string): string | undefined {
	try {
		const u = new URL(url);
		return u.origin && u.origin !== "null" ? u.origin : undefined;
	} catch {
		return undefined;
	}
}

/** The context block, Markdown-ish and compact. */
export function formatContextBlock(ctx: PageContext): string {
	const lines = [BROWSER_HEADER, `- URL: ${ctx.url}`];
	const origin = originOf(ctx.url);
	if (origin) lines.push(`- Origin: ${origin}`);
	if (ctx.title) lines.push(`- Title: ${truncate(ctx.title, 200)}`);
	lines.push(...formatAgentHints(ctx.hints ?? []));
	if (ctx.viewport) lines.push(`- Viewport: ${ctx.viewport.width}×${ctx.viewport.height}`);
	if (ctx.screenshot) lines.push(`- Screenshot of the visible tab attached (${ctx.screenshot})`);
	if (ctx.selection) lines.push(...formatSelection(ctx.selection));
	if (ctx.elements.length > 0) {
		lines.push(`Elements they picked (${ctx.elements.length}):`);
		ctx.elements.forEach((el, i) => {
			lines.push(...formatElement(el, i + 1));
		});
	}
	const errors = (ctx.consoleErrors ?? []).slice(-CONSOLE_MAX);
	if (errors.length > 0) {
		const total = ctx.consoleErrors?.length ?? errors.length;
		lines.push(`Recent console errors (${total > errors.length ? `last ${errors.length} of ${total}` : total}):`);
		for (const e of errors) lines.push(`- ${e.kind}: ${truncate(e.message, CONSOLE_MESSAGE_MAX)}`);
	}
	return lines.join("\n");
}

/** The message sent to Dispatch: what the user typed, a blank line, then the context block. */
export function composeMessage(ctx: PageContext | undefined, text: string): string {
	const body = text.trim();
	if (!ctx) return body;
	return joinBrowserContext(body, formatContextBlock(ctx));
}
