/**
 * The activity widget (below the digest widget, empty when nothing runs) and the `/activity`
 * overlay (every running thread with its newest steps; Enter shows one thread's steps in full).
 * Both read `ActivitySync`; elapsed times tick once a second while something runs, and the TUI
 * is asked to redraw only when a line actually changed.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import type { ThreadActivity } from "../../protocol/activity.ts";
import {
	activityLabel,
	activityRow,
	activityText,
	elapsed,
	formatActivityWidget,
	formatRows,
} from "./activity-model.ts";
import { fit, padRight, type Style, themeStyle, visibleWidth } from "./text.ts";

export interface ActivitySource {
	readonly threads: readonly ThreadActivity[];
	onChange(listener: (threads: readonly ThreadActivity[]) => void): () => void;
	get(threadId?: string): Promise<ThreadActivity[]>;
}

const TICK_MS = 1000;

export class ActivityWidget implements Component {
	private readonly tui: TUI;
	private readonly style: Style;
	private readonly source: ActivitySource;
	private readonly off: () => void;
	private timer: NodeJS.Timeout | undefined;
	private last: { width: number; key: string; lines: string[] } | undefined;

	constructor(tui: TUI, theme: Theme, source: ActivitySource) {
		this.tui = tui;
		this.style = themeStyle(theme);
		this.source = source;
		this.off = source.onChange(() => {
			this.last = undefined;
			this.updateTicker();
			this.tui.requestRender();
		});
		this.updateTicker();
	}

	private updateTicker(): void {
		const busy = this.source.threads.length > 0;
		if (busy && !this.timer) {
			this.timer = setInterval(() => {
				const width = this.last?.width;
				if (width === undefined) return;
				const before = this.last?.key;
				if (this.compute(width).key !== before) this.tui.requestRender();
			}, TICK_MS);
			this.timer.unref?.();
		} else if (!busy && this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	private compute(width: number): { width: number; key: string; lines: string[] } {
		let lines: string[];
		try {
			const inner = Math.max(1, width - 2);
			lines = formatActivityWidget(this.source.threads, inner, Date.now(), this.style).map((l) => ` ${l}`);
		} catch (error) {
			lines = [fit(` helm activity error: ${error instanceof Error ? error.message : String(error)}`, width)];
		}
		this.last = { width, key: lines.join("\n"), lines };
		return this.last;
	}

	render(width: number): string[] {
		return this.compute(width).lines;
	}

	invalidate(): void {
		this.last = undefined;
	}

	dispose(): void {
		this.off();
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}

/** `/activity` as an overlay. `done` closes it. */
export class ActivityView implements Component {
	private readonly tui: TUI;
	private readonly style: Style;
	private readonly keys: KeybindingsManager;
	private readonly source: ActivitySource;
	private readonly done: () => void;
	private readonly off: () => void;
	private selected = 0;
	/** The thread shown in full, and its steps (polled). */
	private detail: { threadId: string; activity?: ThreadActivity; error?: string } | undefined;
	private timer: NodeJS.Timeout | undefined;
	private closed = false;

	constructor(
		tui: TUI,
		theme: Theme,
		keys: KeybindingsManager,
		source: ActivitySource,
		done: () => void,
		threadId?: string,
	) {
		this.tui = tui;
		this.style = themeStyle(theme);
		this.keys = keys;
		this.source = source;
		this.done = done;
		this.off = source.onChange(() => this.tui.requestRender());
		if (threadId) this.open(threadId);
		// Elapsed times and the detail's steps.
		this.timer = setInterval(() => {
			if (this.detail) void this.load();
			this.tui.requestRender();
		}, TICK_MS * 1.5);
		this.timer.unref?.();
	}

	private open(threadId: string): void {
		this.detail = { threadId };
		void this.load();
	}

