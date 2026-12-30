/**
 * Tasks (docs/design/tasks.md): an agent's units of thread work, with dependencies. A task's thread
 * has the task's id; helmd stores four statuses and derives the phase (`taskPhase`).
 *
 * This module holds the rules (validation, cycle check, readiness, the agent's notes) and the
 * `task.*` handlers. `thread.start { taskId }` and `thread.archive` call into it (handlers.ts).
 */

import { existsSync } from "node:fs";

import { mustParseModelRef } from "../../protocol/config.ts";
import { type AllowedThreadModel, checkThreadChoice, threadChoicesFor } from "../../protocol/thread-models.ts";
import { forbidden, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type { Agent, ThreadKind, ModelRef, ThinkingLevel, Thread, ThreadState } from "../../protocol/model.ts";
import { THREAD_KINDS, THINKING_LEVELS } from "../../protocol/model.ts";
import {
	TASK_OUTCOME_MAX,
	TASK_PLAN_MAX,
	TASK_STATUSES,
	TASK_TITLE_MAX,
	type Task,
	type TaskCreatedBy,
	type TaskInfo,
	type TaskPlanItem,
	type TaskPlanResult,
	type TaskStatus,
	type TaskUpdateParams,
	type TaskUpdateResult,
	taskPhase,
	taskRunOf,
	waitingOn,
} from "../../protocol/tasks.ts";
import { listArtifacts } from "../../store/artifacts.ts";
import type { DaemonContext } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import type { Supervisor } from "./supervisor.ts";
import { errorMessage } from "./util.ts";
import { branchMerged } from "./worktrees.ts";

/** Who changed a task: the agent (its tool results say what became ready) or the user. */
export type TaskActor = "agent" | "user";

export interface TasksOptions {
	/** Archive a thread, keeping its worktree (the `thread.archive` path). */
	archive: (thread: Thread) => Promise<Thread>;
}

/** One line: whitespace folded, cut to `max`. */
function oneLine(value: unknown, name: string, max: number): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalidParams(`${name} is required`);
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function checkBrief(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0) throw invalidParams(`${name} is required`);
	return value.trim();
}

function checkKind(value: unknown, name: string): ThreadKind {
	if (typeof value !== "string" || !THREAD_KINDS.includes(value as ThreadKind))
		throw invalidParams(`${name} must be one of ${THREAD_KINDS.join(", ")}`);
	return value as ThreadKind;
}

function checkTaskModel(value: unknown, name: string): ModelRef {
	if (typeof value === "string") {
		try {
			return mustParseModelRef(value.trim());
		} catch {
			throw invalidParams(`${name} must be "provider/id"`);
		}
	}
	const m = value as Partial<ModelRef> | null | undefined;
	if (!m || typeof m.provider !== "string" || !m.provider || typeof m.id !== "string" || !m.id)
		throw invalidParams(`${name} must be "provider/id"`);
	return { provider: m.provider, id: m.id };
}

function checkTaskThinking(value: unknown, name: string): ThinkingLevel {
	if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel))
		throw invalidParams(`${name} must be one of ${THINKING_LEVELS.join(", ")}`);
	return value as ThinkingLevel;
}

/**
 * Check a task's model and thinking against the agent's allowlist. The thinking cap applies to
 * the task's model, else to the model of its kind (coding by default).
 */
function checkTaskEffort(
	choices: readonly AllowedThreadModel[],
	agent: Agent,
	task: Pick<Task, "kind" | "model" | "thinking">,
	where: string,
): void {
	if (task.model === undefined && task.thinking === undefined) return;
	const model = task.model ?? agent.threadModels[task.kind ?? "coding"];
	try {
		checkThreadChoice(choices, model, task.thinking, `${where}model`);
	} catch (error) {
		throw invalidParams((error as Error).message);
	}
}

function checkFlag(value: unknown, name: string): boolean {
	if (typeof value !== "boolean") throw invalidParams(`${name} must be true or false`);
	return value;
}

function checkIdList(value: unknown, name: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim().length === 0))
		throw invalidParams(`${name} must be a list of task ids`);
	return [...new Set(value.map((v: string) => v.trim()))];
}

