/**
 * What the extension says about a page element: a selector (into shadow roots too), tag, classes,
 * text, HTML, key styles, box, and framework source hints. Used by the element picker and by the
 * comment bubble for the element around highlighted text. DOM-only, no side effects on import.
 */

import type { PickedElement } from "./context.ts";
import { HTML_MAX, TEXT_MAX, truncate } from "./context.ts";
import { selectorFor } from "./selector.ts";

const STYLE_KEYS = [
	"display",
	"position",
	"color",
	"background-color",
	"font-family",
	"font-size",
	"font-weight",
	"line-height",
	"margin",
	"padding",
	"border",
	"border-radius",
	"gap",
	"opacity",
] as const;

const BORING = new Set(["none", "normal", "0px", "auto", "rgba(0, 0, 0, 0)", "static", "1", "0px none rgb(0, 0, 0)"]);

function keyStyles(el: Element): Record<string, string> {
	const cs = getComputedStyle(el);
	const out: Record<string, string> = {};
	for (const key of STYLE_KEYS) {
		const value = cs.getPropertyValue(key).trim();
		if (!value || BORING.has(value)) continue;
		if (key === "border" && /^0px /.test(value)) continue;
		out[key] = key === "font-family" ? truncate(value, 60) : value;
	}
	return out;
}

/** Framework internals on DOM nodes (React fibers, Vue instances): untyped, read defensively. */
type Internal = string | number | boolean | bigint | symbol | object | null | undefined;
type InternalRecord = Record<string, Internal>;

function prop(obj: Internal, key: string): Internal {
	return obj && typeof obj === "object" ? (obj as InternalRecord)[key] : undefined;
}

/** The node's own properties, including the expandos frameworks set on it. */
function expandos(el: Element): InternalRecord {
	// SAFETY: every DOM node is an object; reading unknown keys gives undefined, and each read is
	// checked before use (`prop`, `typeof`).
	return el as unknown as InternalRecord;
}

function fileLine(file: unknown, line?: unknown, column?: unknown): string | undefined {
	if (typeof file !== "string" || !file) return undefined;
	let out = file;
	if (line !== undefined && line !== null && line !== "") out += `:${line}`;
	if (column !== undefined && column !== null && column !== "") out += `:${column}`;
	return out;
}

/** Source location and component name from attributes and framework dev hints (best effort). */
export function sourceHints(el: Element): { source?: string; component?: string } {
	const attr = (name: string) => el.getAttribute(name) ?? undefined;
	let source =
		attr("data-source") ??
		attr("data-source-loc") ??
		attr("data-v-inspector") ??
		fileLine(attr("data-source-file"), attr("data-source-line")) ??
		fileLine(attr("data-inspector-relative-path"), attr("data-inspector-line"), attr("data-inspector-column")) ??
		fileLine(attr("data-astro-source-file"), attr("data-astro-source-loc"));
	let component: string | undefined;

	// React: the fiber on the DOM node; `_debugSource` exists in React 18 dev builds.
	const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
	if (fiberKey) {
		let fiber = expandos(el)[fiberKey];
		const debugSource = prop(fiber, "_debugSource");
		source ??= fileLine(
			prop(debugSource, "fileName"),
			prop(debugSource, "lineNumber"),
			prop(debugSource, "columnNumber"),
		);
		for (let i = 0; fiber && i < 50 && !component; i++) {
			const type = prop(fiber, "type");
			if (typeof type === "function") {
				const name = prop(type, "displayName") ?? prop(type, "name");
				if (typeof name === "string" && name) component = name;
			}
			fiber = prop(fiber, "return");
		}
	}
	// Vue 3: the component instance that owns the node.
	const vue = expandos(el).__vueParentComponent;
	if (vue) {
		const type = prop(vue, "type");
		source ??= fileLine(prop(type, "__file"));
		const name = prop(type, "name") ?? prop(type, "__name");
		if (typeof name === "string" && name) component ??= name;
	}
	// Svelte (dev): `__svelte_meta.loc`.
	const svelte = prop(expandos(el).__svelte_meta, "loc");
	if (svelte) source ??= fileLine(prop(svelte, "file"), prop(svelte, "line"), prop(svelte, "column"));

	const out: { source?: string; component?: string } = {};
	if (source) out.source = source;
	if (component) out.component = component;
	return out;
}

/**
 * A selector for `el`, counted within its own tree. Inside (open or closed) shadow roots it is the
 * host's selector, ` >>> `, then the selector inside the root (Playwright's piercing notation).
 */
function deepSelector(el: Element): string {
	const root = el.getRootNode();
	const scope: Document | ShadowRoot = root instanceof ShadowRoot ? root : document;
	const inner = selectorFor(el, (s) => {
		try {
			return scope.querySelectorAll(s).length;
		} catch {
			return 0;
		}
	});
	return root instanceof ShadowRoot ? `${deepSelector(root.host)} >>> ${inner}` : inner;
}

export function describeElement(el: Element): PickedElement {
	const rect = el.getBoundingClientRect();
	const text = (el as HTMLElement).innerText ?? el.textContent ?? "";
	const picked: PickedElement = {
		selector: deepSelector(el),
		tag: el.tagName.toLowerCase(),
		classes: [...el.classList],
		html: truncate(el.outerHTML, HTML_MAX),
		styles: keyStyles(el),
		box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
		...sourceHints(el),
	};
	if (el.id) picked.id = el.id;
	const flat = truncate(text, TEXT_MAX);
	if (flat) picked.text = flat;
	return picked;
}