	private async load(): Promise<void> {
		const d = this.detail;
		if (!d || this.closed) return;
		try {
			const [activity] = await this.source.get(d.threadId);
			if (this.detail === d) d.activity = activity;
		} catch (error) {
			if (this.detail === d) d.error = error instanceof Error ? error.message : String(error);
		}
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		const threads = this.source.threads;
		if (this.keys.matches(data, "tui.select.cancel") || data === "q") {
			if (this.detail && threads.length > 0 && data !== "q") this.detail = undefined;
			else this.close();
		} else if (this.keys.matches(data, "tui.select.up") || data === "k") {
			this.selected = Math.max(0, this.selected - 1);
		} else if (this.keys.matches(data, "tui.select.down") || data === "j") {
			this.selected = Math.min(Math.max(0, threads.length - 1), this.selected + 1);
		} else if (this.keys.matches(data, "tui.select.confirm")) {
			const chosen = threads[this.selected];
			if (chosen && !this.detail) this.open(chosen.threadId);
		}
		this.tui.requestRender();
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.done();
	}

	render(width: number): string[] {
		try {
			return this.renderUnsafe(width);
		} catch (error) {
			return [fit(`/activity failed to render: ${error instanceof Error ? error.message : String(error)}`, width)];
		}
	}

	private renderUnsafe(width: number): string[] {
		const s = this.style;
		const w = Math.max(24, width);
		const inner = w - 4;
		const now = Date.now();
		const border = (t: string) => s.fg("muted", t);
		const row = (content = "") => `${border("│")} ${padRight(content, inner)} ${border("│")}`;
		const threads = this.source.threads;
		this.selected = Math.min(this.selected, Math.max(0, threads.length - 1));

		const body: string[] = [];
		let title: string;
		let keys: string;
		if (this.detail) {
			const a = this.detail.activity ?? threads.find((t) => t.threadId === this.detail?.threadId);
			title = a ? activityLabel(a) : this.detail.threadId;
			keys = threads.length > 0 ? "esc back · q close" : "esc close";
			if (this.detail.error && !a) body.push(s.fg("error", this.detail.error));
			else if (!a) body.push(s.fg("dim", "loading…"));
			else for (const line of activityText([a], now, true)) body.push(line);
		} else {
			title = `${threads.length} running`;
			keys = "↑↓ select · enter steps · esc close";
			if (threads.length === 0) body.push(s.fg("dim", "Nothing is running. Threads show up here while they work."));
			const rows = formatRows(
				threads.map((a) => activityRow(a, now)),
				inner - 2,
				s,
			);
			threads.forEach((a, i) => {
				const pointer = i === this.selected ? s.fg("accent", "›") : " ";
				body.push(`${pointer} ${rows[i] ?? ""}`);
				for (const step of [...a.recent].reverse().slice(0, 3)) {
					const took = step.durationMs === undefined ? "" : ` ${Math.max(1, Math.round(step.durationMs / 1000))}s`;
					const mark = step.error ? s.fg("warning", "✗") : s.fg("dim", "·");
					body.push(
						`      ${mark} ${s.fg("muted", step.text)}${s.fg("dim", `${took} · ${elapsed(step.at, now)} ago`)}`,
					);
				}
			});
		}

		const height = Math.max(8, Math.floor((this.tui.terminal?.rows ?? 30) * 0.8));
		const maxBody = height - 4;
		const shown = body.length > maxBody ? [...body.slice(0, maxBody - 1), s.fg("dim", "…")] : body;
		const head = ` ${s.bold(s.fg("accent", "Activity"))}  ${s.fg("muted", title)} `;
		const fill = Math.max(0, w - 3 - visibleWidth(head));
		const lines = [border("╭─") + fit(head, w - 4) + border(`${"─".repeat(fill)}╮`)];
		for (const l of shown) lines.push(row(l));
		lines.push(row(s.fg("dim", keys)));
		lines.push(border(`╰${"─".repeat(w - 2)}╯`));
		return lines.map((l) => fit(l, w));
	}

	invalidate(): void {}

	dispose(): void {
		this.closed = true;
		this.off();
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