/**
 * A cycle in a dependency graph (`edges`: task → the tasks it waits on), as a path that starts
 * and ends with the same id, or undefined.
 */
export function findCycle(edges: ReadonlyMap<string, readonly string[]>): string[] | undefined {
	const state = new Map<string, "open" | "closed">();
	const path: string[] = [];
	const visit = (id: string): string[] | undefined => {
		const seen = state.get(id);
		if (seen === "closed") return undefined;
		if (seen === "open") return [...path.slice(path.indexOf(id)), id];
		state.set(id, "open");
		path.push(id);
		for (const next of edges.get(id) ?? []) {
			const cycle = visit(next);
			if (cycle) return cycle;
		}
		path.pop();
		state.set(id, "closed");
		return undefined;
	};
	for (const id of edges.keys()) {
		const cycle = visit(id);
		if (cycle) return cycle;
	}
	return undefined;
}

const byDaemon = new WeakMap<DaemonContext, Tasks>();

/** The task rules of this helmd (for the merge plugin), if its supervisor runs. */
export function tasksOf(ctx: DaemonContext): Tasks | undefined {
	return byDaemon.get(ctx);
}

export class Tasks {
	private readonly ctx: DaemonContext;
	private readonly sup: Supervisor;
	private readonly options: TasksOptions;

	constructor(ctx: DaemonContext, sup: Supervisor, options: TasksOptions) {
		this.ctx = ctx;
		this.sup = sup;
		this.options = options;
		byDaemon.set(ctx, this);
		sup.taskReportNote = (threadId, state) => this.reportNote(threadId, state);
	}

	private get store() {
		return this.ctx.store;
	}

	/**
	 * Whether finishing the task waits for the user: the agent said so (`needsUserAck`, either way),
	 * else its thread published an artifact (the task and its thread share an id).
	 */
	needsAck(task: Task): boolean {
		if (task.needsUserAck !== undefined) return task.needsUserAck;
		return listArtifacts(this.store.agentPaths(task.agentId)).some((a) =>
			a.versions.some((v) => v.threadId === task.id),
		);
	}

	private lookup = (id: string): Task | undefined => this.store.getTask(id);

	// ------------------------------------------------------------ reading

	info(task: Task): TaskInfo {
		const thread = this.store.getThread(task.id);
		const info: TaskInfo = {
			task,
			phase: taskPhase(task, this.lookup, thread),
			waitingOn: task.status === "pending" ? waitingOn(task, this.lookup) : [],
			dependents: this.dependents(task).map((t) => t.id),
		};
		if (thread && thread.role === "thread") {
			info.thread = { state: thread.state };
			if (thread.worktree) info.thread.branch = thread.worktree.branch;
			if (thread.needs) info.thread.needs = thread.needs;
			if (thread.error) info.thread.error = thread.error;
			if (thread.lastTurnAt) info.thread.lastTurnAt = thread.lastTurnAt;
		}
		return info;
	}

	/** Tasks that list `task` in their `blockedBy`. */
	dependents(task: Task): Task[] {
		return this.store.listTasks({ agentId: task.agentId }).filter((t) => t.blockedBy.includes(task.id));
	}

	list(agentId: string | undefined, includeDone: boolean): TaskInfo[] {
		const agents = agentId ? [agentId] : this.store.listAgents().map((c) => c.id);
		return agents.flatMap((id) =>
			this.store
				.listTasks({ agentId: id })
				.filter((t) => includeDone || (t.status !== "done" && t.status !== "cancelled"))
				.map((t) => this.info(t)),
		);
	}

	/** Ids of an agent's pending tasks with nothing to wait on. */
	private readyIds(agentId: string): Set<string> {
		return new Set(
			this.store
				.listTasks({ agentId })
				.filter((t) => t.status === "pending" && waitingOn(t, this.lookup).length === 0)
				.map((t) => t.id),
		);
	}

	/** Run `change`, then return the tasks it made ready (in creation order). */
	private async readyAfter<T>(agentId: string, change: () => Promise<T> | T): Promise<{ value: T; ready: string[] }> {
		const before = this.readyIds(agentId);
		const value = await change();
		const ready = [...this.readyIds(agentId)].filter((id) => !before.has(id));
		return { value, ready };
	}

