/**
 * The digest widget and the footer status as pure functions of a `UiSnapshot`.
 *
 * What earns a line, in order:
 *   1. the header: counts across captains, and whether the picture is live or stale;
 *   2. one line per captain with something that needs the user (its first needs-you item);
 *   3. captains whose own thread failed or was interrupted;
 *   4. captains with running threads (their headline);
 *   5. further needs-you items of captains already shown;
 *   6. idle captains, one line each, or folded into one line when space is short.
 * When not everything fits, the last line says what was left out and points to /helm.
 *
 * `buildWidgetModel` picks the rows; `formatWidget` lays them out for a width (narrow terminals
 * drop the counts column to a short form, then drop it, before cutting the text).
 */

import type { CaptainDigest, DigestItem } from "../../protocol/model.ts";
import { NEEDS_SHORTCUT } from "./needs-model.ts";
import { DEFAULT_WIDGET_LINES, type Totals, totals, type UiSnapshot } from "./state.ts";
import { ago, fit, oneLine, PLAIN, padLeft, padRight, plural, type Style, type Tone, visibleWidth } from "./text.ts";

export const MAX_WIDGET_LINES = 20;

export type RowKind = "needs" | "needs-more" | "trouble" | "running" | "idle" | "idle-group" | "overflow" | "hint";

export interface WidgetRow {
	kind: RowKind;
	captainId?: string;
	marker: string;
	markerTone: Tone;
	/** Captain name column ("" for continuation rows). */
	name: string;
	text: string;
	textTone: Tone;
	/** Right column, full and short forms ("" for none). */
	info: string;
	infoShort: string;
	infoTone: Tone;
	/** For `needs` rows: how many needs-you items the captain has. */
	items?: number;
}

export type HeaderState = "live" | "connecting" | "stale" | "offline" | "empty";

export interface WidgetHeader {
	state: HeaderState;
	totals: Totals;
	/** Segments after "helm", highest priority first; narrow widths drop from the end. */
	segments: Array<{ text: string; tone: Tone; bold?: boolean }>;
}

export interface WidgetModel {
	header: WidgetHeader;
	rows: WidgetRow[];
}

export interface WidgetOptions {
	nowMs: number;
	/** Total lines including the header. Default `snapshot.widgetLines`. */
	maxLines?: number;
}

/** Captain state for the marker: what matters most about it right now. */
export function captainStatus(c: CaptainDigest): "needs" | "trouble" | "running" | "idle" {
	if ((c.digest?.needsYou?.length ?? 0) > 0) return "needs";
	if (c.captainThreadState === "error" || c.captainThreadState === "interrupted") return "trouble";
	if (c.running > 0) return "running";
	return "idle";
}

/** A captain whose own thread waits for the network: paused, not failed. */
export const NETWORK_MARKER = { marker: "‖", tone: "muted" } as const;

export const STATUS_MARKER = {
	needs: { marker: "⚑", tone: "warning" },
	trouble: { marker: "✗", tone: "error" },
	running: { marker: "●", tone: "accent" },
	idle: { marker: "○", tone: "muted" },
} as const satisfies Record<string, { marker: string; tone: Tone }>;

function displayName(c: CaptainDigest): string {
	return oneLine(c.name) || c.captainId;
}

function countsInfo(c: CaptainDigest): { info: string; infoShort: string } {
	const full: string[] = [];
	const short: string[] = [];
	if (c.running > 0) {
		full.push(`${c.running} running`);
		short.push(`${c.running} run`);
	}
	if (c.needsInput > 0) {
		full.push(`${c.needsInput} waiting`);
		short.push(`${c.needsInput} wait`);
	}
	return { info: full.join(" · "), infoShort: short.join(" · ") };
}

function headline(c: CaptainDigest): { text: string; tone: Tone } {
	const h = oneLine(c.digest?.headline);
	return h ? { text: h, tone: "text" } : { text: "no headline yet", tone: "dim" };
}

/** A captain's needs-you items, the ones still waiting on the user first. */
function sortedNeeds(c: CaptainDigest): DigestItem[] {
	const items = c.digest.needsYou ?? [];
	return [...items.filter((i) => !i.answer), ...items.filter((i) => i.answer)];
}

