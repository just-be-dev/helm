/**
 * The /helm dashboard and the /thread view as pure functions: rows for agents and their threads,
 * the detail of one thread (state, last reply, transcript tail), and plain-text versions for
 * RPC hosts and for message `content`.
 */

import type { AgentDigest, Deployment, Thread, ThreadState, TranscriptItem } from "../../protocol/model.ts";
import { formatCostSplit } from "../../protocol/usage.ts";
import { agentThreadId } from "../../store/store.ts";
import { agoIso, firstLine, oneLine, type Tone } from "./text.ts";
import { agentStatus, NETWORK_MARKER, STATUS_MARKER } from "./widget-model.ts";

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
	paused: { marker: "‖", tone: "muted", label: "paused" },
};

/** How a thread's state reads, including the queued and held sub-states. */
export function threadLook(
	thread: Pick<Thread, "state" | "queuedSince" | "heldBy"> &
		Partial<Pick<Thread, "pausedForRestart" | "pause" | "waitingForNetwork" | "worktreePending">>,
): StateLook {
	const base = STATE_LOOK[thread.state] ?? { marker: "?", tone: "muted", label: String(thread.state) };
	if (thread.heldBy) return { marker: "⇄", tone: "warning", label: "held" };
	if (thread.state === "paused" && thread.pause?.reason === "restart")
		return { marker: "‖", tone: "muted", label: "paused for restart" };
	if (thread.state === "running" && thread.pause) return { marker: "‖", tone: "accent", label: "pausing" };
	if (thread.state === "interrupted" && thread.pausedForRestart)
		return { marker: "‖", tone: "muted", label: "paused for restart" };
	if (thread.state === "interrupted" && thread.waitingForNetwork)
		return { marker: "‖", tone: "muted", label: "waiting for network" };
	if (thread.worktreePending && thread.state === "idle") return { marker: "◌", tone: "muted", label: "starting" };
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
	kind: "agent" | "thread";
	agentId: string;
	/** For an agent row: the agent's own thread. */
	threadId: string;
	marker: string;
	markerTone: Tone;
	/** Agent name (and alias) or the thread id. */
	label: string;
	/** Thread name. */
	name: string;
	state: string;
	stateTone: Tone;
	summary: string;
	summaryTone: Tone;
	/** Time since the thread last changed ("" when unknown). */
	age: string;
	/** Thread counts for agent rows, e.g. "3 threads · 2 running". */
	counts: string;
	/** Agent rows: where the project is live, "live: prod https://… · docs https://…" ("" when nowhere). */
	links?: string;
}

const STATUS_ORDER = { needs: 0, trouble: 1, running: 2, idle: 3 } as const;
const THREAD_ORDER: Record<ThreadState, number> = {
	needs_input: 0,
	error: 1,
	interrupted: 2,
	running: 3,
	paused: 4,
	idle: 5,
	stopped: 6,
	archived: 7,
};

function agentThreadOf(c: AgentDigest, threads: Thread[]): Thread | undefined {
	return threads.find((t) => t.agentId === c.agentId && t.role === "agent");
}

/** Agents in the order the widget uses (needs you, failing, running, idle), each followed by its threads. */
export function buildDashboardRows(agents: AgentDigest[], threads: Thread[], nowMs: number): DashboardRow[] {
	const live = threads.filter((t) => t.state !== "archived");
	const sorted = [...agents].sort(
		(a, b) =>
			STATUS_ORDER[agentStatus(a)] - STATUS_ORDER[agentStatus(b)] ||
			(oneLine(a.name) || a.agentId).localeCompare(oneLine(b.name) || b.agentId),
	);
	const rows: DashboardRow[] = [];
	const seen = new Set<string>();
	for (const c of sorted) {
		seen.add(c.agentId);
		const own = agentThreadOf(c, live);
		const status = agentStatus(c);
		const workThread = live.filter((t) => t.agentId === c.agentId && t.role === "thread").sort(threadOrder);
		const look = own
			? threadLook(own)
			: threadLook({
					state: c.agentThreadState,
					...(c.agentWaitingForNetwork ? { waitingForNetwork: "yes" } : {}),
				});
		const marker =
			status === "trouble" && (c.agentWaitingForNetwork || own?.waitingForNetwork)
				? NETWORK_MARKER
				: STATUS_MARKER[status];
		const needs = c.digest?.needsYou ?? [];
		const headline = oneLine(c.digest?.headline);
		const counts = [
			workThread.length ? `${workThread.length} threads` : "",
			c.running ? `${c.running} running` : "",
			c.needsInput ? `${c.needsInput} waiting` : "",
		].filter(Boolean);
		rows.push({
			kind: "agent",
			agentId: c.agentId,
			threadId: own?.id ?? agentThreadId(c.agentId),
			marker: marker.marker,
			markerTone: marker.tone,
			label: `${oneLine(c.name) || c.agentId}${c.alias ? ` @${c.alias}` : ""}`,
			name: "agent",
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
		for (const t of workThread) rows.push(threadRow(t, nowMs));
	}
	// Threads of an agent we have no digest for (just created, or the picture is stale).
	const orphans = live.filter((t) => !seen.has(t.agentId) && t.role === "thread").sort(threadOrder);
	for (const t of orphans) rows.push(threadRow(t, nowMs));
	return rows;
}

/** "live: prod https://… · https://…", or "" without deployments. */
export function liveLine(deployments: readonly Deployment[] | undefined): string {
	if (!deployments?.length) return "";
	return `live: ${deployments.map((d) => (d.label ? `${oneLine(d.label)} ${d.url}` : d.url)).join(" · ")}`;
}

function threadOrder(a: Thread, b: Thread): number {
	return (
		(THREAD_ORDER[a.state] ?? 9) - (THREAD_ORDER[b.state] ?? 9) ||
		(Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
		a.id.localeCompare(b.id)
	);
}

function threadRow(t: Thread, nowMs: number): DashboardRow {
	const look = threadLook(t);
	const summary = threadSummary(t);
	return {
		kind: "thread",
		agentId: t.agentId,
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
		thread.role === "agent" ? "agent" : `thread of ${thread.agentId}`,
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
	else if (thread.worktreePending && thread.state === "idle")
		detail.status = { text: "starting: its worktree is being made", tone: "muted" };
	else if (thread.queuedSince) detail.status = { text: "queued for a free slot", tone: "muted" };
	if (thread.lastReply) detail.lastReply = thread.lastReply;
	return detail;
}

// ------------------------------------------------------------------ plain text

/** The dashboard as plain lines (RPC hosts, `content` fallbacks). */
export function dashboardText(rows: DashboardRow[]): string[] {
	if (rows.length === 0) return ["No agents yet."];
	const lines: string[] = [];
	for (const row of rows) {
		if (row.kind === "agent") {
			lines.push(
				`${row.marker} ${row.label} — ${row.summary}${row.counts ? ` [${row.counts}]` : ""} (agent ${row.state})`,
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
