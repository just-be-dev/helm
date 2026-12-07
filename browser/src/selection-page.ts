/**
 * The comment bubble, injected by the side panel into its tab (`chrome.scripting`, the extension's
 * isolated world, so the page cannot talk to the extension through it). It does nothing until the
 * panel connects a port (`SELECTION_PORT`) and stops again when the last port goes (the panel
 * closed or moved to another tab): see `PanelGate` in `selection.ts`.
 *
 * While connected: a mouse or keyboard selection of page text opens a bubble just below (or above)
 * it. Typing a letter with the bubble open, or clicking into it, starts a comment; Enter sends it to
 * the panel, which sends it like its own Send; Shift+Enter is a newline; Esc or a click outside
 * closes it without sending. The page's selection and copy are left alone until the user types.
 */

import { describeElement } from "./describe.ts";
import {
	buildSelectionContext,
	type FromPage,
	offersBubble,
	PanelGate,
	placeBubble,
	SELECTION_PORT,
	type SelectedText,
	SURROUND_MAX,
	type ToPage,
} from "./selection.ts";
import { keepOnTop } from "./top-layer.ts";

declare const HELM_BUILD_ID: string;

const ACCENT = "#6d5dfc";
const BUBBLE_WIDTH = 320;
const SENT_MS = 1200;
const RESULT_TIMEOUT_MS = 70_000;

/** The focused element, through open shadow roots. */
function deepActive(): Element | null {
	let el = document.activeElement;
	while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
	return el;
}

function isEditable(el: Element | null): boolean {
	if (!el) return false;
	if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
	if (el instanceof HTMLInputElement) return true;
	return el instanceof HTMLElement && el.isContentEditable;
}

function elementOf(node: Node): Element | null {
	return node instanceof Element ? node : node.parentElement;
}

/** An ancestor with enough text around the selection for `before`/`after` (a few levels at most). */
function surroundingScope(anchor: Element, selected: number): Element {
	let el = anchor;
	for (let i = 0; i < 6 && el.parentElement && el !== document.body; i++) {
		if ((el.textContent?.length ?? 0) >= selected + 2 * SURROUND_MAX) break;
		el = el.parentElement;
	}
	return el;
}

/** What the selection says about itself, for the panel's `[browser]` block. */
function describeSelection(range: Range, text: string): SelectedText | undefined {
	const anchor = elementOf(range.commonAncestorContainer);
	if (!anchor) return undefined;
	const d = describeElement(anchor);
	const scope = surroundingScope(anchor, text.length);
	const keep = SURROUND_MAX * 4;
	let before = "";
	let after = "";
	try {
		const pre = document.createRange();
		pre.selectNodeContents(scope);
		pre.setEnd(range.startContainer, range.startOffset);
		before = pre.toString().slice(-keep);
		const post = document.createRange();
		post.selectNodeContents(scope);
		post.setStart(range.endContainer, range.endOffset);
		after = post.toString().slice(0, keep);
	} catch {
		// The range left the scope (a shadow root boundary): no surrounding text.
	}
	return buildSelectionContext({
		text,
		before,
		after,
		anchor: {
			selector: d.selector,
			tag: d.tag,
			classes: d.classes,
			...(d.id ? { id: d.id } : {}),
			...(d.source ? { source: d.source } : {}),
			...(d.component ? { component: d.component } : {}),
		},
	});
}

const STYLE = `
.bubble{position:fixed;width:${BUBBLE_WIDTH}px;box-sizing:border-box;pointer-events:auto;display:flex;flex-direction:column;gap:6px;
font:13px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#1d1b2e;color:#fff;padding:8px;
border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.3);text-align:left}
.to{font-size:11px;color:#b9b5d8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
textarea{font:inherit;color:#fff;background:#2a2840;border:1px solid #3a3850;border-radius:6px;padding:6px 8px;resize:none;
min-height:36px;max-height:160px;width:100%;box-sizing:border-box;outline:none}
textarea:focus{border-color:${ACCENT}}
.row{display:flex;align-items:center;gap:8px}
.status{flex:1;font-size:11px;color:#b9b5d8;min-width:0;overflow-wrap:anywhere}
.status.err{color:#ff9b9b}.status.ok{color:#8ee6a8}
button{font:inherit;border:0;border-radius:6px;padding:4px 10px;cursor:pointer;background:${ACCENT};color:#fff}
button:disabled{opacity:.5;cursor:default}
.mark{position:fixed;pointer-events:none;background:rgba(109,93,252,.28);border-radius:2px}`;

