/**
 * The side panel's composer, made to work like Dispatch's (the Helm app's composer and the terminal
 * Dispatch editor):
 *
 * - `@` at the start of a word opens a list of captains (handle, name, headline or purpose), filtered
 *   as you type; ↑/↓ move, Tab or Enter insert `@handle `, Esc closes, a click inserts. The rows and
 *   their order come from the native host, which runs Dispatch's own `mentionRows`; the last row says
 *   when sending creates a captain or names an archived one.
 * - Under the box, where the text goes: `→ Docs`, `creates captain “X”`, `mentions A, B: Dispatch
 *   decides` (the app's address hint), from the router's own `parseAddress`/`readMentions`.
 * - Enter sends, ⇧Enter (or ⌥Enter) adds a line, ⌘/Ctrl+Enter sends too; nothing happens mid-IME.
 * - ↑ on the first line walks back through sent messages, ↓ on the last line forward.
 * - Pasted images become attachments (thumbnails with ×) and go with the message.
 */

import type { ComposeAddress, ComposeResult } from "../../src/browser/compose.ts";
import { applyMention, InputHistory } from "./compose-text.ts";

export interface PastedImage {
	name: string;
	mimeType: string;
	/** Base64, no data: prefix. */
	data: string;
}

export interface ComposerElements {
	input: HTMLTextAreaElement;
	list: HTMLElement;
	address: HTMLElement;
	attachments: HTMLElement;
}

export interface ComposerOptions {
	/** The host's `mentions` method. */
	mentions: (text: string, cursor: number) => Promise<ComposeResult>;
	submit: () => void;
	/** The text or the attachments changed (to save the draft). */
	changed: () => void;
	history?: readonly string[];
	/** The history changed (to save it). */
	historyChanged?: (entries: readonly string[]) => void;
	error?: (message: string) => void;
}

type Row = ComposeResult["rows"][number];