/** Marker and tones of a needs-you item: ⚑ while it waits on the user, ✓ once answered. */
function itemLook(item: DigestItem | undefined): Pick<WidgetRow, "marker" | "markerTone" | "textTone"> {
	return item?.answer
		? { marker: "✓", markerTone: "success", textTone: "muted" }
		: { marker: "⚑", markerTone: "warning", textTone: "text" };
}

function needsRow(c: CaptainDigest): WidgetRow {
	const items = sortedNeeds(c);
	const counts = countsInfo(c);
	const more = items.length > 1 ? `+${items.length - 1} more` : "";
	const answered = items[0]?.answer ? "answered" : "";
	return {
		kind: "needs",
		captainId: c.captainId,
		...itemLook(items[0]),
		name: displayName(c),
		text: oneLine(items[0]?.text) || "needs you",
		info: [answered, more, counts.info].filter(Boolean).join(" · "),
		infoShort: [answered ? "ans." : "", more, counts.infoShort].filter(Boolean).join(" · "),
		infoTone: answered ? "success" : "muted",
		items: items.length,
	};
}

function needsMoreRows(c: CaptainDigest): WidgetRow[] {
	return sortedNeeds(c)
		.slice(1)
		.map((item) => ({
			kind: "needs-more" as const,
			captainId: c.captainId,
			...itemLook(item),
			name: "",
			text: oneLine(item.text) || "needs you",
			info: item.answer ? "answered" : "",
			infoShort: item.answer ? "ans." : "",
			infoTone: "success" as const,
		}));
}

function plainRow(c: CaptainDigest, kind: "trouble" | "running" | "idle"): WidgetRow {
	const h = headline(c);
	const counts = countsInfo(c);
	let info = counts.info;
	let infoShort = counts.infoShort;
	let infoTone: Tone = "muted";
	if (kind === "trouble" && c.captainWaitingForNetwork) {
		// Not a failure: helmd resumes the captain once the network is back.
		info = ["waiting for network", counts.info].filter(Boolean).join(" · ");
		infoShort = ["no network", counts.infoShort].filter(Boolean).join(" · ");
		infoTone = "muted";
	} else if (kind === "trouble") {
		const what = c.captainThreadState === "error" ? "captain error" : "captain interrupted";
		info = [what, counts.info].filter(Boolean).join(" · ");
		infoShort = [c.captainThreadState === "error" ? "error" : "interrupted", counts.infoShort]
			.filter(Boolean)
			.join(" · ");
		infoTone = "error";
	} else if (kind === "idle" && !info) {
		info = "idle";
		infoShort = "idle";
		infoTone = "dim";
	}
	const look = kind === "trouble" && c.captainWaitingForNetwork ? NETWORK_MARKER : STATUS_MARKER[kind];
	return {
		kind,
		captainId: c.captainId,
		marker: look.marker,
		markerTone: look.tone,
		name: displayName(c),
		text: h.text,
		textTone: kind === "idle" && h.tone === "text" ? "muted" : h.tone,
		info,
		infoShort,
		infoTone,
	};
}

