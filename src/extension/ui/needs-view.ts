/**
 * The `/needs` overlay (also on `alt+n`): what captains need from the user, and a way to answer
 * each item in place without leaving the bridge.
 *
 * Two screens. The list: every needs-you item, open ones first (⚑), answered ones after (✓).
 * Enter opens one: the item in context (captain, when it was asked, text, linked thread or PR,
 * the answer so far) and its choices: the captain's options, "Write an answer…", and showing
 * the linked thread or the captain's thread. Picking an option sends it; Tab on an option adds a
 * note first. Esc goes back (from the item to the list, from the list out). Nothing here opens
 * by itself: the user opens it.
 *
 * All I/O goes through `NeedsActions`, so tests drive the component without helmd.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	type KeybindingsManager,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	answerText,
	isAnswered,
	type NeedChoice,
	type NeedEntry,
	needChoices,
	needContextLines,
	needEntries,
	needState,
} from "./needs-model.ts";
import type { UiSnapshot } from "./state.ts";
import { fit, padRight, type Style, themeStyle } from "./text.ts";

export interface NeedsActions {
	snapshot(): UiSnapshot;
	onChange(listener: () => void): () => void;
	/** Deliver the answer (`needsYou.answer`); returns a short confirmation. */
	answer(entry: NeedEntry, answer: { option?: string; text?: string }): Promise<string>;
	/** Print a thread into the bridge (like /thread) after the overlay closes. */
	showThread(threadId: string): void;
}

type Screen =
	| { kind: "list" }
	| { kind: "item"; captainId: string; itemId: string }
	| { kind: "write"; captainId: string; itemId: string; option?: string };

export class NeedsView implements Component, Focusable {
	private _focused = false;
	private readonly tui: TUI;
	private readonly keys: KeybindingsManager;
	private readonly actions: NeedsActions;
	private readonly done: (result: string | undefined) => void;
	private readonly s: Style;
	private readonly theme: Theme;
	private readonly now: () => number;
	private entries: NeedEntry[] = [];
	private listIndex = 0;
	private choiceIndex = 0;
	private screen: Screen = { kind: "list" };
	/** Opened straight onto one item: Esc there closes instead of showing the list. */
	private readonly direct: boolean;
	private input: Input | undefined;
	private flash: { text: string; tone: "muted" | "error" | "success" } | undefined;
	private busy = false;
	private closed = false;
	private readonly offChange: () => void;

	constructor(
		tui: TUI,
		theme: Theme,
		keys: KeybindingsManager,
		actions: NeedsActions,
		done: (result: string | undefined) => void,
		options: { itemId?: string; now?: () => number } = {},
	) {
		this.tui = tui;
		this.keys = keys;
		this.actions = actions;
		this.done = done;
		this.theme = theme;
		this.s = themeStyle(theme);
		this.now = options.now ?? Date.now;
		this.refresh();
		const start = options.itemId ? this.entries.find((e) => e.item.id === options.itemId) : undefined;
		this.direct = start !== undefined;
		if (start) this.openItem(start);
		else {
			// The first open item is where the user most likely wants to be.
			this.listIndex = 0;
		}
		this.offChange = actions.onChange(() => {
			this.refresh();
			this.tui.requestRender();
		});
	}

	private refresh(): void {
		const selected = this.entries[this.listIndex];
		this.entries = needEntries(this.actions.snapshot().captains);
		const again = selected
			? this.entries.findIndex((e) => e.captainId === selected.captainId && e.item.id === selected.item.id)
			: -1;
		this.listIndex = again >= 0 ? again : Math.min(this.listIndex, Math.max(0, this.entries.length - 1));
		// The open item was resolved (or its captain archived): back to the list, saying so.
		if (this.screen.kind !== "list" && !this.current()) {
			this.screen = { kind: "list" };
			this.input = undefined;
			this.flash = { text: "That item was resolved by its captain.", tone: "muted" };
		}
	}

	private current(): NeedEntry | undefined {
		const sc = this.screen;
		if (sc.kind === "list") return undefined;
		return this.entries.find((e) => e.captainId === sc.captainId && e.item.id === sc.itemId);
	}

	private openItem(entry: NeedEntry): void {
		this.screen = { kind: "item", captainId: entry.captainId, itemId: entry.item.id };
		this.choiceIndex = 0;
		this.flash = undefined;
	}

	private close(result?: string): void {
		if (this.closed) return;
		this.closed = true;
		this.done(result);
	}

	handleInput(data: string): void {
		try {
			this.handleKey(data);
		} catch (error) {
			this.flash = { text: error instanceof Error ? error.message : String(error), tone: "error" };
		}
		this.tui.requestRender();
	}

	private cancel(data: string): boolean {
		return this.keys.matches(data, "tui.select.cancel");
	}