interface Open {
	range: Range;
	selection: SelectedText;
	host: HTMLElement;
	unmount: () => void;
	bubble: HTMLDivElement;
	input: HTMLTextAreaElement;
	status: HTMLSpanElement;
	send: HTMLButtonElement;
	marks: HTMLDivElement;
	to: HTMLDivElement;
	sending: boolean;
	/** The bubble took focus once, so the page no longer shows the selection: draw it. */
	marked: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

function install(): void {
	let open: Open | undefined;
	let target = "";
	let nextId = 1;
	const pending = new Map<number, (result: { ok: true } | { ok: false; error: string }) => void>();

	const ours = (e: Event) => open !== undefined && e.composedPath().includes(open.host);

	function close(): void {
		if (!open) return;
		clearTimeout(open.timer);
		open.unmount();
		open = undefined;
	}

	function place(): void {
		if (!open) return;
		const r = open.range.getBoundingClientRect();
		const size = { width: BUBBLE_WIDTH, height: open.bubble.offsetHeight || 96 };
		const viewport = { width: window.innerWidth, height: window.innerHeight };
		const at = placeBubble({ left: r.left, top: r.top, width: r.width, height: r.height }, size, viewport);
		open.bubble.style.left = `${at.left}px`;
		open.bubble.style.top = `${at.top}px`;
		// The page's selection disappears when the bubble takes focus: draw it instead.
		const marks: HTMLDivElement[] = [];
		if (open.marked) {
			for (const rect of [...open.range.getClientRects()].slice(0, 200)) {
				const m = document.createElement("div");
				m.className = "mark";
				Object.assign(m.style, {
					left: `${rect.left}px`,
					top: `${rect.top}px`,
					width: `${rect.width}px`,
					height: `${rect.height}px`,
				});
				marks.push(m);
			}
		}
		open.marks.replaceChildren(...marks);
	}

	function setStatus(kind: "" | "ok" | "err", text: string): void {
		if (!open) return;
		open.status.className = `status ${kind}`.trim();
		open.status.textContent = text;
	}

	function show(range: Range, selection: SelectedText): void {
		close();
		const host = document.createElement("helm-comment");
		const root = host.attachShadow({ mode: "closed" });
		const style = document.createElement("style");
		style.textContent = STYLE;
		const marks = document.createElement("div");
		const bubble = document.createElement("div");
		bubble.className = "bubble";
		const to = document.createElement("div");
		to.className = "to";
		const input = document.createElement("textarea");
		input.rows = 2;
		input.placeholder = "Comment on the highlighted text…";
		const row = document.createElement("div");
		row.className = "row";
		const status = document.createElement("span");
		status.className = "status";
		status.textContent = "Enter sends · ⇧Enter newline · Esc closes";
		const send = document.createElement("button");
		send.textContent = "Send";
		row.append(status, send);
		bubble.append(to, input, row);
		root.append(style, marks, bubble);
		// Keys typed into the bubble are not the page's (its shortcuts listen on document/window).
		for (const type of ["keydown", "keyup", "keypress", "input"] as const) {
			bubble.addEventListener(type, (e) => e.stopPropagation());
		}
		input.addEventListener("keydown", (e) => {
			if (e.key === "Escape") {
				e.preventDefault();
				close();
			} else if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing) {
				e.preventDefault();
				void submit();
			}
		});
		input.addEventListener("input", () => {
			input.style.height = "auto";
			input.style.height = `${input.scrollHeight}px`;
			place();
		});
		input.addEventListener("focus", () => {
			if (open) open.marked = true;
			place();
		});
		send.addEventListener("click", () => void submit());
		open = {
			range,
			selection,
			host,
			unmount: () => {},
			bubble,
			input,
			status,
			send,
			marks,
			to,
			sending: false,
			marked: false,
		};
		renderTarget();
		open.unmount = keepOnTop(host);
		place();
	}

	function renderTarget(): void {
		if (open) open.to.textContent = target ? `Comment ${target}` : "Comment to Helm";
	}