function header(snap: UiSnapshot, t: Totals, nowMs: number): WidgetHeader {
	const segments: WidgetHeader["segments"] = [];
	let state: HeaderState = "live";
	const hasPicture = snap.syncedAt !== undefined;
	if (!hasPicture) {
		if (snap.connection === "offline" || snap.connection === "reconnecting") {
			state = "offline";
			if (snap.stoppedOnPurpose) {
				segments.push({ text: "helmd stopped", tone: "warning", bold: true });
				segments.push({ text: "helm daemon start resumes", tone: "muted" });
			} else {
				segments.push({ text: "offline", tone: "error", bold: true });
				segments.push({ text: "helmd not reachable, retrying", tone: "muted" });
			}
		} else {
			state = "connecting";
			segments.push({ text: "connecting…", tone: "muted" });
		}
		return { state, totals: t, segments };
	}
	if (t.captains === 0) {
		state = "empty";
		segments.push({ text: "no captains yet", tone: "muted" });
	} else {
		if (t.needsYou > 0)
			segments.push({ text: `${t.needsYou} need${t.needsYou === 1 ? "s" : ""} you`, tone: "warning", bold: true });
		segments.push({ text: `${t.running} running`, tone: t.running > 0 ? "accent" : "muted" });
		if (t.answered > 0) segments.push({ text: `${t.answered} answered`, tone: "success" });
		if (t.waiting > 0) segments.push({ text: `${t.waiting} waiting`, tone: "muted" });
		if (t.queued > 0) segments.push({ text: `${t.queued} queued`, tone: "muted" });
		segments.push({ text: plural(t.captains, "captain"), tone: "muted" });
		// The way to answer, last: narrow widths drop it first.
		if (t.needsYou > 0) segments.push({ text: `/needs or ${NEEDS_SHORTCUT} to answer`, tone: "dim" });
	}
	if (snap.connection !== "live") {
		state = "stale";
		const age = snap.syncedAt === undefined ? "" : ago(snap.syncedAt, nowMs);
		const since = !age ? "" : age === "now" ? " · as of just now" : ` · as of ${age} ago`;
		const label = snap.connection === "offline" ? "offline" : "reconnecting";
		// Staleness outranks every count: put it first so narrow widths keep it.
		if (snap.stoppedOnPurpose)
			segments.unshift({ text: `helmd stopped${since} · helm daemon start`, tone: "warning", bold: true });
		else segments.unshift({ text: `${label}${since}`, tone: "warning", bold: true });
	}
	return { state, totals: t, segments };
}

/** Pick and order the widget rows for the line budget. */
export function buildWidgetModel(snap: UiSnapshot, options: WidgetOptions): WidgetModel {
	const t = totals(snap);
	const h = header(snap, t, options.nowMs);
	const maxLines = Math.min(
		MAX_WIDGET_LINES,
		Math.max(1, Math.floor(options.maxLines ?? snap.widgetLines ?? DEFAULT_WIDGET_LINES)),
	);
	const budget = maxLines - 1;
	if (h.state === "connecting" || h.state === "offline" || budget <= 0) return { header: h, rows: [] };
	if (h.state === "empty" || (h.state === "stale" && t.captains === 0)) {
		const hint: WidgetRow = {
			kind: "hint",
			marker: " ",
			markerTone: "dim",
			name: "",
			text: "Say what you are working on, or /captain new",
			textTone: "dim",
			info: "",
			infoShort: "",
			infoTone: "dim",
		};
		return { header: h, rows: t.captains === 0 ? [hint] : [] };
	}

	const ranked = rankRows(snap.captains);
	const picked = pickRows(ranked, budget);

	// Display order: each needs captain followed by its extra items, then trouble, running, idle.
	const rows: WidgetRow[] = [];
	for (const row of ranked.candidates) {
		if (!picked.has(row) || row.kind === "needs-more") continue;
		rows.push(row);
		if (row.kind === "needs" && row.captainId) {
			for (const extra of ranked.extras.get(row.captainId) ?? []) if (picked.has(extra)) rows.push(extra);
		}
	}
	rows.push(...ranked.idle.filter((r) => picked.has(r)));

	const leftOut = [...ranked.candidates, ...ranked.idle].filter((r) => !picked.has(r));
	if (leftOut.length > 0) rows.push(leftOverRow(leftOut));
	return { header: h, rows };
}

interface RankedRows {
	/** Busy rows in priority order: needs, trouble, running, extra needs items. */
	candidates: WidgetRow[];
	idle: WidgetRow[];
	extras: Map<string, WidgetRow[]>;
}

