/**
 * The /helm dashboard and the /thread view as pure functions: rows for captains and their crew,
 * the detail of one thread (state, last reply, transcript tail), and plain-text versions for
 * RPC hosts and for message `content`.
 */

import type { CaptainDigest, Deployment, Thread, ThreadState, TranscriptItem } from "../../protocol/model.ts";
import { formatCostSplit } from "../../protocol/usage.ts";
import { captainThreadId } from "../../store/store.ts";
import { agoIso, firstLine, oneLine, type Tone } from "./text.ts";
import { captainStatus, NETWORK_MARKER, STATUS_MARKER } from "./widget-model.ts";

export interface StateLook {
	marker: string;
	tone: Tone;
	/** Short label: "running", "needs input", "queued", … */
	label: string;
}

const STATE_LOOK: Record<ThreadState, StateLook> = {
	running: { marker: "●", tone: "accent", label: "running" },
	needs_input: { marker: "?", tone: "warning", label: "needs input" },
	error: { marker: "✗", tone: "error", label: "error" },
	interrupted: { marker: "↯", tone: "warning", label: "interrupted" },
	idle: { marker: "○", tone: "muted", label: "idle" },
	stopped: { marker: "■", tone: "muted", label: "stopped" },
	archived: { marker: "·", tone: "dim", label: "archived" },
};

/** How a thread's state reads, including the queued and held sub-states. */
export function threadLook(
	thread: Pick<Thread, "state" | "queuedSince" | "heldBy"> &
		Partial<Pick<Thread, "pausedForRestart" | "waitingForNetwork">>,
): StateLook {
	const base = STATE_LOOK[thread.state] ?? { marker: "?", tone: "muted", label: String(thread.state) };
	if (thread.heldBy) return { marker: "⇄", tone: "warning", label: "held" };
	if (thread.state === "interrupted" && thread.pausedForRestart)
		return { marker: "‖", tone: "muted", label: "paused for restart" };
	if (thread.state === "interrupted" && thread.waitingForNetwork)
		return { marker: "‖", tone: "muted", label: "waiting for network" };
	if (thread.queuedSince && thread.state !== "running") return { marker: "◌", tone: "muted", label: "queued" };
	return base;
}

/** The one line that says the most about a thread right now. */
export function threadSummary(thread: Thread): { text: string; tone: Tone } {
	if (thread.heldBy) return { text: `held by ${oneLine(thread.heldBy)}`, tone: "warning" };
	if (thread.state === "needs_input" && thread.needs) return { text: oneLine(thread.needs), tone: "warning" };
	if (thread.state === "error" && thread.error) return { text: oneLine(thread.error), tone: "error" };
	const reply = firstLine(thread.lastReply);
	if (reply) return { text: reply, tone: "text" };
	const task = firstLine(thread.task);
	if (task) return { text: task, tone: "muted" };
	return { text: "", tone: "dim" };
}

export interface DashboardRow {
	kind: "captain" | "crew";
	captainId: string;
	/** For a captain row: the captain's own thread. */
	threadId: string;
	marker: string;
	markerTone: Tone;
	/** Captain name (and alias) or the crew thread id. */
	label: string;
	/** Crew thread name. */
	name: string;
	state: string;
	stateTone: Tone;
	summary: string;
	summaryTone: Tone;
	/** Time since the thread last changed ("" when unknown). */
	age: string;
	/** Crew counts for captain rows, e.g. "3 crew · 2 running". */
	counts: string;
	/** Captain rows: where the project is live, "live: prod https://… · docs https://…" ("" when nowhere). */
	links?: string;
}

const STATUS_ORDER = { needs: 0, trouble: 1, running: 2, idle: 3 } as const;
const CREW_ORDER: Record<ThreadState, number> = {
	needs_input: 0,
	error: 1,
	interrupted: 2,
	running: 3,
	idle: 4,
	stopped: 5,
	archived: 6,
};

function captainThreadOf(c: CaptainDigest, threads: Thread[]): Thread | undefined {
	return threads.find((t) => t.captainId === c.captainId && t.role === "captain");
}