	// ------------------------------------------------------------ validation

	private ownTask(agent: Agent, id: string, where: string): Task {
		const task = this.store.getTask(id);
		if (!task) throw notFound(`task ${id} (${where})`);
		if (task.agentId !== agent.id) throw invalidParams(`${where}: task ${id} belongs to another agent`);
		return task;
	}

	/** Throw when the agent's tasks plus `extra` edges (task → blockers) have a cycle. */
	private checkAcyclic(agentId: string, extra: ReadonlyMap<string, readonly string[]>): void {
		const edges = new Map<string, readonly string[]>();
		for (const t of this.store.listTasks({ agentId })) edges.set(t.id, t.blockedBy);
		for (const [id, deps] of extra) edges.set(id, deps);
		const cycle = findCycle(edges);
		if (cycle) throw invalidParams(`dependency cycle: ${cycle.join(" → ")}`);
	}

	// ------------------------------------------------------------ changes

	private publish(agentId: string, tasks: Task[], ready: string[]): void {
		if (tasks.length === 0) return;
		this.ctx.publish({ type: "task.changed", agentId, tasks, ...(ready.length > 0 ? { ready } : {}) });
	}

	/**
	 * Tell the agent (as a batched `[helm] Tasks` report) about a change it did not make. `quiet`:
	 * nothing for it to do (the user closed or started a task, archived a thread): the note does not
	 * wake the agent and goes out with its next turn (the digest shows the change meanwhile).
	 */
	private tellAgent(agentId: string, lines: string[], quiet = false): void {
		const agent = this.store.getAgent(agentId);
		if (!agent || agent.state === "archived" || lines.length === 0) return;
		this.sup.addReport(agentId, {
			kind: "tasks",
			threadId: agent.threadId,
			name: "tasks",
			state: "idle",
			text: lines.join("\n"),
			...(quiet ? { quiet: true } : {}),
			time: new Date().toISOString(),
		});
	}

	private readyLines(ready: string[]): string[] {
		if (ready.length === 0) return [];
		const list = ready.map((id) => `${id} "${this.store.getTask(id)?.title ?? id}"`).join(", ");
		return [`Now ready: ${list}. Start them with thread_start taskId when you choose.`];
	}

	/** After a change by `by`: publish it, and tell the agent what became ready unless it made the change. */
	private changed(agentId: string, tasks: Task[], ready: string[], by: TaskActor, note?: string): void {
		this.publish(agentId, tasks, ready);
		if (by === "agent") return;
		// Only tasks that became ready ask something of the agent (start them); a note alone waits.
		this.tellAgent(agentId, [...(note ? [note] : []), ...this.readyLines(ready)], ready.length === 0);
	}

	/** `Task.messageIds` for a task made now by `by`: a link the app shows, so only what the agent's own turn answers. */
	private askedBy(agentId: string, by: TaskActor): Pick<Task, "messageIds"> {
		const messageIds = by === "agent" ? this.sup.userMessagesOf(agentId) : [];
		return messageIds.length > 0 ? { messageIds } : {};
	}