function rankRows(captains: CaptainDigest[]): RankedRows {
	const groups = {
		needs: [] as CaptainDigest[],
		trouble: [] as CaptainDigest[],
		running: [] as CaptainDigest[],
		idle: [] as CaptainDigest[],
	};
	for (const c of captains) groups[captainStatus(c)].push(c);
	const byName = (a: CaptainDigest, b: CaptainDigest) => displayName(a).localeCompare(displayName(b));
	groups.needs.sort((a, b) => b.digest.needsYou.length - a.digest.needsYou.length || byName(a, b));
	groups.trouble.sort(byName);
	groups.running.sort((a, b) => b.running - a.running || byName(a, b));
	groups.idle.sort(byName);

	const extras = new Map<string, WidgetRow[]>();
	const candidates: WidgetRow[] = [
		...groups.needs.map(needsRow),
		...groups.trouble.map((c) => plainRow(c, "trouble")),
		...groups.running.map((c) => plainRow(c, "running")),
	];
	for (const c of groups.needs) {
		const more = needsMoreRows(c);
		extras.set(c.captainId, more);
		candidates.push(...more);
	}
	return { candidates, idle: groups.idle.map((c) => plainRow(c, "idle")), extras };
}

/** Which rows get a line. Leaves one line for the left-over summary when not everything fits. */
function pickRows(ranked: RankedRows, budget: number): Set<WidgetRow> {
	const { candidates, idle } = ranked;
	if (candidates.length + idle.length <= budget) return new Set([...candidates, ...idle]);
	// The busy rows fit if the idle captains fold into one line.
	if (candidates.length + 1 <= budget) return new Set(candidates);
	return new Set(candidates.slice(0, Math.max(0, budget - 1)));
}

/** One line for what did not fit: the idle captains by name, or counts and a pointer to /helm. */
function leftOverRow(leftOut: WidgetRow[]): WidgetRow {
	const idleLeft = leftOut.filter((r) => r.kind === "idle");
	if (idleLeft.length === leftOut.length) {
		return {
			kind: "idle-group",
			marker: "○",
			markerTone: "muted",
			name: `${idleLeft.length} idle`,
			text: idleLeft.map((r) => r.name).join(", "),
			textTone: "muted",
			info: "",
			infoShort: "",
			infoTone: "dim",
		};
	}
	// Items of a left-out captain count once each; extra items of a shown captain are already in its "+N more".
	const needsLeft = leftOut.reduce((n, r) => n + (r.kind === "needs" ? (r.items ?? 1) : 0), 0);
	const troubleLeft = leftOut.filter((r) => r.kind === "trouble").length;
	const runningLeft = leftOut.filter((r) => r.kind === "running").length;
	const parts: string[] = [];
	if (needsLeft > 0) parts.push(`+${needsLeft} need${needsLeft === 1 ? "s" : ""} you`);
	if (troubleLeft > 0) parts.push(`+${troubleLeft} failing`);
	if (runningLeft > 0) parts.push(`+${runningLeft} busy`);
	if (idleLeft.length > 0) parts.push(`+${idleLeft.length} idle`);
	return {
		kind: "overflow",
		marker: "…",
		markerTone: "dim",
		name: "",
		text: parts.join(" · "),
		textTone: needsLeft > 0 ? "warning" : "muted",
		info: "/helm for all",
		infoShort: "/helm",
		infoTone: "dim",
	};
}

// ------------------------------------------------------------------ layout

/** Lay out a model for `width` columns. Lines never exceed `width`. */
export function formatWidget(model: WidgetModel, width: number, style: Style = PLAIN): string[] {
	const w = Math.max(1, Math.floor(width));
	const lines = [formatHeader(model.header, w, style)];
	if (model.rows.length === 0) return lines;

	const named = model.rows.filter((r) => r.name && r.kind !== "overflow" && r.kind !== "hint");
	const longestName = named.reduce((n, r) => Math.max(n, visibleWidth(r.name)), 0);
	const nameW = Math.min(longestName, Math.max(6, Math.floor(w * 0.22)), 18);
	const prefixW = 2 + (nameW > 0 ? nameW + 2 : 0); // marker + space + name + gap

	// Choose the widest info form that leaves the text a useful width.
	const widest = (form: "info" | "infoShort") => model.rows.reduce((n, r) => Math.max(n, visibleWidth(r[form])), 0);
	let form: "info" | "infoShort" | "none" = "info";
	const textWidth = (f: typeof form) => w - prefixW - (f === "none" ? 0 : widest(f) + 2);
	if (textWidth("info") < 24) form = "infoShort";
	if (form === "infoShort" && textWidth("infoShort") < 14) form = "none";
	const infoW = form === "none" ? 0 : widest(form);

	for (const row of model.rows) lines.push(formatRow(row, w, nameW, infoW, form, style));
	return lines;
}