/** Captains in the order the widget uses (needs you, failing, running, idle), each followed by its crew. */
export function buildDashboardRows(captains: CaptainDigest[], threads: Thread[], nowMs: number): DashboardRow[] {
	const live = threads.filter((t) => t.state !== "archived");
	const sorted = [...captains].sort(
		(a, b) =>
			STATUS_ORDER[captainStatus(a)] - STATUS_ORDER[captainStatus(b)] ||
			(oneLine(a.name) || a.captainId).localeCompare(oneLine(b.name) || b.captainId),
	);
	const rows: DashboardRow[] = [];
	const seen = new Set<string>();
	for (const c of sorted) {
		seen.add(c.captainId);
		const own = captainThreadOf(c, live);
		const status = captainStatus(c);
		const crew = live.filter((t) => t.captainId === c.captainId && t.role === "crew").sort(crewOrder);
		const look = own
			? threadLook(own)
			: threadLook({
					state: c.captainThreadState,
					...(c.captainWaitingForNetwork ? { waitingForNetwork: "yes" } : {}),
				});
		const marker =
			status === "trouble" && (c.captainWaitingForNetwork || own?.waitingForNetwork)
				? NETWORK_MARKER
				: STATUS_MARKER[status];
		const needs = c.digest?.needsYou ?? [];
		const headline = oneLine(c.digest?.headline);
		const counts = [
			crew.length ? `${crew.length} crew` : "",
			c.running ? `${c.running} running` : "",
			c.needsInput ? `${c.needsInput} waiting` : "",
		].filter(Boolean);
		rows.push({
			kind: "captain",
			captainId: c.captainId,
			threadId: own?.id ?? captainThreadId(c.captainId),
			marker: marker.marker,
			markerTone: marker.tone,
			label: `${oneLine(c.name) || c.captainId}${c.alias ? ` @${c.alias}` : ""}`,
			name: "captain",
			state: look.label,
			stateTone: look.tone,
			summary:
				needs.length > 0
					? `needs you: ${oneLine(needs[0]?.text)}${needs.length > 1 ? ` (+${needs.length - 1})` : ""}`
					: headline || "no headline yet",
			summaryTone: needs.length > 0 ? "warning" : headline ? "text" : "dim",
			age: agoIso(own?.updatedAt ?? c.digest?.updatedAt, nowMs),
			counts: counts.join(" · "),
			links: liveLine(c.digest?.deployments),
		});
		for (const t of crew) rows.push(crewRow(t, nowMs));
	}
	// Threads of a captain we have no digest for (just created, or the picture is stale).
	const orphans = live.filter((t) => !seen.has(t.captainId) && t.role === "crew").sort(crewOrder);
	for (const t of orphans) rows.push(crewRow(t, nowMs));
	return rows;
}

/** "live: prod https://… · https://…", or "" without deployments. */
export function liveLine(deployments: readonly Deployment[] | undefined): string {
	if (!deployments?.length) return "";
	return `live: ${deployments.map((d) => (d.label ? `${oneLine(d.label)} ${d.url}` : d.url)).join(" · ")}`;
}

