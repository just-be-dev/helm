/**
 * The element picker, injected into the page's main world on demand (`chrome.scripting`, so the
 * framework dev hints on DOM nodes are readable). It installs `window.__helmPicker`:
 * `pick()` highlights the element under the pointer, adds each clicked element to the selection,
 * and resolves with the picked elements on Enter or "Done", or `null` on Esc or "Cancel".
 */

import type { PickedElement } from "./context.ts";
import { HTML_MAX, TEXT_MAX, truncate } from "./context.ts";
import { selectorFor } from "./selector.ts";

declare global {
	interface Window {
		__helmPicker?: { pick(): Promise<PickedElement[] | null>; cancel(): void; active(): boolean };
	}
}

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

export function describeElement(el: Element): PickedElement {
	const rect = el.getBoundingClientRect();
	const text = (el as HTMLElement).innerText ?? el.textContent ?? "";
	const picked: PickedElement = {
		selector: selectorFor(el, (s) => {
			try {
				return document.querySelectorAll(s).length;
			} catch {
				return 0;
			}
		}),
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

const ACCENT = "#6d5dfc";

function makeBox(color: string, fill: string): HTMLDivElement {
	const box = document.createElement("div");
	Object.assign(box.style, {
		position: "fixed",
		pointerEvents: "none",
		zIndex: "2147483646",
		border: `2px solid ${color}`,
		background: fill,
		borderRadius: "3px",
		boxSizing: "border-box",
		display: "none",
	});
	return box;
}

function place(box: HTMLElement, el: Element): void {
	const r = el.getBoundingClientRect();
	Object.assign(box.style, {
		display: "block",
		left: `${r.left}px`,
		top: `${r.top}px`,
		width: `${r.width}px`,
		height: `${r.height}px`,
	});
}

function install(): NonNullable<Window["__helmPicker"]> {
	let session: { finish: (result: PickedElement[] | null) => void } | undefined;

	function pick(): Promise<PickedElement[] | null> {
		session?.finish(null);
		return new Promise((resolve) => {
			const host = document.createElement("helm-picker");
			const root = host.attachShadow({ mode: "closed" });
			const hover = makeBox(ACCENT, "rgba(109, 93, 252, 0.12)");
			const label = document.createElement("div");
			Object.assign(label.style, {
				position: "fixed",
				pointerEvents: "none",
				zIndex: "2147483647",
				background: ACCENT,
				color: "white",
				font: "11px/1.4 ui-monospace, Menlo, monospace",
				padding: "1px 5px",
				borderRadius: "3px",
				display: "none",
				maxWidth: "60vw",
				whiteSpace: "nowrap",
				overflow: "hidden",
				textOverflow: "ellipsis",
			});
			const style = document.createElement("style");
			style.textContent = `
				.bar{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;display:flex;gap:8px;align-items:center;
				font:13px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#1d1b2e;color:#fff;padding:8px 10px 8px 14px;
				border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.3)}
				button{font:inherit;border:0;border-radius:6px;padding:4px 10px;cursor:pointer}
				.done{background:${ACCENT};color:#fff}.cancel{background:#3a3850;color:#ddd}
				.n{font-weight:600}`;
			const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = "") => {
				const node = document.createElement(tag);
				node.className = cls;
				node.textContent = text;
				return node;
			};
			const bar = el("div", "bar");
			const counter = el("span", "n", "0");
			const hint = el("span", "", "Helm: click elements to pick (");
			hint.append(counter, ") · Enter done · Esc cancel");
			const doneButton = el("button", "done", "Done");
			const cancelButton = el("button", "cancel", "Cancel");
			bar.append(hint, doneButton, cancelButton);
			root.append(style, hover, label, bar);
			document.documentElement.append(host);
			const picked: Array<{ el: Element; box: HTMLDivElement }> = [];
			let current: Element | undefined;

			const ours = (target: EventTarget | null) => target === host;
			const targetAt = (e: MouseEvent): Element | undefined => {
				const el = document.elementFromPoint(e.clientX, e.clientY);
				return el && el !== host ? el : undefined;
			};
			const onMove = (e: MouseEvent) => {
				const el = targetAt(e);
				if (!el) return;
				current = el;
				place(hover, el);
				const r = el.getBoundingClientRect();
				label.textContent = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}  ${Math.round(r.width)}×${Math.round(r.height)}`;
				Object.assign(label.style, {
					display: "block",
					left: `${Math.max(0, r.left)}px`,
					top: `${r.top > 20 ? r.top - 20 : r.bottom + 2}px`,
				});
			};
			const block = (e: Event) => {
				if (ours(e.target)) return;
				e.preventDefault();
				e.stopPropagation();
				e.stopImmediatePropagation();
			};
			const onClick = (e: MouseEvent) => {
				if (ours(e.target)) return;
				block(e);
				const el = targetAt(e) ?? current;
				if (!el) return;
				const existing = picked.findIndex((p) => p.el === el);
				if (existing >= 0) {
					picked[existing]!.box.remove();
					picked.splice(existing, 1);
				} else {
					const box = makeBox("#22c55e", "rgba(34, 197, 94, 0.15)");
					root.append(box);
					place(box, el);
					picked.push({ el, box });
				}
				counter.textContent = String(picked.length);
			};
			const onKey = (e: KeyboardEvent) => {
				if (e.key === "Escape") {
					block(e);
					finish(null);
				} else if (e.key === "Enter") {
					block(e);
					finish(picked.map((p) => describeElement(p.el)));
				}
			};
			const onScroll = () => {
				for (const p of picked) place(p.box, p.el);
				if (current) place(hover, current);
			};
			const blocked = ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu"] as const;
			const finish = (result: PickedElement[] | null) => {
				document.removeEventListener("mousemove", onMove, true);
				document.removeEventListener("click", onClick, true);
				document.removeEventListener("keydown", onKey, true);
				window.removeEventListener("scroll", onScroll, true);
				for (const type of blocked) document.removeEventListener(type, block, true);
				host.remove();
				session = undefined;
				resolve(result);
			};
			doneButton.addEventListener("click", () => finish(picked.map((p) => describeElement(p.el))));
			cancelButton.addEventListener("click", () => finish(null));
			document.addEventListener("mousemove", onMove, true);
			document.addEventListener("click", onClick, true);
			document.addEventListener("keydown", onKey, true);
			window.addEventListener("scroll", onScroll, true);
			for (const type of blocked) document.addEventListener(type, block, true);
			session = { finish };
		});
	}

	return {
		pick,
		cancel: () => session?.finish(null),
		active: () => session !== undefined,
	};
}

window.__helmPicker ??= install();
