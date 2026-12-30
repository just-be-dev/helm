/**
 * Tasks (docs/design/tasks.md): a unit of thread work that helmd stores, under the id its threads
 * thread gets (`helm-34`). A task has at most one thread, with the same id. Tasks belong to one
 * agent; `blockedBy` names other tasks of that agent, and only a `done` task unblocks (a `delivered`
 * one waits for the user).
 *
 * helmd stores five statuses (`delivered`: finished, waiting for the user to accept it). What people see is a phase derived from the dependencies and from
 * the state of the task's thread (`taskPhase`), so the two never disagree.
 */

import * as Schema from "effect/Schema";
import { formatModelRef } from "./config.ts";
import {
	ModelRef,
	TASK_PHASES,
	TaskCounts,
	TaskPhase,
	ThinkingLevel,
	type Thread,
	ThreadKind,
	ThreadState,
} from "./model.ts";
import { MutableStruct } from "./schema.ts";
import { formatTimeForAgent } from "./time.ts";
import { formatCostSplit } from "./usage.ts";

export { TASK_PHASES, TaskCounts, TaskPhase };

export const TASK_STATUSES = ["pending", "active", "delivered", "done", "cancelled"] as const;
export const TaskStatus = Schema.Literals(TASK_STATUSES).annotate({ identifier: "TaskStatus" });
export type TaskStatus = typeof TaskStatus.Type;

/** Who created a task. `migration`: helmd made it for a thread that existed before tasks. */
export const TaskCreatedBy = Schema.Literals(["agent", "user", "migration"]).annotate({
	identifier: "TaskCreatedBy",
});
export type TaskCreatedBy = typeof TaskCreatedBy.Type;

/** Longest task title (one line). */
export const TASK_TITLE_MAX = 120;
/** Longest `outcome` (one line). */
export const TASK_OUTCOME_MAX = 300;
/** Most tasks one `task.plan` call creates. */
export const TASK_PLAN_MAX = 50;

/** A finished task's run, for later analysis of which model choices pay off. */
export const TaskRun = MutableStruct({
	model: ModelRef,
	thinking: ThinkingLevel,
	kind: Schema.optionalKey(ThreadKind),
	turns: Schema.Finite,
	costUsd: Schema.Finite,
	subscriptionUsd: Schema.optionalKey(Schema.Finite),
	/** How the task ended. */
	status: Schema.Literals(["done", "cancelled"]),
	endedAt: Schema.String,
}).annotate({ identifier: "TaskRun" });
export interface TaskRun extends Schema.Schema.Type<typeof TaskRun> {}