	/** `task.plan`: validate the whole plan (ids, keys, cycles), then write every task. */
	async plan(agent: Agent, items: TaskPlanItem[], by: TaskActor): Promise<TaskPlanResult> {
		if (agent.state === "archived") throw invalidState(`agent ${agent.id} is archived`);
		if (!Array.isArray(items) || items.length === 0) throw invalidParams("tasks must be a non-empty list");
		if (items.length > TASK_PLAN_MAX) throw invalidParams(`at most ${TASK_PLAN_MAX} tasks per plan`);
		// Ids first, so keys resolve (the prefix is the agent's current name: `Store.allocateIds`). A
		// plan refused below leaves its numbers unused.
		const ids = this.store.allocateIds(agent.id, items.length);
		const keys: Record<string, string> = {};
		items.forEach((item, i) => {
			if (typeof item !== "object" || item === null) throw invalidParams(`tasks[${i}] must be an object`);
			if (item.key === undefined) return;
			if (typeof item.key !== "string" || !item.key.trim()) throw invalidParams(`tasks[${i}].key must be a string`);
			if (keys[item.key] !== undefined) throw invalidParams(`tasks[${i}].key "${item.key}" is used twice`);
			keys[item.key] = ids[i] as string;
		});
		const resolve = (ref: string, where: string): string => {
			const id = keys[ref] ?? ref;
			if (keys[ref] === undefined) this.ownTask(agent, id, where);
			return id;
		};
		const now = new Date().toISOString();
		const messageIds = this.askedBy(agent.id, by);
		const choices = threadChoicesFor(agent, this.ctx.config());
		const tasks: Task[] = items.map((item, i) => {
			const id = ids[i] as string;
			const task: Task = {
				id,
				agentId: agent.id,
				title: oneLine(item.title, `tasks[${i}].title`, TASK_TITLE_MAX),
				brief: checkBrief(item.brief, `tasks[${i}].brief`),
				status: "pending",
				blockedBy: checkIdList(item.blockedBy, `tasks[${i}].blockedBy`).map((ref) =>
					resolve(ref, `tasks[${i}].blockedBy`),
				),
				createdBy: by,
				...messageIds,
				createdAt: now,
				updatedAt: now,
			};
			if (task.blockedBy.includes(id)) throw invalidParams(`tasks[${i}] cannot depend on itself`);
			if (item.needsUserAck !== undefined) task.needsUserAck = checkFlag(item.needsUserAck, `tasks[${i}].needsUserAck`);
			if (item.autoStart !== undefined) task.autoStart = checkFlag(item.autoStart, `tasks[${i}].autoStart`);
			if (item.kind !== undefined) task.kind = checkKind(item.kind, `tasks[${i}].kind`);
			if (item.model !== undefined) task.model = checkTaskModel(item.model, `tasks[${i}].model`);
			if (item.thinking !== undefined) task.thinking = checkTaskThinking(item.thinking, `tasks[${i}].thinking`);
			checkTaskEffort(choices, agent, task, `tasks[${i}]: `);
			if (item.parent !== undefined) {
				if (typeof item.parent !== "string") throw invalidParams(`tasks[${i}].parent must be a task id or key`);
				task.parent = resolve(item.parent, `tasks[${i}].parent`);
				if (task.parent === id) throw invalidParams(`tasks[${i}] cannot be its own parent`);
			}
			return task;
		});
		this.checkAcyclic(agent.id, new Map(tasks.map((t) => [t.id, t.blockedBy])));
		const { ready } = await this.readyAfter(agent.id, () => {
			for (const task of tasks) this.store.createTask(task);
		});
		this.changed(agent.id, tasks, ready, by === "agent" ? "agent" : "user");
		return { tasks, ready, keys };
	}

