/**
 * The digest widget above the editor and the footer status, driven by `UiSync`.
 *
 * In the TUI the widget is a component (it gets the real width, so columns line up and narrow
 * terminals degrade cleanly). Under an RPC host component factories are ignored, so the widget
 * is sent as plain string lines formatted for `RPC_WIDTH` columns.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { UiSnapshot } from "./state.ts";
import { fit, PLAIN, themeStyle } from "./text.ts";
import { buildWidgetModel, formatWidget } from "./widget-model.ts";

/** Width the plain widget is laid out for when the host does not tell us (RPC). */
export const RPC_WIDTH = 100;

export interface SnapshotSource {
	readonly snapshot: UiSnapshot;
	onChange(listener: (snapshot: UiSnapshot) => void): () => void;
}

/** Widget lines for a width; never throws. */
export function widgetLines(snap: UiSnapshot, width: number, theme?: Theme, nowMs = Date.now()): string[] {
	try {
		return formatWidget(buildWidgetModel(snap, { nowMs }), width, theme ? themeStyle(theme) : PLAIN);
	} catch (error) {
		return [fit(`helm  widget error: ${error instanceof Error ? error.message : String(error)}`, width)];
	}
}

export class DigestWidget implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly source: SnapshotSource;
	private readonly off: () => void;
	private cache: { snap: UiSnapshot; width: number; minute: number; lines: string[] } | undefined;

	constructor(tui: TUI, theme: Theme, source: SnapshotSource) {
		this.tui = tui;
		this.theme = theme;
		this.source = source;
		this.off = source.onChange(() => {
			this.cache = undefined;
			this.tui.requestRender();
		});
	}

	render(width: number): string[] {
		const snap = this.source.snapshot;
		const now = Date.now();
		const minute = Math.floor(now / 60_000);
		if (this.cache && this.cache.snap === snap && this.cache.width === width && this.cache.minute === minute) {
			return this.cache.lines;
		}
		// One column of padding on each side, like Pi's own string widgets.
		const inner = Math.max(1, width - 2);
		const lines = widgetLines(snap, inner, this.theme, now).map((l) => ` ${l}`);
		this.cache = { snap, width, minute, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}

	dispose(): void {
		this.off();
	}
}
