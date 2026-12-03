/**
 * Tasks (docs/design/tasks.md): a unit of crew work that helmd stores, under the id its crew
 * thread gets (`helm-34`). A task has at most one thread, with the same id. Tasks belong to one
 * captain; `blockedBy` names other tasks of that captain, and only a `done` task unblocks.
 *
 * helmd stores four statuses. What people see is a phase derived from the dependencies and from
 * the state of the task's thread (`taskPhase`), so the two never disagree.
 */

import { formatModelRef } from "./config.ts";
import type { CrewKind, ModelRef, ThinkingLevel, Thread, ThreadState } from "./model.ts";
import { formatCostSplit } from "./usage.ts";

export const TASK_STATUSES = ["pending", "active", "done", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * What a task is doing, derived:
 * - `blocked` / `ready`: pending, with / without an unfinished blocker;
 * - `running`, `needs_input`, `stopped`: active, from its thread (`interrupted` counts as running);
 * - `reported`: active, its thread is idle after a run: the captain should review and accept it;
 * - `failed`: active, its thread is in `error`;
 * - `done`, `cancelled`: the stored status.
 */
export const TASK_PHASES = [
	"needs_input",
	"failed",
	"reported",
	"stopped",
	"running",
	"ready",
	"blocked",
	"done",
	"cancelled",
] as const;
export type TaskPhase = (typeof TASK_PHASES)[number];

/** Who created a task. `migration`: helmd made it for a thread that existed before tasks. */
export type TaskCreatedBy = "captain" | "user" | "migration";

/** Longest task title (one line). */
export const TASK_TITLE_MAX = 120;
/** Longest `outcome` (one line). */
export const TASK_OUTCOME_MAX = 300;
/** Most tasks one `task.plan` call creates. */
export const TASK_PLAN_MAX = 50;

export interface Task {
	/** "helm-34": the same id space as crew threads; the task's thread gets this id. */
	id: string;
	captainId: string;
	/** Short, human: the thread's name once it starts. */
	title: string;
	/** The full text the thread gets as its first message. */
	brief: string;
	status: TaskStatus;
	/** Ids of tasks of the same captain this one waits on (until each is `done`). */
	blockedBy: string[];
	/** A task this one belongs under (grouping, display only). */
	parent?: string;
	/**
	 * How to run it: `crew_start { taskId }` uses `model` and `thinking` unless it passes its own,
	 * else picks the model by `kind`. Checked against the captain's crew model allowlist.
	 */
	kind?: CrewKind;
	model?: ModelRef;
	thinking?: ThinkingLevel;
	/** One line, set when the task ends (done or cancelled). */
	outcome?: string;
	/** What its thread ran on and spent, recorded when the task ended after its thread ran. */
	run?: TaskRun;
	createdBy: TaskCreatedBy;
	createdAt: string;
	updatedAt: string;
	/** When its thread started. */
	startedAt?: string;
	/** When it became done or cancelled. */
	endedAt?: string;
}

/** A finished task's run, for later analysis of which model choices pay off. */
export interface TaskRun {
	model: ModelRef;
	thinking: ThinkingLevel;
	kind?: CrewKind;
	turns: number;
	costUsd: number;
	subscriptionUsd?: number;
	/** How the task ended. */
	status: "done" | "cancelled";
	endedAt: string;
}

/** The record of a task's run from its thread. */
export function taskRunOf(
	thread: Pick<Thread, "model" | "thinking" | "kind" | "usage">,
	status: TaskRun["status"],
	endedAt: string,
): TaskRun {
	const run: TaskRun = {
		model: { ...thread.model },
		thinking: thread.thinking,
		turns: thread.usage.turns,
		costUsd: thread.usage.costUsd,
		status,
		endedAt,
	};
	if (thread.kind) run.kind = thread.kind;
	if (thread.usage.subscriptionUsd) run.subscriptionUsd = thread.usage.subscriptionUsd;
	return run;
}

/** "model anthropic/x, thinking low" for a task with a chosen model or thinking; "" otherwise. */
export function taskEffortText(task: Pick<Task, "model" | "thinking">): string {
	const bits: string[] = [];
	if (task.model) bits.push(formatModelRef(task.model));
	if (task.thinking) bits.push(`thinking ${task.thinking}`);
	return bits.join(", ");
}

/** The part of a task's thread that task views show. */
export interface TaskThreadInfo {
	state: ThreadState;
	branch?: string;
	needs?: string;
	error?: string;
	lastTurnAt?: string;
}

/** A task with what helmd derives for it. */
export interface TaskInfo {
	task: Task;
	phase: TaskPhase;
	/** Blockers that are not done yet (the reason a pending task is `blocked`). */
	waitingOn: string[];
	/** Tasks that list this one in `blockedBy`. */
	dependents: string[];
	/** The task's thread, once started. */
	thread?: TaskThreadInfo;
}

/** Counts by phase, for the sidebar and status lines. */
export type TaskCounts = Partial<Record<TaskPhase, number>>;

/** The phase of an active task, from its thread. */
export function threadPhase(thread: Pick<Thread, "state" | "lastTurnAt"> | undefined): TaskPhase {
	if (!thread) return "stopped";
	switch (thread.state) {
		case "running":
		case "interrupted":
			return "running";
		case "needs_input":
			return "needs_input";
		case "error":
			return "failed";
		case "stopped":
			return "stopped";
		case "archived":
			return "reported";
		case "idle":
			// Idle before its first turn: it is about to start (or waits for a slot).
			return thread.lastTurnAt ? "reported" : "running";
	}
}

/**
 * Derive a task's phase. `lookup` finds other tasks (blockers); a blocker that cannot be found
 * does not block (it was deleted with its captain, which cannot happen within one captain).
 */
export function taskPhase(
	task: Task,
	lookup: (id: string) => Task | undefined,
	thread: Pick<Thread, "state" | "lastTurnAt"> | undefined,
): TaskPhase {
	switch (task.status) {
		case "done":
		case "cancelled":
			return task.status;
		case "active":
			return threadPhase(thread);
		case "pending":
			return waitingOn(task, lookup).length > 0 ? "blocked" : "ready";
	}
}

/** The blockers of a task that are not done. */
export function waitingOn(task: Task, lookup: (id: string) => Task | undefined): string[] {
	return task.blockedBy.filter((id) => {
		const blocker = lookup(id);
		return blocker !== undefined && blocker.status !== "done";
	});
}

/** Human label of a phase ("needs input"). */
export function phaseLabel(phase: TaskPhase): string {
	return phase.replace("_", " ");
}

/** The groups task lists show, in order (task_list, `helm tasks`, the app). */
export const TASK_GROUPS: readonly { title: string; phases: readonly TaskPhase[] }[] = [
	{ title: "Needs attention", phases: ["needs_input", "failed", "reported", "stopped"] },
	{ title: "Running", phases: ["running"] },
	{ title: "Ready", phases: ["ready"] },
	{ title: "Blocked", phases: ["blocked"] },
	{ title: "Done", phases: ["done", "cancelled"] },
];

/** One line of a task list: id, title, phase, and what it waits on. */
export function formatTaskLine(info: TaskInfo): string {
	const { task } = info;
	const bits = [phaseLabel(info.phase)];
	if (task.kind) bits.push(task.kind);
	const effort = taskEffortText(task);
	if (effort) bits.push(effort);
	if (info.waitingOn.length > 0) bits.push(`after ${info.waitingOn.join(", ")}`);
	if (info.thread?.branch && task.status === "active") bits.push(info.thread.branch);
	if (task.outcome) bits.push(task.outcome);
	return `${task.id} "${task.title}" (${bits.join("; ")})`;
}

/** A task list grouped by phase (`TASK_GROUPS`), at most `doneMax` of the last done tasks. */
export function formatTaskList(infos: readonly TaskInfo[], doneMax = 10): string {
	if (infos.length === 0) return "No tasks.";
	const sections: string[] = [];
	for (const group of TASK_GROUPS) {
		let rows = infos.filter((i) => group.phases.includes(i.phase));
		if (rows.length === 0) continue;
		const isDone = group.phases.includes("done");
		if (isDone) {
			rows = [...rows].sort((a, b) => (a.task.endedAt ?? "").localeCompare(b.task.endedAt ?? "")).slice(-doneMax);
		}
		sections.push(`${group.title} (${rows.length}):\n${rows.map((r) => `  ${formatTaskLine(r)}`).join("\n")}`);
	}
	return sections.join("\n\n");
}

/** One task in full: fields, both directions of dependencies, its thread, and the brief. */
export function formatTaskDetail(info: TaskInfo): string {
	const { task } = info;
	const lines = [`${task.id} "${task.title}"`, `phase: ${phaseLabel(info.phase)} (status ${task.status})`];
	if (task.kind) lines.push(`kind: ${task.kind}`);
	if (task.model) lines.push(`model: ${formatModelRef(task.model)}`);
	if (task.thinking) lines.push(`thinking: ${task.thinking}`);
	if (task.run)
		lines.push(
			`run: ${formatModelRef(task.run.model)}, thinking ${task.run.thinking}, ${task.run.turns} turns, ${formatCostSplit(task.run.costUsd, task.run.subscriptionUsd)} (${task.run.status})`,
		);
	if (task.parent) lines.push(`parent: ${task.parent}`);
	if (task.blockedBy.length > 0)
		lines.push(
			`blocked by: ${task.blockedBy.join(", ")}${info.waitingOn.length > 0 ? ` (waiting on ${info.waitingOn.join(", ")})` : ""}`,
		);
	if (info.dependents.length > 0) lines.push(`blocks: ${info.dependents.join(", ")}`);
	if (info.thread) {
		lines.push(`thread: ${info.thread.state}${info.thread.branch ? `, branch ${info.thread.branch}` : ""}`);
		if (info.thread.needs) lines.push(`question: ${info.thread.needs}`);
		if (info.thread.error) lines.push(`error: ${info.thread.error}`);
	}
	if (task.outcome) lines.push(`outcome: ${task.outcome}`);
	lines.push(`created: ${task.createdAt} by ${task.createdBy}`);
	if (task.startedAt) lines.push(`started: ${task.startedAt}`);
	if (task.endedAt) lines.push(`ended: ${task.endedAt}`);
	lines.push("", "brief:", ...task.brief.split("\n").map((l) => `  ${l}`));
	return lines.join("\n");
}

// ---------------------------------------------------------------- methods

/** One task of a plan. `key` names it within the plan, so other items can depend on it before it has an id. */
export interface TaskPlanItem {
	key?: string;
	title: string;
	brief: string;
	kind?: CrewKind;
	/** Model "provider/id" for its thread (on the captain's allowlist). */
	model?: string | ModelRef;
	/** Thinking level for its thread (within the model's cap). */
	thinking?: ThinkingLevel;
	/** Task ids, or keys of items of the same plan. */
	blockedBy?: string[];
	/** A task id or a key of the same plan. */
	parent?: string;
}

export interface TaskPlanParams {
	/** Implied for a captain connection. */
	captainId?: string;
	tasks: TaskPlanItem[];
}
export interface TaskPlanResult {
	tasks: Task[];
	/** Of the new tasks, those ready to start now. */
	ready: string[];
	/** Keys of the plan → the ids they got. */
	keys: Record<string, string>;
}

export interface TaskUpdateParams {
	taskId: string;
	title?: string;
	brief?: string;
	kind?: CrewKind;
	/** Model "provider/id"; null clears it. */
	model?: string | ModelRef | null;
	/** Thinking level; null clears it. */
	thinking?: ThinkingLevel | null;
	/** A task id; null removes it. */
	parent?: string | null;
	addBlockedBy?: string[];
	removeBlockedBy?: string[];
	/**
	 * `done` (accept the work; archives the thread, keeping its worktree), `cancelled` (stops and
	 * archives the thread), or `pending` (reopen a task that never started).
	 */
	status?: TaskStatus;
	outcome?: string;
}
export interface TaskUpdateResult {
	task: Task;
	/** Tasks this change made ready (their last blocker became done). */
	ready: string[];
}

export interface TaskListParams {
	/** Implied for a captain connection; omitted by the user: every active captain. */
	captainId?: string;
	/** Also done and cancelled tasks. Default false. */
	includeDone?: boolean;
}
export interface TaskListResult {
	tasks: TaskInfo[];
}

export interface TaskGetParams {
	taskId: string;
}
export interface TaskGetResult {
	task: TaskInfo;
}
