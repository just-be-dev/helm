/**
 * The /helm dashboard: an overlay with captains and their crew (top), the selected thread's
 * state, last reply and transcript tail (bottom), and keys to message, stop, or archive.
 *
 * helmd has no per-token stream, so while the overlay is open it polls `thread.list` and
 * `thread.read` for the selected thread. Every request goes through `DashboardActions`, so the
 * component itself does no I/O and can be driven in tests.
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
import type { ThreadReadResult } from "../../protocol/methods.ts";
import type { Thread, TranscriptItem } from "../../protocol/model.ts";
import { buildDashboardRows, buildThreadDetail, type DashboardRow } from "./dashboard-model.ts";
import type { UiSnapshot } from "./state.ts";
import { fit, padLeft, padRight, type Style, themeStyle } from "./text.ts";
import { buildWidgetModel } from "./widget-model.ts";

export interface DashboardActions {
	snapshot(): UiSnapshot;
	onChange(listener: () => void): () => void;
	refreshThreads(): Promise<unknown>;
	readThread(threadId: string): Promise<ThreadReadResult>;
	/** Returns a short confirmation for the status line. */
	send(row: DashboardRow, text: string): Promise<string>;
	stop(threadId: string): Promise<string>;
	archive(threadId: string): Promise<string>;
	/** Print the thread into Dispatch (like /thread) after the overlay closes. */
	printThread(threadId: string): void;
}

export interface DashboardOptions {
	pollMs?: number;
	now?: () => number;
}

type Mode =
	| { kind: "browse" }
	| { kind: "message"; row: DashboardRow }
	| { kind: "confirm"; action: "stop" | "archive"; threadId: string };

interface Detail {
	threadId: string;
	thread?: Thread;
	items?: TranscriptItem[];
	error?: string;
}

/** Title of the detail pane: the captain, or the crew thread's id and name. */
function selectionTitle(row: DashboardRow): string {
	if (row.kind === "captain") return `${row.label} · captain`;
	return row.name ? `${row.label} · ${row.name}` : row.label;
}

export class HelmDashboard implements Component, Focusable {
	private _focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keys: KeybindingsManager;
	private readonly actions: DashboardActions;
	private readonly done: (result: string | undefined) => void;
	private readonly opts: DashboardOptions;
	private readonly style: Style;
	private rows: DashboardRow[] = [];
	private selected: string | undefined;
	private scroll = 0;
	private mode: Mode = { kind: "browse" };
	private input: Input | undefined;
	private detail: Detail | undefined;
	private flash: { text: string; tone: "muted" | "error" | "success" } | undefined;
	private pollTimer: NodeJS.Timeout | undefined;
	private readSeq = 0;
	private closed = false;
	private readonly offChange: () => void;

	constructor(
		tui: TUI,
		theme: Theme,
		keys: KeybindingsManager,
		actions: DashboardActions,
		done: (result: string | undefined) => void,
		opts: DashboardOptions = {},
	) {
		this.tui = tui;
		this.theme = theme;
		this.keys = keys;
		this.actions = actions;
		this.done = done;
		this.opts = opts;
		this.style = themeStyle(theme);
		this.rebuildRows();
		this.offChange = actions.onChange(() => {
			this.rebuildRows();
			this.tui.requestRender();
		});
		void this.poll();
	}

	private now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	private rebuildRows(): void {
		const snap = this.actions.snapshot();
		const before = Math.max(
			0,
			this.rows.findIndex((r) => r.threadId === this.selected),
		);
		this.rows = buildDashboardRows(snap.captains, snap.threads ?? [], this.now());
		if (!this.selected || !this.rows.some((r) => r.threadId === this.selected)) {
			// The selected thread went away (archived): stay at the same place in the list.
			const had = this.selected !== undefined;
			this.selected = this.rows[Math.min(before, this.rows.length - 1)]?.threadId;
			if (had) void this.loadDetail();
		}
	}

	private selectedRow(): DashboardRow | undefined {
		return this.rows.find((r) => r.threadId === this.selected);
	}

	private async poll(): Promise<void> {
		if (this.closed) return;
		try {
			await this.actions.refreshThreads();
			await this.loadDetail();
		} catch {
			// shown through detail.error / the stale header
		}
		if (this.closed) return;
		this.pollTimer = setTimeout(() => void this.poll(), this.opts.pollMs ?? 1500);
		this.pollTimer.unref?.();
	}