	async function submit(): Promise<void> {
		const cur = open;
		if (!cur || cur.sending) return;
		const text = cur.input.value.trim();
		if (!text) {
			cur.input.focus();
			return;
		}
		const port = gate.panel;
		if (!port) {
			setStatus("err", "The Helm side panel is closed.");
			return;
		}
		cur.sending = true;
		cur.send.disabled = true;
		cur.input.readOnly = true;
		setStatus("", "Sending…");
		const id = nextId++;
		const result = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				resolve({ ok: false, error: "No answer from the Helm side panel." });
			}, RESULT_TIMEOUT_MS);
			pending.set(id, (r) => {
				clearTimeout(timer);
				resolve(r);
			});
			const message: FromPage = {
				type: "comment",
				id,
				text,
				selection: cur.selection,
				viewport: { width: window.innerWidth, height: window.innerHeight },
			};
			try {
				port.postMessage(message);
			} catch (error) {
				pending.delete(id);
				clearTimeout(timer);
				resolve({ ok: false, error: (error as Error).message });
			}
		});
		if (open !== cur) return;
		cur.sending = false;
		if (result.ok) {
			setStatus("ok", "Sent ✓");
			cur.timer = setTimeout(() => {
				if (open === cur) close();
			}, SENT_MS);
		} else {
			cur.send.disabled = false;
			cur.input.readOnly = false;
			setStatus("err", `Not sent: ${result.error}`);
		}
	}

	/** After a mouse or keyboard selection: open the bubble when the selection offers one. */
	function check(): void {
		if (open && (open.input.value || open.sending)) return;
		const sel = window.getSelection();
		const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : undefined;
		const text = sel?.toString() ?? "";
		const container = range ? elementOf(range.commonAncestorContainer) : null;
		const offer = offersBubble({
			text,
			collapsed: !range || range.collapsed,
			inEditable: isEditable(deepActive()) || (container instanceof HTMLElement && container.isContentEditable),
			inBubble: !!open && !!container && open.host.contains(container),
		});
		if (!offer || !range) {
			close();
			return;
		}
		const selection = describeSelection(range, text);
		if (!selection) {
			close();
			return;
		}
		show(range.cloneRange(), selection);
	}

	let checkTimer: ReturnType<typeof setTimeout> | undefined;
	const later = () => {
		clearTimeout(checkTimer);
		checkTimer = setTimeout(check, 10);
	};
	const onPointerDown = (e: PointerEvent) => {
		if (!ours(e)) close();
	};
	const onPointerUp = (e: PointerEvent) => {
		if (!ours(e)) later();
	};
	const onKeyDown = (e: KeyboardEvent) => {
		if (!open || ours(e)) return;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
			return;
		}
		// Typing a letter with the bubble open (and no field focused) starts the comment.
		const printable = e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey;
		if (printable && !open.sending && !isEditable(deepActive())) {
			e.stopPropagation();
			open.input.focus();
		}
	};
	const onKeyUp = (e: KeyboardEvent) => {
		if (ours(e)) return;
		if (e.shiftKey || e.key === "Shift" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a")) later();
	};
	const onMove = () => place();

	function enable(): void {
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("pointerup", onPointerUp, true);
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("keyup", onKeyUp, true);
		window.addEventListener("scroll", onMove, true);
		window.addEventListener("resize", onMove);
	}

	function disable(): void {
		clearTimeout(checkTimer);
		document.removeEventListener("pointerdown", onPointerDown, true);
		document.removeEventListener("pointerup", onPointerUp, true);
		document.removeEventListener("keydown", onKeyDown, true);
		document.removeEventListener("keyup", onKeyUp, true);
		window.removeEventListener("scroll", onMove, true);
		window.removeEventListener("resize", onMove);
		close();
		for (const resolve of pending.values()) resolve({ ok: false, error: "the Helm side panel closed" });
		pending.clear();
	}

	const gate = new PanelGate<chrome.runtime.Port>({ enable, disable });

	chrome.runtime.onConnect.addListener((port) => {
		if (port.name !== SELECTION_PORT) return;
		gate.connected(port);
		port.onMessage.addListener((message: ToPage) => {
			if (message.type === "target") {
				target = message.label;
				renderTarget();
			} else if (message.type === "result") {
				const resolve = pending.get(message.id);
				pending.delete(message.id);
				resolve?.(message.ok ? { ok: true } : { ok: false, error: message.error });
			}
		});
		port.onDisconnect.addListener(() => gate.disconnected(port));
	});
}

// Once per build: after an extension reload, the new build's copy installs beside the dead one.
const installed = globalThis as { __helmSelection?: Record<string, true> };
installed.__helmSelection ??= {};
if (!installed.__helmSelection[HELM_BUILD_ID]) {
	installed.__helmSelection[HELM_BUILD_ID] = true;
	install();
}