	/** `task.update`: edit fields and dependencies, or set the status (done, cancelled, pending). */
	async update(agent: Agent, params: TaskUpdateParams, by: TaskActor): Promise<TaskUpdateResult> {
		const task = this.ownTask(agent, String(params.taskId ?? ""), "taskId");
		const patch: Partial<Task> = {};
		if (params.title !== undefined) patch.title = oneLine(params.title, "title", TASK_TITLE_MAX);
		if (params.brief !== undefined) patch.brief = checkBrief(params.brief, "brief");
		if (params.kind !== undefined) patch.kind = checkKind(params.kind, "kind");
		if (params.model === null) patch.model = undefined;
		else if (params.model !== undefined) patch.model = checkTaskModel(params.model, "model");
		if (params.thinking === null) patch.thinking = undefined;
		else if (params.thinking !== undefined) patch.thinking = checkTaskThinking(params.thinking, "thinking");
		// Only a new choice is checked (clearing one is always fine).
		if (params.model || params.thinking)
			checkTaskEffort(threadChoicesFor(agent, this.ctx.config()), agent, { ...task, ...patch }, "");
		if (params.parent !== undefined) {
			if (params.parent === null) patch.parent = undefined;
			else {
				const parent = this.ownTask(agent, String(params.parent), "parent");
				if (parent.id === task.id) throw invalidParams("a task cannot be its own parent");
				patch.parent = parent.id;
			}
		}
		if (params.outcome !== undefined) patch.outcome = oneLine(params.outcome, "outcome", TASK_OUTCOME_MAX);
		if (params.needsUserAck !== undefined) patch.needsUserAck = checkFlag(params.needsUserAck, "needsUserAck");
		if (params.autoStart !== undefined) patch.autoStart = checkFlag(params.autoStart, "autoStart");
		const add = checkIdList(params.addBlockedBy, "addBlockedBy");
		const remove = new Set(checkIdList(params.removeBlockedBy, "removeBlockedBy"));
		if (add.length > 0 || remove.size > 0) {
			for (const id of add) this.ownTask(agent, id, "addBlockedBy");
			if (add.includes(task.id)) throw invalidParams("a task cannot depend on itself");
			const blockedBy = [...task.blockedBy.filter((id) => !remove.has(id)), ...add.filter((id) => !remove.has(id))];
			patch.blockedBy = [...new Set(blockedBy)];
			this.checkAcyclic(agent.id, new Map([[task.id, patch.blockedBy]]));
		}
		let note: string | undefined;
		if (params.status !== undefined) {
			if (!TASK_STATUSES.includes(params.status) || params.status === "active")
				throw invalidParams("status must be done, cancelled or pending");
			if (params.status === "delivered") throw invalidParams("status must be done, cancelled or pending");
			note = this.statusPatch(task, params.status, patch, by);
		}
		const thread = this.store.getThread(task.id);
		const archive = (patch.status === "done" || patch.status === "cancelled") && thread && thread.state !== "archived";
		const { value: updated, ready } = await this.readyAfter(agent.id, async () => {
			const next = this.store.updateTask(task.id, patch);
			if (archive) {
				try {
					await this.options.archive(thread);
				} catch (error) {
					this.store.saveTask(task);
					throw invalidState(`could not archive thread ${task.id}: ${errorMessage(error)}`);
				}
			}
			return next;
		});
		this.changed(agent.id, [updated], ready, by, note);
		return { task: updated, ready };
	}

	/** Fill `patch` for a status change; returns a note for the agent when the user made it. */
	private statusPatch(task: Task, status: TaskStatus, patch: Partial<Task>, by: TaskActor): string | undefined {
		const now = new Date().toISOString();
		const thread = this.store.getThread(task.id);
		if (status === "pending") {
			if (task.status === "pending") return undefined;
			if (thread)
				throw invalidState(
					`task ${task.id} already ran as a thread; plan a follow-up task instead (task_plan, blockedBy ${task.id})`,
				);
			patch.status = "pending";
			patch.endedAt = undefined;
			patch.outcome = patch.outcome ?? undefined;
			return by === "user" ? `The user reopened ${task.id} "${task.title}".` : undefined;
		}
		if (task.status === status) return undefined;
		// An agent's "done" on a deliverable waits for the user: delivered, the outcome kept.
		if (status === "done" && by === "agent" && this.needsAck({ ...task, ...patch })) {
			if (task.status !== "delivered") {
				patch.status = "delivered";
				patch.endedAt = undefined;
			}
			return undefined;
		}
		patch.status = status;
		patch.endedAt = now;
		if (thread?.role === "thread" && (status === "done" || status === "cancelled"))
			patch.run = taskRunOf(thread, status, now);
		if (by !== "user") return undefined;
		if (status === "done") return `The user marked ${task.id} "${task.title}" done.`;
		const waiting = this.dependents(task).filter((t) => t.status === "pending");
		const tail =
			waiting.length > 0
				? ` ${waiting.map((t) => t.id).join(", ")} wait on it: re-plan them (task_update removeBlockedBy) or cancel them.`
				: "";
		return `The user cancelled ${task.id} "${task.title}"${thread && thread.state !== "archived" ? " and its thread" : ""}.${tail}`;
	}

	// ------------------------------------------------------------ thread.start and thread.archive