	private async loadDetail(): Promise<void> {
		const threadId = this.selected;
		if (!threadId) {
			this.detail = undefined;
			return;
		}
		const seq = ++this.readSeq;
		try {
			const result = await this.actions.readThread(threadId);
			if (this.closed || seq !== this.readSeq) return;
			const detail: Detail = { threadId, thread: result.thread };
			if (result.transcript) detail.items = result.transcript.items;
			this.detail = detail;
		} catch (error) {
			if (this.closed || seq !== this.readSeq) return;
			const keep = this.detail?.threadId === threadId ? this.detail : { threadId };
			this.detail = { ...keep, error: error instanceof Error ? error.message : String(error) };
		}
		this.tui.requestRender();
	}

	private move(delta: number): void {
		if (this.rows.length === 0) return;
		const index = Math.max(
			0,
			this.rows.findIndex((r) => r.threadId === this.selected),
		);
		const next = Math.min(this.rows.length - 1, Math.max(0, index + delta));
		if (this.rows[next]?.threadId === this.selected) return;
		this.selected = this.rows[next]?.threadId;
		this.flash = undefined;
		void this.loadDetail();
	}

	private close(result?: string): void {
		if (this.closed) return;
		this.closed = true;
		this.done(result);
	}

	private setFlash(text: string, tone: "muted" | "error" | "success" = "muted"): void {
		this.flash = { text, tone };
		this.tui.requestRender();
	}

	private run(task: Promise<string>): void {
		this.setFlash("working…");
		task
			.then((text) => this.setFlash(text, "success"))
			.catch((error: unknown) => this.setFlash(error instanceof Error ? error.message : String(error), "error"))
			.finally(() => void this.loadDetail());
	}

	handleInput(data: string): void {
		try {
			this.handleKey(data);
		} catch (error) {
			this.setFlash(error instanceof Error ? error.message : String(error), "error");
		}
		this.tui.requestRender();
	}

	private handleKey(data: string): void {
		const mode = this.mode;
		if (mode.kind === "message") {
			this.input?.handleInput(data);
			return;
		}
		if (mode.kind === "confirm") {
			if (data === "y" || data === "Y") {
				this.mode = { kind: "browse" };
				this.run(mode.action === "stop" ? this.actions.stop(mode.threadId) : this.actions.archive(mode.threadId));
			} else if (data === "n" || data === "N" || this.keys.matches(data, "tui.select.cancel")) {
				this.mode = { kind: "browse" };
				this.flash = undefined;
			}
			return;
		}
		const nav: Array<[boolean, () => void]> = [
			[this.keys.matches(data, "tui.select.cancel") || data === "q", () => this.close()],
			[this.keys.matches(data, "tui.select.up") || data === "k", () => this.move(-1)],
			[this.keys.matches(data, "tui.select.down") || data === "j", () => this.move(1)],
			[this.keys.matches(data, "tui.select.pageUp"), () => this.move(-10)],
			[this.keys.matches(data, "tui.select.pageDown"), () => this.move(10)],
			[data === "r", () => this.refresh()],
		];
		const hit = nav.find(([matched]) => matched);
		if (hit) {
			hit[1]();
			return;
		}
		const row = this.selectedRow();
		if (row) this.rowAction(data, row);
	}

	private refresh(): void {
		this.setFlash("refreshing…");
		void this.actions
			.refreshThreads()
			.then(() => this.loadDetail())
			.then(() => this.setFlash("refreshed"))
			.catch((error: unknown) => this.setFlash(String(error), "error"));
	}

	private rowAction(data: string, row: DashboardRow): void {
		if (data === "m" || this.keys.matches(data, "tui.select.confirm")) {
			this.startMessage(row);
		} else if (data === "t") {
			this.actions.printThread(row.threadId);
			this.close(row.threadId);
		} else if (data === "s") {
			this.mode = { kind: "confirm", action: "stop", threadId: row.threadId };
		} else if (data === "a") {
			if (row.kind === "captain") this.setFlash("archive a captain with /captain archive", "error");
			else this.mode = { kind: "confirm", action: "archive", threadId: row.threadId };
		}
	}

	private startMessage(row: DashboardRow): void {
		const input = new Input({ prompt: "" });
		input.focused = this.focused;
		input.onSubmit = (value) => {
			const text = value.trim();
			this.mode = { kind: "browse" };
			this.input = undefined;
			if (text) this.run(this.actions.send(row, text));
			this.tui.requestRender();
		};
		input.onEscape = () => {
			this.mode = { kind: "browse" };
			this.input = undefined;
			this.tui.requestRender();
		};
		this.input = input;
		this.mode = { kind: "message", row };
		this.flash = undefined;
	}