	private handleKey(data: string): void {
		const sc = this.screen;
		if (sc.kind === "write") {
			this.input?.handleInput(data);
			return;
		}
		const up = this.keys.matches(data, "tui.select.up") || data === "k";
		const down = this.keys.matches(data, "tui.select.down") || data === "j";
		const enter = this.keys.matches(data, "tui.select.confirm");
		if (sc.kind === "list") {
			if (this.cancel(data) || data === "q") {
				this.close();
				return;
			}
			if (up) this.listIndex = Math.max(0, this.listIndex - 1);
			else if (down) this.listIndex = Math.min(this.entries.length - 1, this.listIndex + 1);
			else if (enter) {
				const entry = this.entries[this.listIndex];
				if (entry) this.openItem(entry);
			}
			return;
		}
		const entry = this.current();
		if (!entry) return;
		const choices = needChoices(entry);
		if (this.cancel(data)) {
			if (this.direct) {
				this.close();
				return;
			}
			this.screen = { kind: "list" };
			this.flash = undefined;
			return;
		}
		if (up) this.choiceIndex = Math.max(0, this.choiceIndex - 1);
		else if (down) this.choiceIndex = Math.min(choices.length - 1, this.choiceIndex + 1);
		else if (/^[1-9]$/.test(data)) {
			const n = Number(data) - 1;
			if (choices[n]?.kind === "option") {
				this.choiceIndex = n;
				this.choose(entry, choices[n]);
			}
		} else if (data === "\t") {
			const choice = choices[this.choiceIndex];
			if (choice?.kind === "option" && entry.item.allowText !== false) this.startWriting(entry, choice.value);
		} else if (enter) {
			const choice = choices[this.choiceIndex];
			if (choice) this.choose(entry, choice);
		}
	}

	private choose(entry: NeedEntry, choice: NeedChoice): void {
		if (this.busy) return;
		if (choice.kind === "option") this.send(entry, { option: choice.value ?? choice.label });
		else if (choice.kind === "write") this.startWriting(entry);
		else if (choice.value) {
			this.actions.showThread(choice.value);
			this.close(choice.value);
		}
	}

	private startWriting(entry: NeedEntry, option?: string): void {
		const input = new Input({ prompt: "" });
		input.focused = this._focused;
		const back = (): void => {
			this.input = undefined;
			this.screen = { kind: "item", captainId: entry.captainId, itemId: entry.item.id };
			this.tui.requestRender();
		};
		input.onSubmit = (value) => {
			const text = value.trim();
			back();
			if (text || option) this.send(entry, option ? { option, text } : { text });
		};
		input.onEscape = back;
		this.input = input;
		const screen: Screen = { kind: "write", captainId: entry.captainId, itemId: entry.item.id };
		if (option) screen.option = option;
		this.screen = screen;
		this.flash = undefined;
	}