	/**
	 * Check that `taskId` may start now (thread.start { taskId }). Returns the task. Refused: another
	 * agent's, not pending, already has a thread, or blocked without `force`.
	 */
	checkStart(agent: Agent, taskId: string, force: boolean): Task {
		const task = this.store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (task.agentId !== agent.id) throw forbidden(`task ${taskId} belongs to another agent`);
		if (this.store.getThread(taskId) || task.status === "active")
			throw invalidState(`task ${taskId} already has a thread; talk to it with thread_send`);
		if (task.status !== "pending")
			throw invalidState(`task ${taskId} is ${task.status}; reopen it first (task_update status pending)`);
		const waiting = waitingOn(task, this.lookup);
		if (waiting.length > 0 && !force) {
			const list = waiting.map((id) => `${id} (${this.store.getTask(id)?.status ?? "?"})`).join(", ");
			throw invalidState(`task ${taskId} is blocked by ${list}; pass force to start it anyway`);
		}
		return task;
	}

	/**
	 * The brief a task's thread gets: the task's brief, plus what its blockers produced (title,
	 * status, branch and whether it is merged).
	 */
	async startBrief(task: Task, brief: string): Promise<string> {
		if (task.blockedBy.length === 0) return brief;
		const lines: string[] = [];
		for (const id of task.blockedBy) {
			const blocker = this.store.getTask(id);
			if (!blocker) continue;
			const parts = [`- ${id} "${blocker.title}": ${blocker.status}`];
			const wt = this.store.getThread(id)?.worktree;
			if (wt) {
				const merged = await branchMerged(wt.repo, wt.branch, wt.baseBranch).catch(() => undefined);
				const state = merged === true ? `merged into ${wt.baseBranch}` : merged === false ? "not merged" : "";
				parts.push(`branch ${wt.branch}${state ? ` (${state})` : ""}`);
			}
			if (blocker.outcome) parts.push(blocker.outcome);
			lines.push(parts.join("; "));
		}
		if (lines.length === 0) return brief;
		return `${brief}\n\n## Depends on\n\nThis task builds on these tasks:\n\n${lines.join("\n")}`;
	}

	/** A task's thread was created: the task is active (a thread without a task gets one now). */
	started(thread: Thread, by: TaskActor, existing: Task | undefined, needsUserAck?: boolean): Task {
		const now = new Date().toISOString();
		let task: Task;
		if (existing) {
			task = this.store.updateTask(existing.id, {
				status: "active",
				startedAt: now,
				endedAt: undefined,
				...(needsUserAck !== undefined ? { needsUserAck } : {}),
			});
		} else {
			task = {
				id: thread.id,
				agentId: thread.agentId,
				title: oneLine(thread.name, "name", TASK_TITLE_MAX),
				brief: thread.task ?? "",
				status: "active",
				blockedBy: [],
				createdBy: by satisfies TaskCreatedBy,
				...this.askedBy(thread.agentId, by),
				createdAt: now,
				updatedAt: now,
				startedAt: now,
			};
			if (thread.kind) task.kind = thread.kind;
			if (needsUserAck !== undefined) task.needsUserAck = needsUserAck;
			this.store.createTask(task);
		}
		this.publish(thread.agentId, [task], []);
		if (by === "user" && existing)
			this.tellAgent(thread.agentId, [`The user started ${task.id} "${task.title}".`], true);
		return task;
	}

	/** A thread was archived: its active task is done (thread_archive is how an agent accepts work). */
	async archived(thread: Thread, by: TaskActor): Promise<void> {
		const task = this.store.getTask(thread.id);
		if (task?.status !== "active") return;
		if (by === "agent" && this.needsAck(task)) {
			// Archiving is the agent's "done", and a deliverable waits for the user.
			this.changed(thread.agentId, [this.store.updateTask(task.id, { status: "delivered" })], [], by);
			return;
		}
		const endedAt = new Date().toISOString();
		const { value: updated, ready } = await this.readyAfter(thread.agentId, () =>
			this.store.updateTask(task.id, { status: "done", endedAt, run: taskRunOf(thread, "done", endedAt) }),
		);
		this.changed(
			thread.agentId,
			[updated],
			ready,
			by,
			by === "user" ? `The user archived ${task.id} "${task.title}"; its task is done.` : undefined,
		);
	}