function formatHeader(h: WidgetHeader, w: number, style: Style): string {
	const title = "helm";
	const sep = " · ";
	const segs = h.segments.slice();
	const widthOf = (list: typeof segs) =>
		visibleWidth(title) +
		(list.length ? 2 : 0) +
		list.reduce((n, s, i) => n + visibleWidth(s.text) + (i ? sep.length : 0), 0);
	// Drop low-priority segments (from the end) until the line fits, keeping at least one.
	while (segs.length > 1 && widthOf(segs) > w) segs.pop();
	const body = segs
		.map((s) => {
			const text = style.fg(s.tone, s.text);
			return s.bold ? style.bold(text) : text;
		})
		.join(style.fg("dim", sep));
	const plainWidth = widthOf(segs);
	const line = style.bold(style.fg("accent", title)) + (segs.length ? `  ${body}` : "");
	return plainWidth > w ? fit(line, w) : line;
}

function formatRow(
	row: WidgetRow,
	w: number,
	nameW: number,
	infoW: number,
	form: "info" | "infoShort" | "none",
	style: Style,
): string {
	if (row.kind === "overflow" || row.kind === "hint") {
		const info = form === "none" ? "" : row[form === "info" ? "info" : "infoShort"];
		const infoPart = info ? `  ${info}` : "";
		const textW = Math.max(0, w - 2 - visibleWidth(infoPart));
		const text = fit(row.text, textW);
		return fit(
			style.fg(row.markerTone, row.marker) +
				" " +
				style.fg(row.textTone, text) +
				(infoPart ? style.fg(row.infoTone, infoPart) : ""),
			w,
		);
	}
	const marker = style.fg(row.markerTone, row.marker);
	if (w < 2 + 4) return fit(row.marker + " " + row.name, w);
	const name = nameW > 0 ? style.bold(padRight(row.name, nameW)) + "  " : "";
	const used = 2 + (nameW > 0 ? nameW + 2 : 0);
	const info = form === "none" ? "" : row[form];
	const infoBlock = infoW > 0 ? 2 + infoW : 0;
	const textW = Math.max(0, w - used - infoBlock);
	const text = style.fg(row.textTone, padRight(row.text, textW));
	const right = infoW > 0 ? "  " + style.fg(row.infoTone, padLeft(info, infoW)) : "";
	return trimRight(`${marker} ${name}${text}${right}`, style);
}

/** Drop trailing padding so plain output has no trailing spaces (styled output keeps codes intact). */
function trimRight(line: string, style: Style): string {
	return style === PLAIN ? line.replace(/\s+$/, "") : line;
}

// ------------------------------------------------------------------ footer

/** Footer status text (`UI_KEYS.digestStatus`). Short: it shares the line with other extensions. */
export function footerStatus(snap: UiSnapshot, style: Style = PLAIN): string {
	const label = style.fg("dim", "helm");
	if (snap.syncedAt === undefined) {
		return snap.connection === "connecting"
			? `${label} ${style.fg("muted", "connecting…")}`
			: `${label} ${style.fg("error", "offline")}`;
	}
	const t = totals(snap);
	const parts: string[] = [];
	if (snap.connection !== "live") {
		const label = snap.stoppedOnPurpose ? "stopped" : snap.connection === "offline" ? "offline" : "reconnecting";
		parts.push(style.fg("warning", label));
	}
	if (t.captains === 0) parts.push(style.fg("muted", "no captains"));
	else {
		if (t.needsYou > 0) parts.push(style.fg("warning", `⚑ ${t.needsYou} need${t.needsYou === 1 ? "s" : ""} you`));
		if (t.running > 0) parts.push(style.fg("accent", `● ${t.running} running`));
		if (t.needsYou === 0 && t.running === 0) parts.push(style.fg("muted", "all idle"));
	}
	return `${label} ${parts.join(style.fg("dim", " · "))}`;
}