export const Task = MutableStruct({
	/** "helm-34": the same id space as threads; the task's thread gets this id. */
	id: Schema.String,
	agentId: Schema.String,
	/** Short, human: the thread's name once it starts. */
	title: Schema.String,
	/** The full text the thread gets as its first message. */
	brief: Schema.String,
	status: TaskStatus,
	/** Ids of tasks of the same agent this one waits on (until each is `done`). */
	blockedBy: Schema.mutable(Schema.Array(Schema.String)),
	/** A task this one belongs under (grouping, display only). */
	parent: Schema.optionalKey(Schema.String),
	/**
	 * How to run it: `thread_start { taskId }` uses `model` and `thinking` unless it passes its own,
	 * else picks the model by `kind`. Checked against the agent's thread model allowlist.
	 */
	kind: Schema.optionalKey(ThreadKind),
	model: Schema.optionalKey(ModelRef),
	thinking: Schema.optionalKey(ThinkingLevel),
	/**
	 * The task's result needs the user's acceptance: when the agent marks it done it becomes
	 * `delivered` until the user accepts. Set by the agent (`needsUserAck`); a task whose thread
	 * published an artifact needs it unless this is `false`.
	 */
	needsUserAck: Schema.optionalKey(Schema.Boolean),
	/**
	 * Queued for automatic start (set by the agent): after a merge the user picked, helmd starts the
	 * first ready task that has it (DESIGN.md "Merge on pick"). Without it a task never starts by itself.
	 */
	autoStart: Schema.optionalKey(Schema.Boolean),
	/**
	 * Set by helmd once a needs-you item with this task's thread id, or linking one of its artifacts,
	 * was added (a design doc's open decisions): the user was asked about it there, so a delivered
	 * task never gets an Accept row of its own, not even after the item is resolved.
	 */
	coveredByNeedsYou: Schema.optionalKey(Schema.Boolean),
	/** One line, set when the task ends (done or cancelled; kept while it is delivered). */
	outcome: Schema.optionalKey(Schema.String),
	/** What its thread ran on and spent, recorded when the task ended after its thread ran. */
	run: Schema.optionalKey(TaskRun),
	createdBy: TaskCreatedBy,
	/**
	 * The user messages (`agent.message.messageId`) the agent's turn was answering when it planned or
	 * started this task. Absent when no user message led to that turn, and in older records.
	 */
	messageIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	createdAt: Schema.String,
	updatedAt: Schema.String,
	/** When its thread started. */
	startedAt: Schema.optionalKey(Schema.String),
	/** When it became done or cancelled. */
	endedAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Task" });
export interface Task extends Schema.Schema.Type<typeof Task> {}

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
export const TaskThreadInfo = MutableStruct({
	state: ThreadState,
	branch: Schema.optionalKey(Schema.String),
	needs: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	lastTurnAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "TaskThreadInfo" });
export interface TaskThreadInfo extends Schema.Schema.Type<typeof TaskThreadInfo> {}

/** A task with what helmd derives for it. */
export const TaskInfo = MutableStruct({
	task: Task,
	phase: TaskPhase,
	/** Blockers that are not done yet (the reason a pending task is `blocked`). */
	waitingOn: Schema.mutable(Schema.Array(Schema.String)),
	/** Tasks that list this one in `blockedBy`. */
	dependents: Schema.mutable(Schema.Array(Schema.String)),
	/** The task's thread, once started. */
	thread: Schema.optionalKey(TaskThreadInfo),
}).annotate({ identifier: "TaskInfo" });
export interface TaskInfo extends Schema.Schema.Type<typeof TaskInfo> {}

/** The phase of an active task, from its thread. */
export function threadPhase(thread: Pick<Thread, "state" | "lastTurnAt" | "background"> | undefined): TaskPhase {
	if (!thread) return "stopped";
	switch (thread.state) {
		case "running":
		case "interrupted":
		// Paused: not failed and not done; it goes on when resumed.
		case "paused":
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
			// Waiting on a background command: it goes on when that ends.
			if (thread.background?.length) return "running";
			// Idle before its first turn: it is about to start (or waits for a slot).
			return thread.lastTurnAt ? "reported" : "running";
	}
}

/**
 * Derive a task's phase. `lookup` finds other tasks (blockers); a blocker that cannot be found
 * does not block (it was deleted with its agent, which cannot happen within one agent).
 */
export function taskPhase(
	task: Task,
	lookup: (id: string) => Task | undefined,
	thread: Pick<Thread, "state" | "lastTurnAt" | "background"> | undefined,
): TaskPhase {
	switch (task.status) {
		case "done":
		case "cancelled":
		case "delivered":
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
	{ title: "Needs attention", phases: ["needs_input", "failed", "delivered", "reported", "stopped"] },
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
	lines.push(`created: ${formatTimeForAgent(task.createdAt)} by ${task.createdBy}`);
	if (task.startedAt) lines.push(`started: ${formatTimeForAgent(task.startedAt)}`);
	if (task.endedAt) lines.push(`ended: ${formatTimeForAgent(task.endedAt)}`);
	lines.push("", "brief:", ...task.brief.split("\n").map((l) => `  ${l}`));
	return lines.join("\n");
}

// ---------------------------------------------------------------- methods

/** One task of a plan. `key` names it within the plan, so other items can depend on it before it has an id. */
export const TaskPlanItem = MutableStruct({
	key: Schema.optionalKey(Schema.String),
	title: Schema.String,
	brief: Schema.String,
	kind: Schema.optionalKey(ThreadKind),
	/** Model "provider/id" for its thread (on the agent's allowlist). */
	model: Schema.optionalKey(Schema.Union([Schema.String, ModelRef])),
	/** Thinking level for its thread (within the model's cap). */
	thinking: Schema.optionalKey(ThinkingLevel),
	/** Task ids, or keys of items of the same plan. */
	blockedBy: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** A task id or a key of the same plan. */
	parent: Schema.optionalKey(Schema.String),
	/** The result is something for the user to look at: the task waits for their acceptance before it is done. */
	needsUserAck: Schema.optionalKey(Schema.Boolean),
	/** See `Task.autoStart`. */
	autoStart: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "TaskPlanItem" });
export interface TaskPlanItem extends Schema.Schema.Type<typeof TaskPlanItem> {}

export const TaskPlanParams = MutableStruct({
	/** Implied for an agent connection. */
	agentId: Schema.optionalKey(Schema.String),
	tasks: Schema.mutable(Schema.Array(TaskPlanItem)),
}).annotate({ identifier: "TaskPlanParams" });
export interface TaskPlanParams extends Schema.Schema.Type<typeof TaskPlanParams> {}
export const TaskPlanResult = MutableStruct({
	tasks: Schema.mutable(Schema.Array(Task)),
	/** Of the new tasks, those ready to start now. */
	ready: Schema.mutable(Schema.Array(Schema.String)),
	/** Keys of the plan → the ids they got. */
	keys: Schema.Record(Schema.String, Schema.mutableKey(Schema.String)),
}).annotate({ identifier: "TaskPlanResult" });
export interface TaskPlanResult extends Schema.Schema.Type<typeof TaskPlanResult> {}

export const TaskUpdateParams = MutableStruct({
	taskId: Schema.String,
	title: Schema.optionalKey(Schema.String),
	brief: Schema.optionalKey(Schema.String),
	kind: Schema.optionalKey(ThreadKind),
	/** Model "provider/id"; null clears it. */
	model: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, ModelRef]))),
	/** Thinking level; null clears it. */
	thinking: Schema.optionalKey(Schema.NullOr(ThinkingLevel)),
	/** A task id; null removes it. */
	parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
	addBlockedBy: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	removeBlockedBy: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/**
	 * `done` (accept the work; archives the thread, keeping its worktree), `cancelled` (stops and
	 * archives the thread), or `pending` (reopen a task that never started).
	 */
	status: Schema.optionalKey(TaskStatus),
	outcome: Schema.optionalKey(Schema.String),
	/** true: `done` waits for the user's acceptance (`delivered`); false: never, even with an artifact. */
	needsUserAck: Schema.optionalKey(Schema.Boolean),
	/** See `Task.autoStart`. */
	autoStart: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "TaskUpdateParams" });
