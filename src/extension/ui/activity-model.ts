/**
 * The activity widget and the `/activity` view as pure functions of helmd's activity picture
 * (`ThreadActivity[]`, see `src/protocol/activity.ts`).
 *
 * The widget shows one line per running thread, agents first:
 *
 *     ● Board            checking on board-3                       2m · $0.42
 *     ● board-3 Fix log… running mise run check                   12m · $1.84
 *     ◌ docs-2 Changelog waiting for a free slot                  queued 1m
 *     … 2 more running · /activity
 *
 * and nothing at all when nothing runs, so it takes no space when Helm is quiet.
 */

import type { ActivityStep, ThreadActivity } from "../../protocol/activity.ts";
import { fit, oneLine, PLAIN, padLeft, padRight, type Style, type Tone, visibleWidth } from "./text.ts";

/** Lines the widget uses at most (the last one says what did not fit). */
export const ACTIVITY_WIDGET_LINES = 4;

/** "now", "42s", "4m", "1h 05m": how long something has been going. */
export function elapsed(fromIso: string | undefined, nowMs: number): string {
	if (!fromIso) return "";
	const from = Date.parse(fromIso);
	if (!Number.isFinite(from)) return "";
	const s = Math.max(0, Math.floor((nowMs - from) / 1000));
	if (s < 5) return "now";
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** "$0.42", "$12"; "" for nothing spent yet. */
export function cost(usd: number): string {
	if (!Number.isFinite(usd) || usd <= 0) return "";
	if (usd < 0.01) return "<$0.01";
	return usd >= 10 ? `$${usd.toFixed(0)}` : `$${usd.toFixed(2)}`;
}

/** The label of a thread: the agent's name, or the thread's id and name. */
export function activityLabel(a: ThreadActivity): string {
	if (a.role === "agent") return oneLine(a.name) || a.agentId;
	const name = oneLine(a.name);
	return name && name !== a.threadId ? `${a.threadId} ${name}` : a.threadId;
}

/** Phases that are the model working rather than a tool: drawn quieter. */
const QUIET_DOING = new Set(["thinking", "writing", "starting"]);

export interface ActivityRow {
	threadId: string;
	queued: boolean;
	marker: string;
	markerTone: Tone;
	label: string;
	doing: string;
	doingTone: Tone;
	/** Right column: elapsed and cost. */
	info: string;
}

export function activityRow(a: ThreadActivity, nowMs: number): ActivityRow {
	const queued = !a.runStartedAt && a.doing === "waiting for a free slot";
	const paused = a.state === "paused";
	const info = queued
		? `queued ${elapsed(a.doingSince, nowMs)}`
		: paused
			? `paused ${elapsed(a.doingSince, nowMs)}`
			: [elapsed(a.runStartedAt ?? a.doingSince, nowMs), cost(a.costUsd)].filter(Boolean).join(" · ");
	const doing = oneLine(a.doing) || a.state;
	return {
		threadId: a.threadId,
		queued,
		marker: queued ? "◌" : paused ? "‖" : "●",
		markerTone: queued || paused ? "dim" : "accent",
		label: activityLabel(a),
		doing,
		doingTone: queued || paused || QUIET_DOING.has(doing) ? "muted" : "text",
		info,
	};
}

/** Widget lines for a width: empty when nothing runs. */
export function formatActivityWidget(
	threads: readonly ThreadActivity[],
	width: number,
	nowMs: number,
	style: Style = PLAIN,
	maxLines = ACTIVITY_WIDGET_LINES,
): string[] {
	if (threads.length === 0 || width <= 0) return [];
	const budget = Math.max(1, maxLines);
	const shown = threads.length <= budget ? threads : threads.slice(0, budget - 1);
	const rows = shown.map((a) => activityRow(a, nowMs));
	const lines = formatRows(rows, width, style);
	const left = threads.length - shown.length;
	if (left > 0) {
		const text = `… ${left} more running · /activity`;
		lines.push(style.fg("dim", fit(text, width)));
	}
	return lines;
}

/** Rows laid out in columns: marker, label, doing, info. Lines never exceed `width`. */
export function formatRows(rows: readonly ActivityRow[], width: number, style: Style = PLAIN): string[] {
	const w = Math.max(1, Math.floor(width));
	const longest = rows.reduce((n, r) => Math.max(n, visibleWidth(r.label)), 0);
	const labelW = Math.min(longest, Math.max(8, Math.floor(w * 0.28)), 28);
	const infoW = rows.reduce((n, r) => Math.max(n, visibleWidth(r.info)), 0);
	// Narrow: drop the info column before squeezing what it is doing.
	const withInfo = w - 2 - labelW - 2 - infoW - 2 >= 16;
	return rows.map((r) => {
		const marker = style.fg(r.markerTone, r.marker);
		const label = style.bold(padRight(r.label, labelW));
		const doingW = Math.max(0, w - 2 - labelW - 2 - (withInfo ? infoW + 2 : 0));
		const doing = style.fg(r.doingTone, padRight(r.doing, doingW));
		const info = withInfo && infoW > 0 ? `  ${style.fg("dim", padLeft(r.info, infoW))}` : "";
		const line = `${marker} ${label}  ${doing}${info}`;
		return style === PLAIN ? fit(line, w).replace(/\s+$/u, "") : fit(line, w);
	});
}

// ------------------------------------------------------------------ /activity

function stepLine(step: ActivityStep, nowMs: number): string {
	const when = elapsed(step.at, nowMs);
	const took =
		step.durationMs === undefined
			? "…"
			: step.durationMs < 1000
				? `${step.durationMs}ms`
				: `${Math.round(step.durationMs / 1000)}s`;
	return `${step.error ? "✗" : step.durationMs === undefined ? "▸" : "·"} ${oneLine(step.text)}  (${took}${when && when !== "now" ? `, ${when} ago` : ""})`;
}

/** The `/activity` text: every running thread with its newest steps, or one thread in full. */
export function activityText(threads: readonly ThreadActivity[], nowMs: number, one = false): string[] {
	if (threads.length === 0) return ["Nothing is running."];
	const lines: string[] = [];
	for (const a of threads) {
		const row = activityRow(a, nowMs);
		const head = [row.label, a.role === "agent" ? "agent" : "", row.info].filter(Boolean).join(" · ");
		const status = a.runEndedAt ? `${row.doing} ${elapsed(a.runEndedAt, nowMs)} ago` : row.doing;
		lines.push(`${row.marker} ${head}`);
		lines.push(`  now: ${status}${a.toolCalls ? ` · ${a.toolCalls} tool call${a.toolCalls === 1 ? "" : "s"}` : ""}`);
		const steps = one ? a.recent : a.recent.slice(-3);
		for (const step of [...steps].reverse()) lines.push(`    ${stepLine(step, nowMs)}`);
		if (!one) lines.push("");
	}
	while (lines.at(-1) === "") lines.pop();
	return lines;
}