	/** Focusable: the TUI sets this; the inline input needs it for the hardware cursor (IME). */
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
		if (this.pollTimer) clearTimeout(this.pollTimer);
		this.offChange();
	}

	// ------------------------------------------------------------------ rendering

	render(width: number): string[] {
		try {
			return this.renderUnsafe(width);
		} catch (error) {
			return [fit(`helm dashboard failed to render: ${error instanceof Error ? error.message : String(error)}`, width)];
		}
	}

	private renderUnsafe(width: number): string[] {
		const s = this.style;
		const w = Math.max(20, width);
		const inner = w - 4;
		const height = Math.max(12, Math.floor((this.tui.terminal?.rows ?? 30) * 0.85));
		const border = (t: string) => s.fg("muted", t);
		const row = (content = "") => `${border("│")} ${padRight(content, inner)} ${border("│")}`;
		const rule = (title = "", right = "") => {
			const t = title ? ` ${title} ` : "";
			const r = right ? ` ${right} ` : "";
			const fill = Math.max(0, w - 2 - visibleWidth(t) - visibleWidth(r) - 1);
			return border("├─") + t + border("─".repeat(fill)) + r + border("┤");
		};

		const snap = this.actions.snapshot();
		const model = buildWidgetModel(snap, { nowMs: this.now(), maxLines: 1 });
		const headerText = model.header.segments.map((seg) => s.fg(seg.tone, seg.text)).join(s.fg("dim", " · "));
		// When not live, the header's first segment already says so (and since when).
		const live = snap.connection === "live" ? s.fg("success", "live") : "";
		const top = (() => {
			const title = ` ${s.bold(s.fg("accent", "Helm"))}  ${headerText} `;
			const right = live ? ` ${live} ` : "";
			const fill = Math.max(0, w - 2 - visibleWidth(title) - visibleWidth(right) - 1);
			return border("╭─") + fit(title, w - 4 - visibleWidth(right)) + border("─".repeat(fill)) + right + border("╮");
		})();

		const footerLines = 2; // rule + keys
		const chrome = 2 + 1 + footerLines; // top, bottom, middle rule, footer
		const bodyH = Math.max(6, height - chrome);
		const listH = Math.min(Math.max(1, this.rows.length), Math.max(3, Math.floor(bodyH * 0.45)));
		const detailH = Math.max(3, bodyH - listH);

		const lines: string[] = [top];
		for (const l of this.renderList(inner, listH)) lines.push(row(l));
		const sel = this.selectedRow();
		lines.push(rule(sel ? s.bold(fit(selectionTitle(sel), inner - 10)) : ""));
		for (const l of this.renderDetail(inner, detailH)) lines.push(row(l));
		lines.push(rule());
		lines.push(row(this.renderFooter(inner)));
		lines.push(border(`╰${"─".repeat(w - 2)}╯`));
		return lines.map((l) => fit(l, w));
	}

	private renderList(width: number, height: number): string[] {
		const s = this.style;
		if (this.rows.length === 0) {
			const snap = this.actions.snapshot();
			const text =
				snap.syncedAt === undefined ? "Not connected to helmd yet." : "No captains yet. Create one with /captain new.";
			return [s.fg("dim", text), ...Array(Math.max(0, height - 1)).fill("")];
		}
		const index = Math.max(
			0,
			this.rows.findIndex((r) => r.threadId === this.selected),
		);
		// When not everything fits, the last line says what is above and below.
		const overflow = this.rows.length > height;
		const view = overflow ? Math.max(1, height - 1) : height;
		if (index < this.scroll) this.scroll = index;
		if (index >= this.scroll + view) this.scroll = index - view + 1;
		this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.rows.length - view)));
		const visible = this.rows.slice(this.scroll, this.scroll + view);
		const widest = (kind: DashboardRow["kind"], max: number) =>
			Math.min(max, Math.max(4, ...this.rows.filter((r) => r.kind === kind).map((r) => visibleWidth(r.label))));
		const captainW = widest("captain", 24);
		const idW = widest("crew", 18);
		const out = visible.map((r) =>
			this.formatListRow(r, width, r.kind === "captain" ? captainW : idW, r.threadId === this.selected),
		);
		while (out.length < view) out.push("");
		if (overflow) {
			const above = this.scroll;
			const below = this.rows.length - (this.scroll + view);
			const parts = [above > 0 ? `↑ ${above} above` : "", below > 0 ? `↓ ${below} more` : ""].filter(Boolean);
			out.push(s.fg("dim", fit(`  ${parts.join(" · ")}`, width)));
		}
		return out;
	}

	private formatListRow(r: DashboardRow, width: number, labelW: number, selected: boolean): string {
		const s = this.style;
		const pointer = selected ? s.fg("accent", "▶") : " ";
		const idW = labelW;
		let line: string;
		if (r.kind === "captain") {
			const nameW = width >= 60 ? labelW : Math.min(labelW, visibleWidth(r.label));
			const label = s.bold(padRight(r.label, nameW));
			const right = [r.counts, r.age].filter(Boolean).join(" · ");
			const rightW = width >= 60 ? visibleWidth(right) : 0;
			const leftW = width - 4 - nameW - 2 - (rightW ? rightW + 2 : 0);
			const summary = s.fg(r.summaryTone, padRight(r.summary, Math.max(0, leftW)));
			line = `${pointer} ${s.fg(r.markerTone, r.marker)} ${label}  ${summary}${rightW ? `  ${s.fg("dim", right)}` : ""}`;
		} else {
			const wide = width >= 72;
			const id = padRight(r.label, idW);
			const nameW = wide ? Math.min(22, Math.max(8, Math.floor(width * 0.2))) : 0;
			const stateW = wide ? 11 : 0;
			const ageW = wide ? 4 : 0;
			const fixed = 2 + 2 + 2 + idW + 2 + (nameW ? nameW + 2 : 0) + (stateW ? stateW + 2 : 0) + (ageW ? ageW + 2 : 0);
			const summaryW = Math.max(0, width - fixed);
			line =
				`${pointer}   ${s.fg(r.markerTone, r.marker)} ${id}  ` +
				(nameW ? `${padRight(r.name, nameW)}  ` : "") +
				(stateW ? `${s.fg(r.stateTone, padRight(r.state, stateW))}  ` : "") +
				s.fg(r.summaryTone, padRight(r.summary, summaryW)) +
				(ageW ? `  ${s.fg("dim", padLeft(r.age, ageW))}` : "");
		}
		line = fit(line, width);
		return selected ? this.theme.bg("selectedBg", padRight(line, width)) : line;
	}

	private renderDetail(width: number, height: number): string[] {
		const s = this.style;
		const sel = this.selectedRow();
		const out: string[] = [];
		if (!sel) return Array(height).fill("");
		const d = this.detail?.threadId === sel.threadId ? this.detail : undefined;
		const thread = d?.thread ?? this.actions.snapshot().threads?.find((t) => t.id === sel.threadId);
		if (!thread) {
			out.push(s.fg("dim", d?.error ? `could not read ${sel.threadId}: ${d.error}` : "loading…"));
			while (out.length < height) out.push("");
			return out;
		}
		const detail = buildThreadDetail(thread, d?.items, this.now());
		out.push(s.fg("muted", fit(detail.meta, width)));
		if (sel.kind === "captain" && sel.links) out.push(s.fg("accent", fit(sel.links, width)));
		if (detail.status) out.push(s.fg(detail.status.tone, fit(detail.status.text, width)));
		if (d?.error) out.push(s.fg("error", fit(`refresh failed: ${d.error}`, width)));
		const room = height - out.length;
		// Transcript tail: newest at the bottom, as many lines as fit.
		const body: string[] = [];
		if (detail.items.length > 0) {
			for (const item of detail.items) {
				body.push(s.fg(item.labelTone, item.label));
				for (const l of wrapTextWithAnsi(item.text.replace(/\s+$/, ""), Math.max(10, width - 2)).slice(0, 60)) {
					body.push(`  ${s.fg(item.tone, l)}`);
				}
			}
		} else if (detail.lastReply) {
			body.push(s.fg("success", "last reply"));
			for (const l of wrapTextWithAnsi(detail.lastReply, Math.max(10, width - 2))) body.push(`  ${l}`);
		} else {
			body.push(s.fg("dim", d ? "No transcript yet." : "loading…"));
		}
		const tail = body.slice(Math.max(0, body.length - room));
		out.push(...tail.map((l) => fit(l, width)));
		while (out.length < height) out.push("");
		return out.slice(0, height);
	}

	private renderFooter(width: number): string {
		const s = this.style;
		const mode = this.mode;
		if (mode.kind === "message" && this.input) {
			const target = mode.row.kind === "captain" ? mode.row.label : mode.row.threadId;
			const prompt = `${s.fg("accent", `message ${target}`)} ${s.fg("dim", "›")} `;
			const field = this.input.render(Math.max(10, width - visibleWidth(prompt)))[0] ?? "";
			return prompt + field;
		}
		if (mode.kind === "confirm") {
			const what =
				mode.action === "stop"
					? `Stop the current turn of ${mode.threadId}?`
					: `Archive ${mode.threadId}? (worktree kept)`;
			return `${s.fg("warning", what)} ${s.fg("dim", "y / n")}`;
		}
		if (this.flash) return s.fg(this.flash.tone, fit(this.flash.text, width));
		const keys: Array<[string, string]> = [
			["↑↓", "select"],
			["m", "message"],
			["s", "stop"],
			["a", "archive"],
			["t", "to thread"],
			["r", "refresh"],
			["esc", "close"],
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
