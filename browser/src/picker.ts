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
			// The page's modal `<dialog>`s and popovers sit in the browser's top layer, above any
			// z-index, and a modal dialog makes everything outside it inert. So the picker's UI is
			// itself a manual popover (top layer), mounted inside the topmost open modal dialog (not
			// inert) and re-shown whenever the page opens another dialog or popover, so it is always
			// the last, topmost entry of the top layer.
			host.setAttribute("popover", "manual");
			Object.assign(host.style, {
				position: "fixed",
				inset: "0",
				width: "100vw",
				height: "100vh",
				maxWidth: "none",
				maxHeight: "none",
				margin: "0",
				padding: "0",
				border: "0",
				background: "transparent",
				overflow: "visible",
				pointerEvents: "none",
			});
			bar.style.pointerEvents = "auto";
			let lastModal: Element | undefined;
			const mount = () => {
				const modals = [...document.querySelectorAll("dialog")].filter((d) => d.matches(":modal"));
				const parent =
					(lastModal && modals.includes(lastModal as HTMLDialogElement) ? lastModal : modals.at(-1)) ??
					document.documentElement;
				if (host.isConnected && host.matches(":popover-open")) host.hidePopover();
				if (host.parentNode !== parent) parent.append(host);
				try {
					host.showPopover();
				} catch {
					// No Popover API (old browser): the z-index still covers ordinary pages.
				}
			};
			let remounting = false;
			const onToggle = (e: Event) => opened(e.target);
			const opened = (t: EventTarget | null) => {
				if (remounting || t === host) return;
				if (t instanceof HTMLDialogElement && t.matches(":modal")) lastModal = t;
				remounting = true;
				queueMicrotask(() => {
					remounting = false;
					if (session) mount();
				});
			};
			// Dialogs opened with showModal() fire no toggle event in older Chrome: watch `open`.
			const observer = new MutationObserver((records) => {
				if (records.some((r) => r.target !== host)) opened(records.at(-1)?.target ?? null);
			});
			observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["open"] });
			mount();
			const picked: Array<{ el: Element; box: HTMLDivElement }> = [];
			let current: Element | undefined;

			const ours = (target: EventTarget | null) => target === host;
			// Hit-test without an overlay (the picker UI has pointer-events: none) and walk into
			// shadow roots, so elements inside web components are pickable too.
			const targetAt = (e: MouseEvent): Element | undefined => {
				let el: Element | undefined = document
					.elementsFromPoint(e.clientX, e.clientY)
					.find((x) => x !== host && !host.contains(x));
				while (el?.shadowRoot) {
					const inner = el.shadowRoot.elementsFromPoint(e.clientX, e.clientY).find((x) => x !== el);
					if (!inner || !el.shadowRoot.contains(inner)) break;
					el = inner;
				}
				return el;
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
				document.removeEventListener("toggle", onToggle, true);
				document.removeEventListener("cancel", block, true);
				observer.disconnect();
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
			document.addEventListener("toggle", onToggle, true);
			// Escape in pick mode cancels picking, not the page's dialog: onKey already prevents the
			// keydown (which skips the close request); also cancel a `cancel` event that gets through.
			document.addEventListener("cancel", block, true);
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