	/** A thread was unarchived: a task archiving finished goes back to active (cancelled stays). */
	async unarchived(thread: Thread, by: TaskActor): Promise<void> {
		const task = this.store.getTask(thread.id);
		if (task?.status !== "done") return;
		const { value: updated, ready } = await this.readyAfter(thread.agentId, () =>
			this.store.updateTask(task.id, { status: "active", endedAt: undefined, run: undefined }),
		);
		this.changed(
			thread.agentId,
			[updated],
			ready,
			by,
			by === "user" ? `The user unarchived ${task.id} "${task.title}"; its task is active again.` : undefined,
		);
	}

	/** Bring an archived thread of a task back (stopped), as `thread.unarchive` does; false when it cannot. */
	private restoreThread(task: Task): boolean {
		const thread = this.store.getThread(task.id);
		if (thread?.role !== "thread" || thread.state !== "archived") return thread !== undefined;
		// A removed worktree is not recreated: the thread stays archived.
		if (thread.worktree && !thread.worktreePending && !existsSync(thread.worktree.path)) return false;
		this.sup.updateThread(thread.id, { state: "stopped", archivedAt: undefined });
		return true;
	}

	/** `task.accept`: the user accepts a delivered task; it is done with the agent's outcome. */
	async accept(taskId: string): Promise<TaskUpdateResult> {
		const task = this.store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (task.status !== "delivered") throw invalidState(`task ${taskId} is not waiting for acceptance`);
		const thread = this.store.getThread(task.id);
		const endedAt = new Date().toISOString();
		const patch: Partial<Task> = { status: "done", endedAt };
		if (thread?.role === "thread") patch.run = taskRunOf(thread, "done", endedAt);
		const { value: updated, ready } = await this.readyAfter(task.agentId, async () => {
			const next = this.store.updateTask(task.id, patch);
			if (thread && thread.state !== "archived") {
				try {
					await this.options.archive(thread);
				} catch (error) {
					this.store.saveTask(task);
					throw invalidState(`could not archive thread ${task.id}: ${errorMessage(error)}`);
				}
			}
			return next;
		});
		this.changed(task.agentId, [updated], ready, "user", `The user accepted ${task.id} "${task.title}"; it is done.`);
		return { task: updated, ready };
	}

	/**
	 * The user's pick merged a task's branch: the task is done and its thread archived, whatever it
	 * still waited for (the pick is the acceptance). Tells nobody: the merge plugin's note does.
	 * `task` is absent when there was nothing to finish; `running`: its thread is working again, so
	 * the task stays open.
	 */
	async merged(taskId: string, outcome: string): Promise<{ task?: Task; ready: string[]; running?: true }> {
		const task = this.store.getTask(taskId);
		if (!task || (task.status !== "active" && task.status !== "delivered")) return { ready: [] };
		const thread = this.store.getThread(task.id);
		if (thread?.state === "running") return { ready: [], running: true };
		const endedAt = new Date().toISOString();
		const patch: Partial<Task> = { status: "done", endedAt };
		if (!task.outcome) patch.outcome = oneLine(outcome, "outcome", TASK_OUTCOME_MAX);
		if (thread?.role === "thread") patch.run = taskRunOf(thread, "done", endedAt);
		const { value: updated, ready } = await this.readyAfter(task.agentId, async () => {
			const next = this.store.updateTask(task.id, patch);
			if (thread && thread.state !== "archived") {
				try {
					await this.options.archive(thread);
				} catch (error) {
					this.store.saveTask(task);
					throw error;
				}
			}
			return next;
		});
		this.publish(task.agentId, [updated], ready);
		return { task: updated, ready };
	}

	/** The agent's first ready task queued for automatic start (`Task.autoStart`). */
	nextAutoStart(agentId: string): Task | undefined {
		const ready = this.readyIds(agentId);
		return this.store.listTasks({ agentId }).find((t) => t.autoStart === true && ready.has(t.id));
	}

	/** `task.requestChanges`: a delivered task goes back to active and the agent hears what to change. */
	async requestChanges(taskId: string, text: unknown): Promise<TaskUpdateResult> {
		const task = this.store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (task.status !== "delivered") throw invalidState(`task ${taskId} is not waiting for acceptance`);
		return this.back(task, checkBrief(text, "text"), "asked for changes on");
	}

