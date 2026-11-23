/**
 * Small text helpers shared by the ui view models and components: terminal-width aware
 * truncation and padding (via pi-tui, which measures ANSI and wide characters), single-line
 * sanitizing of text that comes from models, short relative times, and a style interface so
 * the same formatter produces themed lines in the TUI and plain lines elsewhere.
 */

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

/** Semantic tones; the TUI maps them to theme colors, plain output ignores them. */
export type Tone = "accent" | "warning" | "error" | "success" | "muted" | "dim" | "text";

export interface Style {
	fg(tone: Tone, text: string): string;
	bold(text: string): string;
}

/** No styling: for RPC hosts, text fallbacks, and tests. */
export const PLAIN: Style = {
	fg: (_tone, text) => text,
	bold: (text) => text,
};

/** The part of Pi's Theme we use (keeps view code testable without a Theme instance). */
export type ThemeLike = Pick<Theme, "fg" | "bold">;

const TONE_COLORS: Record<Tone, ThemeColor> = {
	accent: "accent",
	warning: "warning",
	error: "error",
	success: "success",
	muted: "muted",
	dim: "dim",
	text: "text",
};

/** Adapt Pi's theme to `Style`. */
export function themeStyle(theme: ThemeLike): Style {
	return {
		fg: (tone, text) => (text ? theme.fg(TONE_COLORS[tone], text) : text),
		bold: (text) => (text ? theme.bold(text) : text),
	};
}

export { visibleWidth };

/** One line: control characters and runs of whitespace become single spaces. */
export function oneLine(text: string | undefined): string {
	if (!text) return "";
	return replaceControlCharacters(text).replace(/\s+/g, " ").trim();
}

/** First non-empty line of a multi-line text, sanitized. */
export function firstLine(text: string | undefined): string {
	if (!text) return "";
	for (const line of text.split(/\r?\n/)) {
		const clean = oneLine(line);
		if (clean) return clean;
	}
	return "";
}

/** Truncate to `width` columns with an ellipsis. Width 0 gives "". */
export function fit(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const cut = truncateToWidth(text, width, "…");
	// pi-tui closes styles with resets; plain text should stay plain.
	return text.includes("\x1b") ? cut : stripTerminalSequences(cut);
}

/** Truncate and pad on the right to exactly `width` columns. */
export function padRight(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = fit(text, width);
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Pad on the left to `width` columns (truncating when longer). */
export function padLeft(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = fit(text, width);
	return " ".repeat(Math.max(0, width - visibleWidth(cut))) + cut;
}

/** "now", "45s", "12m", "3h", "2d". */
export function ago(fromMs: number, nowMs: number): string {
	const s = Math.max(0, Math.round((nowMs - fromMs) / 1000));
	if (s < 10) return "now";
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.floor(h / 24)}d`;
}

/** `ago()` for an ISO timestamp; "" when missing or unparsable. */
export function agoIso(iso: string | undefined, nowMs: number): string {
	if (!iso) return "";
	const t = Date.parse(iso);
	return Number.isFinite(t) ? ago(t, nowMs) : "";
}

export function plural(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}
