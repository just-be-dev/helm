/**
 * The element picker, injected into the page's main world on demand (`chrome.scripting`, so the
 * framework dev hints on DOM nodes are readable). It installs `window.__helmPicker`:
 * `pick()` highlights the element under the pointer, adds each clicked element to the selection,
 * and resolves with the picked elements on Enter or "Done", or `null` on Esc or "Cancel".
 */

import type { PickedElement } from "./context.ts";
import { describeElement } from "./describe.ts";
import { keepOnTop } from "./top-layer.ts";

declare global {
	interface Window {
		__helmPicker?: { pick(): Promise<PickedElement[] | null>; cancel(): void; active(): boolean };
	}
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
			// On top of the page's own top layer (modal dialogs, popovers): see top-layer.ts.
			bar.style.pointerEvents = "auto";
			const unmount = keepOnTop(host);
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
				document.removeEventListener("cancel", block, true);
				window.removeEventListener("scroll", onScroll, true);
				for (const type of blocked) document.removeEventListener(type, block, true);
				unmount();
				session = undefined;
				resolve(result);
			};
			doneButton.addEventListener("click", () => finish(picked.map((p) => describeElement(p.el))));
			cancelButton.addEventListener("click", () => finish(null));
			document.addEventListener("mousemove", onMove, true);
			document.addEventListener("click", onClick, true);
			document.addEventListener("keydown", onKey, true);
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