	private send(entry: NeedEntry, answer: { option?: string; text?: string }): void {
		this.busy = true;
		this.flash = { text: `sending to ${entry.captainName}…`, tone: "muted" };
		this.actions
			.answer(entry, answer)
			.then((text) => {
				this.flash = { text, tone: "success" };
				// Back to the list, where the item now shows as answered; the next open item is selected.
				if (this.direct) {
					this.close(entry.item.id);
					return;
				}
				this.screen = { kind: "list" };
				const next = this.entries.findIndex(
					(e) => !isAnswered(e.item) && !(e.item.id === entry.item.id && e.captainId === entry.captainId),
				);
				if (next >= 0) this.listIndex = next;
			})
			.catch((error: unknown) => {
				this.flash = { text: error instanceof Error ? error.message : String(error), tone: "error" };
			})
			.finally(() => {
				this.busy = false;
				this.tui.requestRender();
			});
	}

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		if (this.input) this.input.focused = value;
	}

	invalidate(): void {
		this.input?.invalidate();
	}

	dispose(): void {
		this.closed = true;
		this.offChange();
	}

	// ------------------------------------------------------------------ rendering

	render(width: number): string[] {
		try {
			return this.renderUnsafe(width);
		} catch (error) {
			return [fit(`/needs failed to render: ${error instanceof Error ? error.message : String(error)}`, width)];
		}
	}

	private renderUnsafe(width: number): string[] {
		const s = this.s;
		const w = Math.max(24, width);
		const inner = w - 4;
		const border = (t: string) => s.fg("muted", t);
		const row = (content = "") => `${border("│")} ${padRight(fit(content, inner), inner)} ${border("│")}`;
		const open = this.entries.filter((e) => !isAnswered(e.item)).length;
		const answered = this.entries.length - open;
		const counts = [
			open > 0 ? s.fg("warning", `${open} need${open === 1 ? "s" : ""} you`) : s.fg("muted", "nothing open"),
			answered > 0 ? s.fg("success", `${answered} answered`) : "",
		]
			.filter(Boolean)
			.join(s.fg("dim", " · "));
		const title = ` ${s.bold(s.fg("warning", "⚑ Needs you"))}  ${counts} `;
		const fill = Math.max(0, w - 3 - visibleWidth(title));
		const lines = [border("╭─") + fit(title, w - 3) + border(`${"─".repeat(fill)}╮`)];
		const body = this.screen.kind === "list" ? this.renderList(inner) : this.renderItem(inner);
		for (const l of body) lines.push(row(l));
		lines.push(border(`├${"─".repeat(w - 2)}┤`));
		lines.push(row(this.renderFooter(inner)));
		lines.push(border(`╰${"─".repeat(w - 2)}╯`));
		return lines.map((l) => fit(l, w));
	}

	private renderList(width: number): string[] {
		const s = this.s;
		if (this.entries.length === 0) return [s.fg("muted", "Nothing needs you right now.")];
		const nameW = Math.min(18, Math.max(...this.entries.map((e) => visibleWidth(e.captainName))));
		const now = this.now();
		return this.entries.map((e, i) => {
			const selected = i === this.listIndex;
			const state = needState(e.item, now);
			const marker = isAnswered(e.item) ? s.fg("success", "✓") : s.fg("warning", "⚑");
			const right = isAnswered(e.item) ? `answered: ${answerText(e.item)}` : state.text;
			const rightW = Math.min(Math.max(8, Math.floor(width * 0.3)), visibleWidth(right));
			const textW = Math.max(4, width - 2 - 2 - nameW - 2 - rightW - 2);
			const text = isAnswered(e.item) ? s.fg("muted", fit(e.item.text, textW)) : fit(e.item.text, textW);
			const line = `${selected ? s.fg("accent", "▶") : " "} ${marker} ${s.bold(padRight(e.captainName, nameW))}  ${padRight(text, textW)}  ${s.fg(state.tone, fit(right, rightW))}`;
			return selected ? this.theme.bg("selectedBg", padRight(fit(line, width), width)) : line;
		});
	}

	private renderItem(width: number): string[] {
		const s = this.s;
		const entry = this.current();
		if (!entry) return [s.fg("muted", "That item is gone.")];
		const out: string[] = [];
		const [head, text, ...rest] = needContextLines(entry, this.now());
		out.push(s.fg("warning", head ?? ""));
		out.push("");
		for (const l of wrapTextWithAnsi(text ?? "", width)) out.push(s.bold(l));
		for (const l of rest) {
			const tone = l.startsWith("✓") ? "success" : "muted";
			for (const w of wrapTextWithAnsi(l, width)) out.push(s.fg(tone, w));
		}
		out.push("");
		const choices = needChoices(entry);
		let n = 0;
		choices.forEach((c, i) => {
			const selected = i === this.choiceIndex;
			const pointer = selected ? s.fg("accent", "▶") : " ";
			const key = c.kind === "option" ? `${++n}.` : c.kind === "write" ? "✎" : "→";
			const label = c.kind === "option" ? s.bold(c.label) : c.kind === "write" ? c.label : s.fg("muted", c.label);
			const desc = c.description ? s.fg("dim", `  ${c.description}`) : "";
			const line = fit(`${pointer} ${s.fg(c.kind === "option" ? "accent" : "dim", key)} ${label}${desc}`, width);
			out.push(selected ? this.theme.bg("selectedBg", padRight(line, width)) : line);
			// Separate the answers from the ways to look around.
			if (c.kind !== "thread" && c.kind !== "captain" && choices[i + 1] && choices[i + 1]!.kind !== c.kind)
				if (choices[i + 1]!.kind === "thread" || choices[i + 1]!.kind === "captain") out.push("");
		});
		return out;
	}

	private renderFooter(width: number): string {
		const s = this.s;
		const sc = this.screen;
		if (sc.kind === "write" && this.input) {
			const entry = this.current();
			const label = sc.option ? `${sc.option} + note` : `answer ${entry?.captainName ?? ""}`;
			const prompt = `${s.fg("accent", label)} ${s.fg("dim", "›")} `;
			return prompt + (this.input.render(Math.max(10, width - visibleWidth(prompt)))[0] ?? "");
		}
		if (this.flash) return s.fg(this.flash.tone, fit(this.flash.text, width));
		const keys: Array<[string, string]> =
			sc.kind === "list"
				? [
						["↑↓", "select"],
						["enter", "open"],
						["esc", "close"],
					]
				: [
						["↑↓", "select"],
						["enter", "choose"],
						["1-9", "pick"],
						["tab", "pick + note"],
						["esc", this.direct ? "close" : "back"],
					];
		let out = "";
		for (const [k, label] of keys) {
			const part = `${s.bold(k)} ${s.fg("dim", label)}`;
			const next = out ? `${out}  ${part}` : part;
			if (visibleWidth(next) > width) break;
			out = next;
		}
		return out;
	}
}
