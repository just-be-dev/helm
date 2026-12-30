/**
 * Plain-text renderings of Helm objects for tool results (what the agent model reads).
 */

import { formatModelRef } from "../../protocol/config.ts";
import type { AgentInfo, ThreadReadResult } from "../../protocol/methods.ts";
import type {
	DeliveryOutcome,
	Deployment,
	Digest,
	DigestItem,
	PullRequest,
	Schedule,
	ScheduleSpec,
	Thread,
} from "../../protocol/model.ts";
import { attentionLabel, formatPullRequest } from "../../protocol/pull-requests.ts";
import { formatRunLine } from "../../protocol/thread-models.ts";
import { formatHhmm, formatTimeForAgent } from "../../protocol/time.ts";
import { formatCostSplit } from "../../protocol/usage.ts";
import { formatDeployment } from "../../store/digest.ts";
import { clip, firstLine, indent } from "./tool-kit.ts";

/** Longest tool output text (characters); Pi's own tools stop at 50 KB. */
export const MAX_TOOL_OUTPUT = 40_000;

export function describeDelivery(outcome: DeliveryOutcome): string {
	switch (outcome) {
		case "started":
			return "It started a turn with your message.";
		case "queued":
			return "It is busy; your message is delivered when its current run finishes.";
		case "steered":
			return "Your message is delivered into its current run, after the tool calls in progress.";
		case "interrupted":
			return "Its current run was aborted and it started a new turn with your message.";
		case "waiting":
			return "It waits: the turn starts once its worktree is made and a running slot is free.";
	}
}

function stateText(thread: Thread): string {
	const starting = thread.worktreePending !== undefined && thread.state === "idle";
	let text: string = starting ? "starting (its worktree is being made)" : thread.state;
	if (thread.state === "needs_input" && thread.needs) text += ` (asks: ${firstLine(thread.needs, 200)})`;
	if (thread.state === "error" && thread.error) text += ` (${firstLine(thread.error, 200)})`;
	if (thread.queuedSince) text += " (waiting for a slot)";
	if (thread.background?.length) {
		const waits = thread.background.map((b) => b.waitingOn).join("; ");
		text += thread.state === "idle" ? ` (not finished: waiting on ${waits})` : ` (in the background: ${waits})`;
	}
	if (thread.heldBy) text += ` (held by ${thread.heldBy})`;
	return text;
}

function placeText(thread: Thread): string {
	if (thread.worktree)
		return `worktree ${thread.worktree.path} on branch ${thread.worktree.branch} (from ${thread.worktree.baseBranch})`;
	return `cwd ${thread.cwd}`;
}

/** One line per thread, for lists. */
export function formatThreadLine(thread: Thread): string {
	const reply = thread.lastReply ? `\n    last reply: ${firstLine(thread.lastReply, 200)}` : "";
	return `- ${thread.id} "${thread.name}": ${stateText(thread)}. ${formatRunLine(thread)}${reply}`;
}

export function formatThreadList(threads: Thread[]): string {
	if (threads.length === 0) return "No threads.";
	return `${threads.length} thread${threads.length === 1 ? "" : "s"}:\n${threads.map(formatThreadLine).join("\n")}`;
}

/** Full detail of one thread (thread_read, thread_start). */
export function formatThreadDetail(thread: Thread): string {
	const lines = [
		`${thread.id} "${thread.name}" (${thread.role})`,
		`state: ${stateText(thread)}`,
		`model: ${formatModelRef(thread.model)}${thread.kind ? ` (${thread.kind})` : ""}, thinking ${thread.thinking}`,
		`where: ${placeText(thread)}`,
		`turns: ${thread.usage.turns}, cost ${formatCostSplit(thread.usage.costUsd, thread.usage.subscriptionUsd)}`,
	];
	if (thread.lastTurnAt) lines.push(`last turn: ${formatTimeForAgent(thread.lastTurnAt)}`);
	return lines.join("\n");
}

export function formatThreadRead(result: ThreadReadResult): string {
	const parts = [formatThreadDetail(result.thread)];
	// The full text when helmd read it from the session; the stored copy is cut at 4000 characters.
	const reply = result.lastReplyFull ?? result.thread.lastReply;
	if (reply) {
		const room = MAX_TOOL_OUTPUT - 4_000;
		const cut = reply.length > room;
		parts.push(
			`last reply${cut ? ` (first ${room} of ${reply.length} characters; the rest is in ${result.thread.sessionFile})` : ""}:\n${indent(cut ? reply.slice(0, room) : reply)}`,
		);
	} else parts.push("last reply: (none yet)");
	const transcript = result.transcript;
	if (transcript) {
		if (transcript.items.length === 0) parts.push("transcript: no entries after the cursor.");
		else {
			const items = transcript.items.map((item) => {
				const who = item.role === "tool" ? `tool ${item.toolName ?? ""}${item.isError ? " (error)" : ""}` : item.role;
				return `[${item.entryId}] ${who}:\n${indent(clip(item.text, 3000))}`;
			});
			const head = transcript.truncated
				? "transcript (older entries dropped, raise `limit` to see more):"
				: "transcript:";
			parts.push(`${head}\n${items.join("\n")}`);
		}
		if (transcript.lastEntryId)
			parts.push(`To read only newer entries next time, pass sinceEntryId "${transcript.lastEntryId}".`);
	}
	return clip(parts.join("\n\n"), MAX_TOOL_OUTPUT);
}