	/** `task.reopen`: a done task goes back to active (pending when it never had a thread). */
	async reopen(taskId: string, text: unknown): Promise<TaskUpdateResult> {
		const task = this.store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (task.status !== "done") throw invalidState(`task ${taskId} is not done`);
		const why = typeof text === "string" && text.trim() ? text.trim() : undefined;
		return this.back(task, why, "reopened");
	}

	private async back(task: Task, text: string | undefined, verb: string): Promise<TaskUpdateResult> {
		const hasThread = this.store.getThread(task.id) !== undefined;
		const restored = hasThread && this.restoreThread(task);
		const updated = this.store.updateTask(task.id, {
			status: hasThread ? "active" : "pending",
			endedAt: undefined,
			run: undefined,
		});
		this.publish(task.agentId, [updated], []);
		const steer = restored
			? ` Steer its thread with thread_send.`
			: hasThread
				? " Its thread could not be restored: start a follow-up task."
				: "";
		this.tellAgent(
			task.agentId,
			[`The user ${verb} ${task.id} "${task.title}"${text ? `: ${text}` : "."}${steer}`],
			false,
		);
		return { task: updated, ready: [] };
	}

	/** The line a thread report gets about its task: who waits on it and how to close it. */
	reportNote(threadId: string, state: ThreadState): string | undefined {
		if (state !== "idle") return undefined;
		const task = this.store.getTask(threadId);
		if (task?.status !== "active") return undefined;
		const waiting = this.dependents(task).filter((t) => t.status === "pending");
		if (waiting.length === 0) return undefined;
		const n = waiting.length;
		return `Task ${task.id}: ${n} task${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} on it (${waiting.map((t) => t.id).join(", ")}). Mark it done with task_update once you accept the work.`;
	}
}

// ---------------------------------------------------------------- handlers

export function registerTaskHandlers(ctx: DaemonContext, tasks: Tasks): void {
	const reg = ctx.handlers;
	const store = ctx.store;

	const actor = (h: HandlerContext): TaskActor => (h.conn.role === "agent" ? "agent" : "user");

	const agentFor = (h: HandlerContext, agentId: string | undefined): Agent => {
		if (h.conn.role === "agent") {
			if (agentId !== undefined && agentId !== h.conn.agentId) throw forbidden("an agent may only touch its own tasks");
			agentId = h.conn.agentId;
		}
		if (h.conn.role === "thread") throw forbidden("threads may not touch tasks");
		if (!agentId) throw invalidParams("agentId is required");
		const agent = store.getAgent(agentId);
		if (!agent) throw notFound(`agent ${agentId}`);
		return agent;
	};

	const scopedTask = (h: HandlerContext, taskId: unknown): Task => {
		if (typeof taskId !== "string" || !taskId) throw invalidParams("taskId is required");
		const task = store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (h.conn.role === "agent" && task.agentId !== h.conn.agentId)
			throw forbidden("an agent may only touch its own tasks");
		return task;
	};

	reg.register("task.plan", (params, h) => tasks.plan(agentFor(h, params.agentId), params.tasks, actor(h)));

	reg.register("task.update", (params, h) => {
		const task = scopedTask(h, params.taskId);
		return tasks.update(agentFor(h, task.agentId), params, actor(h));
	});

	// The user's acceptance of delivered work (USER permission, see methods.ts).
	reg.register("task.accept", (params) => tasks.accept(String(params.taskId ?? "")));
	reg.register("task.requestChanges", (params) => tasks.requestChanges(String(params.taskId ?? ""), params.text));
	reg.register("task.reopen", (params) => tasks.reopen(String(params.taskId ?? ""), params.text));

	reg.register("task.list", (params, h) => {
		const agentId =
			h.conn.role === "agent" || params.agentId !== undefined ? agentFor(h, params.agentId).id : undefined;
		return { tasks: tasks.list(agentId, params.includeDone === true) };
	});

	reg.register("task.get", (params, h) => ({ task: tasks.info(scopedTask(h, params.taskId)) }));
}
