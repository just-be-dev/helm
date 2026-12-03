/**
 * Tasks (docs/design/tasks.md): a captain's units of crew work, with dependencies. A task's thread
 * has the task's id; helmd stores four statuses and derives the phase (`taskPhase`).
 *
 * This module holds the rules (validation, cycle check, readiness, the captain's notes) and the
 * `task.*` handlers. `thread.start { taskId }` and `thread.archive` call into it (handlers.ts).
 */

import { mustParseModelRef } from "../../protocol/config.ts";
import { type AllowedCrewModel, checkCrewChoice, crewChoicesFor } from "../../protocol/crew-models.ts";
import { forbidden, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type { Captain, CrewKind, ModelRef, ThinkingLevel, Thread, ThreadState } from "../../protocol/model.ts";
import { CREW_KINDS, THINKING_LEVELS } from "../../protocol/model.ts";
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
import type { DaemonContext } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import type { Supervisor } from "./supervisor.ts";
import { errorMessage } from "./util.ts";
import { branchMerged } from "./worktrees.ts";

/** Who changed a task: the captain (its tool results say what became ready) or the user. */
export type TaskActor = "captain" | "user";

export interface TasksOptions {
	/** Archive a crew thread, keeping its worktree (the `thread.archive` path). */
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

function checkKind(value: unknown, name: string): CrewKind {
	if (typeof value !== "string" || !CREW_KINDS.includes(value as CrewKind))
		throw invalidParams(`${name} must be one of ${CREW_KINDS.join(", ")}`);
	return value as CrewKind;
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
 * Check a task's model and thinking against the captain's allowlist. The thinking cap applies to
 * the task's model, else to the model of its kind (coding by default).
 */
function checkTaskEffort(
	choices: readonly AllowedCrewModel[],
	captain: Captain,
	task: Pick<Task, "kind" | "model" | "thinking">,
	where: string,
): void {
	if (task.model === undefined && task.thinking === undefined) return;
	const model = task.model ?? captain.crewModels[task.kind ?? "coding"];
	try {
		checkCrewChoice(choices, model, task.thinking, `${where}model`);
	} catch (error) {
		throw invalidParams((error as Error).message);
	}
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

export class Tasks {
	private readonly ctx: DaemonContext;
	private readonly sup: Supervisor;
	private readonly options: TasksOptions;

	constructor(ctx: DaemonContext, sup: Supervisor, options: TasksOptions) {
		this.ctx = ctx;
		this.sup = sup;
		this.options = options;
		sup.taskReportNote = (threadId, state) => this.reportNote(threadId, state);
	}

	private get store() {
		return this.ctx.store;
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
		if (thread && thread.role === "crew") {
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
		return this.store.listTasks({ captainId: task.captainId }).filter((t) => t.blockedBy.includes(task.id));
	}

	list(captainId: string | undefined, includeDone: boolean): TaskInfo[] {
		const captains = captainId ? [captainId] : this.store.listCaptains().map((c) => c.id);
		return captains.flatMap((id) =>
			this.store
				.listTasks({ captainId: id })
				.filter((t) => includeDone || (t.status !== "done" && t.status !== "cancelled"))
				.map((t) => this.info(t)),
		);
	}

	/** Ids of a captain's pending tasks with nothing to wait on. */
	private readyIds(captainId: string): Set<string> {
		return new Set(
			this.store
				.listTasks({ captainId })
				.filter((t) => t.status === "pending" && waitingOn(t, this.lookup).length === 0)
				.map((t) => t.id),
		);
	}

	/** Run `change`, then return the tasks it made ready (in creation order). */
	private async readyAfter<T>(captainId: string, change: () => Promise<T> | T): Promise<{ value: T; ready: string[] }> {
		const before = this.readyIds(captainId);
		const value = await change();
		const ready = [...this.readyIds(captainId)].filter((id) => !before.has(id));
		return { value, ready };
	}

	// ------------------------------------------------------------ validation

	private ownTask(captain: Captain, id: string, where: string): Task {
		const task = this.store.getTask(id);
		if (!task) throw notFound(`task ${id} (${where})`);
		if (task.captainId !== captain.id) throw invalidParams(`${where}: task ${id} belongs to another captain`);
		return task;
	}

	/** Throw when the captain's tasks plus `extra` edges (task → blockers) have a cycle. */
	private checkAcyclic(captainId: string, extra: ReadonlyMap<string, readonly string[]>): void {
		const edges = new Map<string, readonly string[]>();
		for (const t of this.store.listTasks({ captainId })) edges.set(t.id, t.blockedBy);
		for (const [id, deps] of extra) edges.set(id, deps);
		const cycle = findCycle(edges);
		if (cycle) throw invalidParams(`dependency cycle: ${cycle.join(" → ")}`);
	}

	// ------------------------------------------------------------ changes

	private publish(captainId: string, tasks: Task[], ready: string[]): void {
		if (tasks.length === 0) return;
		this.ctx.publish({ type: "task.changed", captainId, tasks, ...(ready.length > 0 ? { ready } : {}) });
	}

	/** Tell the captain (as a batched `[helm] Tasks` report) about a change it did not make. */
	private tellCaptain(captainId: string, lines: string[]): void {
		const captain = this.store.getCaptain(captainId);
		if (!captain || captain.state === "archived" || lines.length === 0) return;
		this.sup.addReport(captainId, {
			kind: "tasks",
			threadId: captain.threadId,
			name: "tasks",
			state: "idle",
			text: lines.join("\n"),
			time: new Date().toISOString(),
		});
	}

	private readyLines(ready: string[]): string[] {
		if (ready.length === 0) return [];
		const list = ready.map((id) => `${id} "${this.store.getTask(id)?.title ?? id}"`).join(", ");
		return [`Now ready: ${list}. Start them with crew_start taskId when you choose.`];
	}

	/** After a change by `by`: publish it, and tell the captain what became ready unless it made the change. */
	private changed(captainId: string, tasks: Task[], ready: string[], by: TaskActor, note?: string): void {
		this.publish(captainId, tasks, ready);
		if (by === "captain") return;
		this.tellCaptain(captainId, [...(note ? [note] : []), ...this.readyLines(ready)]);
	}

	/** `task.plan`: validate the whole plan (ids, keys, cycles), then write every task. */
	async plan(captain: Captain, items: TaskPlanItem[], by: TaskActor): Promise<TaskPlanResult> {
		if (captain.state === "archived") throw invalidState(`captain ${captain.id} is archived`);
		if (!Array.isArray(items) || items.length === 0) throw invalidParams("tasks must be a non-empty list");
		if (items.length > TASK_PLAN_MAX) throw invalidParams(`at most ${TASK_PLAN_MAX} tasks per plan`);
		// Ids first, so keys resolve. allocateTaskId looks at stored tasks, so count on from it.
		const first = Number(this.store.allocateTaskId(captain.id).slice(captain.id.length + 1));
		const keys: Record<string, string> = {};
		items.forEach((item, i) => {
			if (typeof item !== "object" || item === null) throw invalidParams(`tasks[${i}] must be an object`);
			if (item.key === undefined) return;
			if (typeof item.key !== "string" || !item.key.trim()) throw invalidParams(`tasks[${i}].key must be a string`);
			if (keys[item.key] !== undefined) throw invalidParams(`tasks[${i}].key "${item.key}" is used twice`);
			keys[item.key] = `${captain.id}-${first + i}`;
		});
		const resolve = (ref: string, where: string): string => {
			const id = keys[ref] ?? ref;
			if (keys[ref] === undefined) this.ownTask(captain, id, where);
			return id;
		};
		const now = new Date().toISOString();
		const choices = crewChoicesFor(captain, this.ctx.config());
		const tasks: Task[] = items.map((item, i) => {
			const id = `${captain.id}-${first + i}`;
			const task: Task = {
				id,
				captainId: captain.id,
				title: oneLine(item.title, `tasks[${i}].title`, TASK_TITLE_MAX),
				brief: checkBrief(item.brief, `tasks[${i}].brief`),
				status: "pending",
				blockedBy: checkIdList(item.blockedBy, `tasks[${i}].blockedBy`).map((ref) =>
					resolve(ref, `tasks[${i}].blockedBy`),
				),
				createdBy: by,
				createdAt: now,
				updatedAt: now,
			};
			if (task.blockedBy.includes(id)) throw invalidParams(`tasks[${i}] cannot depend on itself`);
			if (item.kind !== undefined) task.kind = checkKind(item.kind, `tasks[${i}].kind`);
			if (item.model !== undefined) task.model = checkTaskModel(item.model, `tasks[${i}].model`);
			if (item.thinking !== undefined) task.thinking = checkTaskThinking(item.thinking, `tasks[${i}].thinking`);
			checkTaskEffort(choices, captain, task, `tasks[${i}]: `);
			if (item.parent !== undefined) {
				if (typeof item.parent !== "string") throw invalidParams(`tasks[${i}].parent must be a task id or key`);
				task.parent = resolve(item.parent, `tasks[${i}].parent`);
				if (task.parent === id) throw invalidParams(`tasks[${i}] cannot be its own parent`);
			}
			return task;
		});
		this.checkAcyclic(captain.id, new Map(tasks.map((t) => [t.id, t.blockedBy])));
		const { ready } = await this.readyAfter(captain.id, () => {
			for (const task of tasks) this.store.saveTask(task);
		});
		this.changed(captain.id, tasks, ready, by === "captain" ? "captain" : "user");
		return { tasks, ready, keys };
	}

	/** `task.update`: edit fields and dependencies, or set the status (done, cancelled, pending). */
	async update(captain: Captain, params: TaskUpdateParams, by: TaskActor): Promise<TaskUpdateResult> {
		const task = this.ownTask(captain, String(params.taskId ?? ""), "taskId");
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
			checkTaskEffort(crewChoicesFor(captain, this.ctx.config()), captain, { ...task, ...patch }, "");
		if (params.parent !== undefined) {
			if (params.parent === null) patch.parent = undefined;
			else {
				const parent = this.ownTask(captain, String(params.parent), "parent");
				if (parent.id === task.id) throw invalidParams("a task cannot be its own parent");
				patch.parent = parent.id;
			}
		}
		if (params.outcome !== undefined) patch.outcome = oneLine(params.outcome, "outcome", TASK_OUTCOME_MAX);
		const add = checkIdList(params.addBlockedBy, "addBlockedBy");
		const remove = new Set(checkIdList(params.removeBlockedBy, "removeBlockedBy"));
		if (add.length > 0 || remove.size > 0) {
			for (const id of add) this.ownTask(captain, id, "addBlockedBy");
			if (add.includes(task.id)) throw invalidParams("a task cannot depend on itself");
			const blockedBy = [...task.blockedBy.filter((id) => !remove.has(id)), ...add.filter((id) => !remove.has(id))];
			patch.blockedBy = [...new Set(blockedBy)];
			this.checkAcyclic(captain.id, new Map([[task.id, patch.blockedBy]]));
		}
		let note: string | undefined;
		if (params.status !== undefined) {
			if (!TASK_STATUSES.includes(params.status) || params.status === "active")
				throw invalidParams("status must be done, cancelled or pending");
			note = this.statusPatch(task, params.status, patch, by);
		}
		const thread = this.store.getThread(task.id);
		const archive = (patch.status === "done" || patch.status === "cancelled") && thread && thread.state !== "archived";
		const { value: updated, ready } = await this.readyAfter(captain.id, async () => {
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
		this.changed(captain.id, [updated], ready, by, note);
		return { task: updated, ready };
	}

	/** Fill `patch` for a status change; returns a note for the captain when the user made it. */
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
		patch.status = status;
		patch.endedAt = now;
		if (thread?.role === "crew" && status !== "active") patch.run = taskRunOf(thread, status, now);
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
	 * captain's, not pending, already has a thread, or blocked without `force`.
	 */
	checkStart(captain: Captain, taskId: string, force: boolean): Task {
		const task = this.store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (task.captainId !== captain.id) throw forbidden(`task ${taskId} belongs to another captain`);
		if (this.store.getThread(taskId) || task.status === "active")
			throw invalidState(`task ${taskId} already has a thread; talk to it with crew_send`);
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
	started(thread: Thread, by: TaskActor, existing: Task | undefined): Task {
		const now = new Date().toISOString();
		let task: Task;
		if (existing) {
			task = this.store.updateTask(existing.id, { status: "active", startedAt: now, endedAt: undefined });
		} else {
			task = {
				id: thread.id,
				captainId: thread.captainId,
				title: oneLine(thread.name, "name", TASK_TITLE_MAX),
				brief: thread.task ?? "",
				status: "active",
				blockedBy: [],
				createdBy: by satisfies TaskCreatedBy,
				createdAt: now,
				updatedAt: now,
				startedAt: now,
			};
			if (thread.kind) task.kind = thread.kind;
			this.store.saveTask(task);
		}
		this.publish(thread.captainId, [task], []);
		if (by === "user" && existing) this.tellCaptain(thread.captainId, [`The user started ${task.id} "${task.title}".`]);
		return task;
	}

	/** A crew thread was archived: its active task is done (crew_archive is how a captain accepts work). */
	async archived(thread: Thread, by: TaskActor): Promise<void> {
		const task = this.store.getTask(thread.id);
		if (task?.status !== "active") return;
		const endedAt = new Date().toISOString();
		const { value: updated, ready } = await this.readyAfter(thread.captainId, () =>
			this.store.updateTask(task.id, { status: "done", endedAt, run: taskRunOf(thread, "done", endedAt) }),
		);
		this.changed(
			thread.captainId,
			[updated],
			ready,
			by,
			by === "user" ? `The user archived ${task.id} "${task.title}"; its task is done.` : undefined,
		);
	}

	/** The line a crew report gets about its task: who waits on it and how to close it. */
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

	const actor = (h: HandlerContext): TaskActor => (h.conn.role === "captain" ? "captain" : "user");

	const captainFor = (h: HandlerContext, captainId: string | undefined): Captain => {
		if (h.conn.role === "captain") {
			if (captainId !== undefined && captainId !== h.conn.captainId)
				throw forbidden("a captain may only touch its own tasks");
			captainId = h.conn.captainId;
		}
		if (h.conn.role === "crew") throw forbidden("crew threads may not touch tasks");
		if (!captainId) throw invalidParams("captainId is required");
		const captain = store.getCaptain(captainId);
		if (!captain) throw notFound(`captain ${captainId}`);
		return captain;
	};

	const scopedTask = (h: HandlerContext, taskId: unknown): Task => {
		if (typeof taskId !== "string" || !taskId) throw invalidParams("taskId is required");
		const task = store.getTask(taskId);
		if (!task) throw notFound(`task ${taskId}`);
		if (h.conn.role === "captain" && task.captainId !== h.conn.captainId)
			throw forbidden("a captain may only touch its own tasks");
		return task;
	};

	reg.register("task.plan", (params, h) => tasks.plan(captainFor(h, params.captainId), params.tasks, actor(h)));

	reg.register("task.update", (params, h) => {
		const task = scopedTask(h, params.taskId);
		return tasks.update(captainFor(h, task.captainId), params, actor(h));
	});

	reg.register("task.list", (params, h) => {
		const captainId =
			h.conn.role === "captain" || params.captainId !== undefined ? captainFor(h, params.captainId).id : undefined;
		return { tasks: tasks.list(captainId, params.includeDone === true) };
	});

	reg.register("task.get", (params, h) => ({ task: tasks.info(scopedTask(h, params.taskId)) }));
}