function crewOrder(a: Thread, b: Thread): number {
	return (
		(CREW_ORDER[a.state] ?? 9) - (CREW_ORDER[b.state] ?? 9) ||
		(Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
		a.id.localeCompare(b.id)
	);
}

function crewRow(t: Thread, nowMs: number): DashboardRow {
	const look = threadLook(t);
	const summary = threadSummary(t);
	return {
		kind: "crew",
		captainId: t.captainId,
		threadId: t.id,
		marker: look.marker,
		markerTone: look.tone,
		label: t.id,
		name: oneLine(t.name),
		state: look.label,
		stateTone: look.tone,
		summary: summary.text,
		summaryTone: summary.tone,
		age: agoIso(t.updatedAt, nowMs),
		counts: "",
	};
}

// ------------------------------------------------------------------ thread detail

export interface TranscriptLine {
	label: string;
	labelTone: Tone;
	text: string;
	tone: Tone;
}

export interface ThreadDetail {
	title: string;
	meta: string;
	status?: { text: string; tone: Tone };
	lastReply?: string;
	items: TranscriptLine[];
}

function formatModel(thread: Thread): string {
	return thread.model ? thread.model.id : "";
}

export function transcriptLine(item: TranscriptItem): TranscriptLine {
	switch (item.role) {
		case "user":
			return { label: "user", labelTone: "accent", text: item.text, tone: "text" };
		case "assistant":
			return { label: "assistant", labelTone: "success", text: item.text, tone: "text" };
		case "tool":
			return {
				label: item.toolName ? `tool ${item.toolName}` : "tool",
				labelTone: item.isError ? "error" : "muted",
				text: item.text,
				tone: item.isError ? "error" : "muted",
			};
		case "summary":
			return { label: "summary", labelTone: "muted", text: item.text, tone: "muted" };
		default:
			return { label: "note", labelTone: "muted", text: item.text, tone: "muted" };
	}
}

export function buildThreadDetail(thread: Thread, items: TranscriptItem[] | undefined, nowMs: number): ThreadDetail {
	const look = threadLook(thread);
	const usage = thread.usage;
	const meta = [
		thread.role === "captain" ? "captain" : `crew of ${thread.captainId}`,
		look.label,
		formatModel(thread),
		usage?.turns ? `${usage.turns} turn${usage.turns === 1 ? "" : "s"}` : "",
		usage?.costUsd ? formatCostSplit(usage.costUsd, usage.subscriptionUsd) : "",
		thread.worktree?.branch ?? "",
		thread.updatedAt ? `updated ${agoIso(thread.updatedAt, nowMs)} ago`.replace("updated now ago", "updated now") : "",
	].filter(Boolean);
	const detail: ThreadDetail = {
		title: `${thread.id}${thread.name && thread.name !== thread.id ? ` · ${oneLine(thread.name)}` : ""}`,
		meta: meta.join(" · "),
		items: (items ?? []).filter((i) => i.text?.trim()).map(transcriptLine),
	};
	if (thread.heldBy) detail.status = { text: `held by ${oneLine(thread.heldBy)}`, tone: "warning" };
	else if (thread.state === "needs_input" && thread.needs)
		detail.status = { text: `needs: ${oneLine(thread.needs)}`, tone: "warning" };
	else if (thread.state === "error" && thread.error)
		detail.status = { text: `error: ${oneLine(thread.error)}`, tone: "error" };
	else if (thread.queuedSince) detail.status = { text: "queued for a free slot", tone: "muted" };
	if (thread.lastReply) detail.lastReply = thread.lastReply;
	return detail;
}

// ------------------------------------------------------------------ plain text

/** The dashboard as plain lines (RPC hosts, `content` fallbacks). */
export function dashboardText(rows: DashboardRow[]): string[] {
	if (rows.length === 0) return ["No captains yet."];
	const lines: string[] = [];
	for (const row of rows) {
		if (row.kind === "captain") {
			lines.push(
				`${row.marker} ${row.label} — ${row.summary}${row.counts ? ` [${row.counts}]` : ""} (captain ${row.state})`,
			);
			if (row.links) lines.push(`  ${row.links}`);
		} else {
			const tail = [row.state, row.age, row.summary].filter(Boolean).join(" · ");
			lines.push(`    ${row.marker} ${row.label}${row.name ? ` ${row.name}` : ""} — ${tail}`);
		}
	}
	return lines;
}

/** Cap a multi-line text at `maxLines` lines, noting what was cut. */
export function clampLines(text: string, maxLines: number): string {
	const lines = text.replace(/\s+$/, "").split(/\r?\n/);
	if (lines.length <= maxLines) return lines.join("\n");
	return `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)`;
}

/** One thread as plain text (RPC hosts, `content` fallbacks). */
export function threadText(detail: ThreadDetail, maxLinesPerItem = 12): string[] {
	const lines = [detail.title, detail.meta];
	if (detail.status) lines.push(detail.status.text);
	if (detail.items.length === 0) {
		if (detail.lastReply) lines.push("", "Last reply:", clampLines(detail.lastReply, maxLinesPerItem * 2));
		else lines.push("", "No transcript yet.");
		return lines;
	}
	for (const item of detail.items) {
		lines.push("", `[${item.label}]`, clampLines(item.text, maxLinesPerItem));
	}
	return lines;
}