export class Composer {
	readonly images: Array<PastedImage & { url: string }> = [];
	private readonly els: ComposerElements;
	private readonly options: ComposerOptions;
	private readonly history: InputHistory;
	private rows: Row[] = [];
	private query: string | undefined;
	private active = 0;
	/** The text the list was closed on with Esc: it stays closed until the text changes. */
	private closedFor: string | undefined;
	private seq = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(els: ComposerElements, options: ComposerOptions) {
		this.els = els;
		this.options = options;
		this.history = new InputHistory(options.history ?? []);
		const input = els.input;
		input.addEventListener("keydown", (e) => this.onKey(e));
		input.addEventListener("input", () => {
			this.history.edited();
			this.options.changed();
			this.refresh(0);
		});
		input.addEventListener("click", () => this.refresh(0));
		input.addEventListener("keyup", (e) => {
			if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) this.refresh(0);
		});
		input.addEventListener("blur", () => this.close());
		input.addEventListener("paste", (e) => this.onPaste(e));
	}

	get text(): string {
		return this.els.input.value;
	}

	/** Set the whole text (a restored draft, or "" after sending), cursor at the end. */
	setText(text: string): void {
		this.els.input.value = text;
		this.els.input.setSelectionRange(text.length, text.length);
		this.closedFor = undefined;
		this.refresh(0);
	}

	/** A message was sent: remember it for ↑, clear the box and the attachments. */
	sent(typed: string): void {
		this.history.record(typed);
		this.options.historyChanged?.(this.history.all);
		this.images.splice(0);
		this.renderImages();
		this.setText("");
	}

	/** Sent messages from storage (the panel reads them after the composer exists). */
	restoreHistory(entries: readonly string[]): void {
		for (const entry of entries) this.history.record(entry);
	}

	get open(): boolean {
		return this.query !== undefined && this.rows.length > 0 && this.closedFor !== this.text;
	}

	/** Ask the host again after `ms` (0: now). */
	refresh(ms = 60): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.update(), ms);
	}

	private async update(): Promise<void> {
		const seq = ++this.seq;
		const text = this.text;
		const cursor = this.els.input.selectionStart ?? text.length;
		// No `@` anywhere: no completion and no address, no need to ask.
		if (!text.includes("@")) {
			this.show(undefined, [], undefined);
			return;
		}
		try {
			const result = await this.options.mentions(text, cursor);
			if (seq !== this.seq) return;
			this.show(result.query, result.rows, result.address);
		} catch {
			if (seq === this.seq) this.show(undefined, [], undefined);
		}
	}

	private show(query: string | undefined, rows: Row[], address: ComposeAddress | undefined): void {
		if (query !== this.query) this.active = 0;
		this.query = query;
		this.rows = rows;
		this.active = Math.min(this.active, Math.max(0, rows.length - 1));
		this.renderList();
		this.renderAddress(address);
	}

	private close(): void {
		this.query = undefined;
		this.rows = [];
		this.renderList();
	}

	private choose(index: number): void {
		const row = this.rows[index];
		const query = this.query;
		if (!row || query === undefined) return;
		const input = this.els.input;
		const next = applyMention(input.value, input.selectionStart ?? input.value.length, query, row.handle);
		if (!next) return;
		input.value = next.text;
		input.setSelectionRange(next.cursor, next.cursor);
		this.close();
		this.history.edited();
		this.options.changed();
		this.refresh(0);
	}

	private onKey(e: KeyboardEvent): void {
		if (e.isComposing || e.keyCode === 229) return;
		const plain = !(e.shiftKey || e.metaKey || e.ctrlKey || e.altKey);
		if (this.open) {
			const n = this.rows.length;
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				this.active = e.key === "ArrowDown" ? (this.active + 1) % n : (this.active + n - 1) % n;
				this.renderList();
				return;
			}
			if ((e.key === "Tab" || e.key === "Enter") && plain) {
				e.preventDefault();
				this.choose(this.active);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				this.closedFor = this.text;
				this.renderList();
				return;
			}
		}
		if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
			e.preventDefault();
			this.close();
			this.options.submit();
			return;
		}
		if ((e.key === "ArrowUp" || e.key === "ArrowDown") && plain) this.walkHistory(e);
	}

	private walkHistory(e: KeyboardEvent): void {
		const input = this.els.input;
		const cursor = input.selectionStart ?? 0;
		const value = input.value;
		const firstLine = !value.slice(0, cursor).includes("\n");
		const lastLine = !value.slice(input.selectionEnd ?? cursor).includes("\n");
		let next: string | undefined;
		// ↑ walks back from an empty box or while walking; typed text is never replaced.
		if (e.key === "ArrowUp" && firstLine && (value.trim() === "" || this.history.walking))
			next = this.history.up(value);
		else if (e.key === "ArrowDown" && lastLine && this.history.walking) next = this.history.down();
		if (next === undefined) return;
		e.preventDefault();
		input.value = next;
		input.setSelectionRange(next.length, next.length);
		this.options.changed();
		this.refresh(0);
	}

	private onPaste(e: ClipboardEvent): void {
		const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
		if (files.length === 0) return;
		// Images only (a screenshot copied to the clipboard): attach them; text pastes as usual.
		if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
		for (const file of files) {
			const reader = new FileReader();
			reader.onload = () => {
				const url = String(reader.result);
				const n = this.images.length + 1;
				const ext = file.type.split("/")[1] ?? "png";
				this.images.push({
					name: n === 1 ? `pasted image.${ext}` : `pasted image ${n}.${ext}`,
					mimeType: file.type,
					data: url.slice(url.indexOf(",") + 1),
					url,
				});
				this.renderImages();
				this.options.changed();
			};
			reader.onerror = () => this.options.error?.(`Could not read the pasted image: ${reader.error?.message}`);
			reader.readAsDataURL(file);
		}
	}

	private renderList(): void {
		const list = this.els.list;
		const open = this.open;
		list.hidden = !open;
		this.els.input.setAttribute("aria-expanded", String(open));
		list.replaceChildren();
		if (!open) return;
		this.rows.forEach((row, i) => {
			const item = document.createElement("div");
			item.className = `mention ${row.kind}${i === this.active ? " active" : ""}`;
			item.setAttribute("role", "option");
			item.setAttribute("aria-selected", String(i === this.active));
			item.dataset.handle = row.handle;
			const label = document.createElement("span");
			label.className = "label";
			label.textContent = row.label;
			const desc = document.createElement("span");
			desc.className = "desc";
			desc.textContent = row.description;
			item.append(label, desc);
			// mousedown, not click: the textarea keeps the focus (and the cursor).
			item.addEventListener("mousedown", (e) => {
				e.preventDefault();
				this.choose(i);
			});
			item.addEventListener("mouseenter", () => {
				this.active = i;
				for (const [j, el] of [...list.children].entries()) el.classList.toggle("active", j === i);
			});
			list.append(item);
		});
		list.children[this.active]?.scrollIntoView({ block: "nearest" });
	}

	private renderAddress(address: ComposeAddress | undefined): void {
		const el = this.els.address;
		let text = "";
		let tone = "";
		switch (address?.kind) {
			case "match":
				text = `→ ${address.name}`;
				break;
			case "create":
				text = `creates captain “${address.name}”`;
				tone = "warn";
				break;
			case "archived":
				text = `@${address.ref} is archived: /captain unarchive it first`;
				tone = "err";
				break;
			case "ambiguous":
				text = `matches ${address.captainIds.join(", ")}: Helm will ask which`;
				tone = "warn";
				break;
			case "several":
				text = `mentions ${address.names.join(", ")}: Dispatch decides`;
				tone = "warn";
				break;
			default:
				break;
		}
		el.textContent = text;
		el.title = text;
		el.className = `address small ${tone}`.trim();
	}

	renderImages(): void {
		const box = this.els.attachments;
		box.replaceChildren();
		this.images.forEach((image, i) => {
			const thumb = document.createElement("span");
			thumb.className = "thumb";
			thumb.title = image.name;
			const img = document.createElement("img");
			img.src = image.url;
			img.alt = image.name;
			const remove = document.createElement("button");
			remove.type = "button";
			remove.textContent = "×";
			remove.title = "Remove";
			remove.addEventListener("click", () => {
				this.images.splice(i, 1);
				this.renderImages();
				this.options.changed();
			});
			thumb.append(img, remove);
			box.append(thumb);
		});
	}
}