function formatItems(items: DigestItem[]): string {
	if (items.length === 0) return "  (none)";
	return items
		.map((item) => {
			const refs = [item.threadId, item.link].filter(Boolean).join(", ");
			const extra: string[] = [];
			if (item.options?.length) {
				const labels = item.options.map((o) => o.label).join(" | ");
				extra.push(`options: ${labels}${item.allowText === false ? " (pick one)" : ""}`);
			}
			if (item.answer) {
				const what = [item.answer.option, item.answer.text].filter(Boolean).join(" — ");
				extra.push(`ANSWERED by the user: ${what}; act on it, then resolve this item`);
			}
			return `  - [${item.id}] ${item.text}${refs ? ` (${refs})` : ""}${extra.map((e) => `\n      ${e}`).join("")}`;
		})
		.join("\n");
}

export function formatDigest(digest: Digest): string {
	const lines = [
		`headline: ${digest.headline || "(empty)"}`,
		`needsYou:\n${formatItems(digest.needsYou)}`,
		`inProgress:\n${formatItems(digest.inProgress)}`,
		`done (outcomes without a task; task outcomes are in task_list):\n${formatItems(digest.done)}`,
	];
	if (digest.deployments?.length) lines.push(formatDeployments(digest.deployments));
	if (digest.pullRequests?.length) lines.push(formatPullRequests(digest.pullRequests));
	return lines.join("\n");
}

/**
 * One line on a digest's lists after a change: the item counts, and the needs-you items the user
 * answered (they wait for you). The digest tools return this instead of the whole digest, which
 * agent_digest shows.
 */
export function formatDigestCounts(digest: Digest): string {
	const answered = digest.needsYou.filter((item) => item.answer).map((item) => item.id);
	return [
		`needs you ${digest.needsYou.length}${answered.length ? ` (answered, waiting for you: ${answered.join(", ")})` : ""}`,
		`in progress ${digest.inProgress.length}`,
		`done ${digest.done.length}`,
	].join(", ");
}

/** `[id] text` of the items in `items` whose id is not in `before` (all of them without `before`). */
export function formatNewItems(items: DigestItem[], before: DigestItem[] | undefined): string[] {
	const old = new Set(before?.map((item) => item.id));
	return items.filter((item) => !old.has(item.id)).map((item) => `[${item.id}] ${firstLine(item.text, 120)}`);
}

export { formatDeployment };

/** "live at:" and one line per deployment, or "live at: (none)". */
export function formatDeployments(deployments: readonly Deployment[] | undefined): string {
	if (!deployments?.length) return "live at: (none)";
	return `live at:\n${deployments.map((d) => `  - ${formatDeployment(d)}`).join("\n")}`;
}

/** "pull requests:" and one line per PR, or "pull requests: (none)". */
export function formatPullRequests(pulls: readonly PullRequest[] | undefined): string {
	if (!pulls?.length) return "pull requests: (none)";
	return `pull requests:\n${pulls.map((p) => `  - ${formatPullRequest(p)}`).join("\n")}`;
}

export function formatAgentInfo(info: AgentInfo, selfId: string | undefined): string {
	const c = info.agent;
	const names = [c.id, c.alias ? `alias "${c.alias}"` : ""].filter(Boolean).join(", ");
	const you = c.id === selfId ? " (you)" : "";
	const archived = c.state === "archived" ? " [archived]" : "";
	const needs = info.digest.needsYou.length;
	return [
		`- ${c.name}${you}${archived} (${names})`,
		`    purpose: ${firstLine(c.purpose, 300)}`,
		...(c.createdBy ? [`    created by: ${c.createdBy.name} (${c.createdBy.agentId})`] : []),
		`    headline: ${info.digest.headline || "(none)"}`,
		...(info.digest.deployments?.length
			? [`    live at: ${info.digest.deployments.map((d) => (d.label ? `${d.label} ${d.url}` : d.url)).join(" · ")}`]
			: []),
		...(info.digest.pullRequests?.length
			? [
					`    pull requests: ${info.digest.pullRequests.map((p) => `${p.repo}#${p.number} (${attentionLabel(p)})`).join(" · ")}`,
				]
			: []),
		`    threads: ${info.threadCounts.total} threads, ${info.threadCounts.running} running, ${info.threadCounts.needsInput} waiting for an answer; ${needs} needs-you item${needs === 1 ? "" : "s"}`,
	].join("\n");
}

function describeSpec(spec: ScheduleSpec): string {
	switch (spec.kind) {
		case "interval":
			return `every ${spec.everyMinutes} min${spec.startAt ? ` from ${formatTimeForAgent(spec.startAt)}` : ""}`;
		case "daily":
			return `daily at ${formatHhmm(spec.time)} local${spec.days?.length ? ` on ${spec.days.join(", ")}` : ""}`;
		case "once":
			return `once at ${formatTimeForAgent(spec.at)}`;
	}
}

export function formatSchedule(schedule: Schedule): string {
	const next = schedule.nextRunAt ? `, next ${formatTimeForAgent(schedule.nextRunAt)}` : "";
	const state = schedule.enabled ? "" : " [disabled]";
	return `- ${schedule.id}${state}: ${describeSpec(schedule.spec)}${next}\n    task: ${firstLine(schedule.task, 300)}`;
}