export interface TaskUpdateParams extends Schema.Schema.Type<typeof TaskUpdateParams> {}
export const TaskUpdateResult = MutableStruct({
	task: Task,
	/** Tasks this change made ready (their last blocker became done). */
	ready: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "TaskUpdateResult" });
export interface TaskUpdateResult extends Schema.Schema.Type<typeof TaskUpdateResult> {}

export const TaskAcceptParams = MutableStruct({
	taskId: Schema.String,
}).annotate({ identifier: "TaskAcceptParams" });
export interface TaskAcceptParams extends Schema.Schema.Type<typeof TaskAcceptParams> {}

export const TaskRequestChangesParams = MutableStruct({
	taskId: Schema.String,
	/** What to change; the agent gets it. */
	text: Schema.String,
}).annotate({ identifier: "TaskRequestChangesParams" });
export interface TaskRequestChangesParams extends Schema.Schema.Type<typeof TaskRequestChangesParams> {}

export const TaskReopenParams = MutableStruct({
	taskId: Schema.String,
	/** Why; the agent gets it. */
	text: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "TaskReopenParams" });
export interface TaskReopenParams extends Schema.Schema.Type<typeof TaskReopenParams> {}

export const TaskListParams = MutableStruct({
	/** Implied for an agent connection; omitted by the user: every active agent. */
	agentId: Schema.optionalKey(Schema.String),
	/** Also done and cancelled tasks. Default false. */
	includeDone: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "TaskListParams" });
export interface TaskListParams extends Schema.Schema.Type<typeof TaskListParams> {}
export const TaskListResult = MutableStruct({
	tasks: Schema.mutable(Schema.Array(TaskInfo)),
}).annotate({ identifier: "TaskListResult" });
export interface TaskListResult extends Schema.Schema.Type<typeof TaskListResult> {}

export const TaskGetParams = MutableStruct({
	taskId: Schema.String,
}).annotate({ identifier: "TaskGetParams" });
export interface TaskGetParams extends Schema.Schema.Type<typeof TaskGetParams> {}
export const TaskGetResult = MutableStruct({
	task: TaskInfo,
}).annotate({ identifier: "TaskGetResult" });
export interface TaskGetResult extends Schema.Schema.Type<typeof TaskGetResult> {}
