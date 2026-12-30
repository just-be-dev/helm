/**
 * HelmStore: the on-disk registry of agents, threads, digests, schedules, and reports, with
 * an in-memory cache rebuilt from the files on construction. helmd is the only writer; every
 * write is atomic. Other processes may read the files (or use helmd's API) but must not write.
 */

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { hasFormerAlias } from "../protocol/agent-names.ts";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import type {
	Agent,
	AgentAvatar,
	AgentDigest,
	Digest,
	DigestInput,
	DigestItem,
	NeedsYouRecord,
	NeedsYouSource,
	QuietThread,
	Schedule,
	Thread,
	ThreadQuiet,
	ThreadState,
	ThreadUsage,
} from "../protocol/model.ts";
import {
	AgentAvatar as AgentAvatarSchema,
	Agent as AgentSchema,
	Digest as DigestSchema,
	LAST_REPLY_MAX_CHARS,
	NEEDS_YOU_HISTORY_MAX,
	NeedsYouRecord as NeedsYouRecordSchema,
	quietShows,
	Thread as ThreadSchema,
} from "../protocol/model.ts";
import { type DecodableSchema, decodeJson } from "../protocol/schema.ts";
import { phaseLabel, type Task, type TaskCounts, Task as TaskSchema, taskPhase } from "../protocol/tasks.ts";
import {
	emptyDigest,
	normalizeDigest,
	outcomesOnly,
	renderAgentDigest,
	renderGlobalDigest,
	sortAgentDigests,
} from "./digest.ts";
import { ensureDir, isNotFound, readJson, readText, writeFileAtomic, writeJsonAtomic } from "./fs.ts";
import { LEGACY_OWN_THREAD_SUFFIX, OWN_THREAD_SUFFIX } from "./migrate-agents.ts";
import {
	type AgentPaths,
	agentPaths,
	type HelmPaths,
	taskJsonPath,
	threadJsonPath,
	threadSessionPath,
} from "./paths.ts";
import { avatarTraits } from "./avatar.ts";
import { renameLegacyProfileFields } from "./profiles.ts";
import { DRIVE_TEMPLATE_FILES, renderDriveTemplates } from "./templates.ts";

/** `needs-you-history.json`: records are checked one by one, so one bad record does not drop the rest. */
const NeedsYouHistoryFile = Schema.Struct({ records: Schema.optionalKey(Schema.Array(Schema.Unknown)) });

/** `ids.json`: the highest task and thread number the agent ever gave out. */
const IdsFile = Schema.Struct({ last: Schema.Finite });

export function emptyUsage(): ThreadUsage {
	return { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

/** Lowercase ASCII slug: letters, digits, single hyphens; at most `max` characters. */
export function slugify(text: string, max = 32): string {
	const slug = slugOrEmpty(text, max);
	return slug.length > 0 ? slug : "x";
}

/** `slugify` without the `x` stand-in: "" when the text has no letters or digits. */
export function slugOrEmpty(text: string, max = 32): string {
	return text
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, max)
		.replace(/-+$/g, "");
}

/** Agent ids are slugs of the name at most this long; an agent's id prefix after a rename too. */
export const AGENT_ID_MAX = 24;

export function truncateText(text: string, max = LAST_REPLY_MAX_CHARS): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Id of an agent's own thread (`<id>-agent`; `<id>-agent` before the agents rename). */
export function agentThreadId(agentId: string): string {
	return `${agentId}${OWN_THREAD_SUFFIX}`;
}

/** Whether `threadId` is the agent's own thread, in either spelling (append-only logs keep the old one). */
export function isAgentThreadId(threadId: string, agentId: string): boolean {
	return threadId === `${agentId}${OWN_THREAD_SUFFIX}` || threadId === `${agentId}${LEGACY_OWN_THREAD_SUFFIX}`;
}

/** The number after the last hyphen of an id (`helm-34` → 34), or 0. */
export function idNumber(id: string): number {
	const n = Number(id.slice(id.lastIndexOf("-") + 1));
	return Number.isInteger(n) ? n : 0;
}

/** The prefix of a numbered task or thread id (`telos-157` → `telos`), or undefined (`helm-agent`). */
export function numberedIdPrefix(id: string): string | undefined {
	return /^(.+)-\d+$/.exec(id)?.[1];
}

/** The task or thread id a record or session file is named after (`helm-12.json`), or undefined. */
function idOfFile(file: string): string | undefined {
	return /^(.+-\d+)\.jsonl?$/.exec(file)?.[1];
}

function listDir(path: string): string[] {
	try {
		return readdirSync(path);
	} catch (error) {
		if (isNotFound(error)) return [];
		throw error;
	}
}

function idTaken(what: "task" | "thread", id: string): HelmError {
	return new HelmError(ErrorCode.Conflict, `${what} id ${id} is already taken by another ${what}; nothing was saved`);
}

/**
 * Throw unless `next` is a new version of the stored record: the same agent and creation time. With
 * nothing loaded under the id, a file at `path` is a record that did not load; it is kept too.
 */
function checkSameRecord(
	what: "task" | "thread",
	stored: Task | Thread | undefined,
	next: Task | Thread,
	path: string,
): void {
	const same = stored ? stored.agentId === next.agentId && stored.createdAt === next.createdAt : !existsSync(path);
	if (!same) throw idTaken(what, next.id);
}

export interface StoreLoadIssue {
	path: string;
	error: string;
}

export class HelmStore {
	readonly paths: HelmPaths;
	private readonly agents = new Map<string, Agent>();
	private readonly threads = new Map<string, Thread>();
	private readonly tasks = new Map<string, Task>();
	/** Per agent, the highest task and thread number given out or found on disk; it never goes down. */
	private readonly lastIds = new Map<string, number>();
	/** Task and thread ids of deleted agents: a new agent of the same name does not use them again. */
	private readonly retiredIds = new Set<string>();
	private readonly digests = new Map<string, Digest>();
	private readonly avatars = new Map<string, AgentAvatar>();
	/** Per agent, oldest first; at most `NEEDS_YOU_HISTORY_MAX` each. */
	private readonly needsHistory = new Map<string, NeedsYouRecord[]>();
	/** Files that failed to parse during load (reported in the helmd log; never fatal). */
	readonly loadIssues: StoreLoadIssue[] = [];

	constructor(paths: HelmPaths) {
		this.paths = paths;
		ensureDir(paths.home, 0o700);
		ensureDir(paths.runDir, 0o700);
		ensureDir(paths.agentsDir);
		ensureDir(paths.dispatchSessions);
		this.load();
	}

	/** Re-read everything from disk. */
	load(): void {
		this.agents.clear();
		this.threads.clear();
		this.tasks.clear();
		this.digests.clear();
		this.needsHistory.clear();
		this.loadIssues.length = 0;
		for (const id of listDir(this.paths.agentsDir)) this.loadAgentRecords(id);
		for (const dir of listDir(this.paths.deletedDir).filter((d) => !d.startsWith(".")))
			for (const id of this.idsUnder(join(this.paths.deletedDir, dir))) this.retiredIds.add(id);
		this.backfillTasks();
	}

	/**
	 * Re-read one agent's records from disk (agent.json, digest, needs-you history, threads, tasks),
	 * after another process changed them: a state sync pulled them (handover acquire). Records of the
	 * agent that are gone on disk are dropped.
	 */
	reloadAgent(agentId: string): Agent | undefined {
		this.agents.delete(agentId);
		this.digests.delete(agentId);
		this.needsHistory.delete(agentId);
		for (const [id, thread] of this.threads) if (thread.agentId === agentId) this.threads.delete(id);
		for (const [id, task] of this.tasks) if (task.agentId === agentId) this.tasks.delete(id);
		this.loadAgentRecords(agentId);
		this.backfillTasks();
		return this.agents.get(agentId);
	}

	private loadAgentRecords(id: string): void {
		const cp = agentPaths(this.paths, id);
		const agent = this.tryLoad(AgentSchema, cp.agentJson, renameLegacyProfileFields);
		if (!agent) return;
		this.agents.set(agent.id, agent);
		const digest = this.tryLoad(DigestSchema, cp.digestJson) ?? emptyDigest(agent.createdAt);
		// Resolved needs-you items and command cards a helmd before 2026-12 moved to `done`.
		digest.done = outcomesOnly(digest.done);
		this.digests.set(agent.id, digest);
		const history = this.loadNeedsYouHistory(cp.needsYouHistory);
		if (history.length > 0) this.needsHistory.set(agent.id, history);
		for (const file of listDir(cp.threadsDir)) {
			if (!file.endsWith(".json")) continue;
			const thread = this.tryLoad(ThreadSchema, join(cp.threadsDir, file));
			if (thread) this.threads.set(thread.id, thread);
		}
		for (const file of listDir(cp.tasksDir)) {
			if (!file.endsWith(".json")) continue;
			// Tasks written before `blockedBy` existed have none.
			const task = this.tryLoad(TaskSchema, join(cp.tasksDir, file), (raw) => ({ blockedBy: [], ...raw }));
			if (task) this.tasks.set(task.id, task);
		}
		let last = Math.max(this.lastIds.get(agent.id) ?? 0, this.tryLoad(IdsFile, cp.idsJson)?.last ?? 0);
		for (const used of this.idsUnder(cp.dir)) last = Math.max(last, idNumber(used));
		this.lastIds.set(agent.id, last);
	}

	/** The task and thread ids that have a file in an agent's directory, also files that do not load. */
	private idsUnder(agentDir: string): string[] {
		return ["tasks", "threads", "sessions"].flatMap((sub) =>
			listDir(join(agentDir, sub)).flatMap((file) => idOfFile(file) ?? []),
		);
	}

	/**
	 * Every thread has a task under its id (docs/design/tasks.md "Migration"): a thread from
	 * before tasks gets one, `active` while the thread lives, `done` once it is archived (an
	 * archive did not say whether the work was finished, so it counts as done). Idempotent.
	 */
	private backfillTasks(): void {
		for (const thread of this.threads.values()) {
			if (thread.role !== "thread" || this.tasks.has(thread.id) || !this.agents.has(thread.agentId)) continue;
			const archived = thread.state === "archived";
			const task: Task = {
				id: thread.id,
				agentId: thread.agentId,
				title: thread.name,
				brief: thread.task ?? "",
				status: archived ? "done" : "active",
				blockedBy: [],
				createdBy: "migration",
				createdAt: thread.createdAt,
				updatedAt: thread.updatedAt,
				startedAt: thread.createdAt,
			};
			if (thread.kind) task.kind = thread.kind;
			if (archived) task.endedAt = thread.archivedAt ?? thread.updatedAt;
			try {
				this.createTask(task);
			} catch (error) {
				this.loadIssues.push({
					path: taskJsonPath(this.paths, task.agentId, task.id),
					error: (error as Error).message,
				});
			}
		}
	}

	/**
	 * Read a record from `path` and check it against its schema (after `prepare`, which fills in
	 * defaults of older files). Unreadable or not matching: a load issue, and `undefined`.
	 */
	private tryLoad<S extends DecodableSchema>(
		schema: S,
		path: string,
		prepare?: (raw: Record<string, unknown>) => Record<string, unknown>,
	): S["Type"] | undefined {
		let raw: Record<string, unknown> | undefined;
		try {
			raw = readJson<Record<string, unknown>>(path);
		} catch (error) {
			this.loadIssues.push({ path, error: (error as Error).message });
			return undefined;
		}
		if (raw === undefined) return undefined;
		const r = decodeJson(schema, prepare && typeof raw === "object" && raw !== null ? prepare(raw) : raw);
		if (r.ok) return r.value;
		this.loadIssues.push({ path, error: r.error });
		return undefined;
	}

	/** The needs-you history file's records; a record that does not match is a load issue and dropped. */
	private loadNeedsYouHistory(path: string): NeedsYouRecord[] {
		const file = this.tryLoad(NeedsYouHistoryFile, path);
		return (file?.records ?? []).flatMap((record, i) => {
			const r = decodeJson(NeedsYouRecordSchema, record);
			if (r.ok) return [r.value];
			this.loadIssues.push({ path: `${path} #${i}`, error: r.error });
			return [];
		});
	}

	agentPaths(agentId: string): AgentPaths {
		return agentPaths(this.paths, agentId);
	}

	// ------------------------------------------------------------ agents

	listAgents(options: { includeArchived?: boolean } = {}): Agent[] {
		return [...this.agents.values()]
			.filter((c) => options.includeArchived || c.state === "active")
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	getAgent(agentId: string): Agent | undefined {
		return this.agents.get(agentId);
	}

	/**
	 * A free slug derived from `name` (suffixes -2, -3, … on collision). An id is taken while a
	 * agent has it or its directory or worktrees directory exists: the worktrees of a deleted
	 * agent stay until removed, and a new agent with the same id would reuse their paths.
	 */
	allocateAgentId(name: string): string {
		const base = slugify(name, AGENT_ID_MAX);
		if (!this.agentIdTaken(base)) return base;
		for (let n = 2; ; n++) {
			const candidate = `${base}-${n}`;
			if (!this.agentIdTaken(candidate)) return candidate;
		}
	}

	/**
	 * See `allocateAgentId`. An id another agent's task or thread ids use as their prefix (a
	 * renamed agent's new name) is taken too: the new agent's ids would mix with them.
	 */
	agentIdTaken(agentId: string): boolean {
		const cp = this.agentPaths(agentId);
		return (
			this.agents.has(agentId) ||
			existsSync(cp.dir) ||
			existsSync(cp.worktreesDir) ||
			this.idPrefixOwners(agentId).size > 0
		);
	}

	/** The agents whose stored task or thread ids are `<prefix>-<n>`. */
	private idPrefixOwners(prefix: string): Set<string> {
		const owners = new Set<string>();
		for (const records of [this.threads.values(), this.tasks.values()])
			for (const r of records) if (numberedIdPrefix(r.id) === prefix) owners.add(r.agentId);
		return owners;
	}

	/**
	 * Create an agent's directory tree: agent.json, the Drive with its template files (only
	 * those that do not exist yet), an empty digest, threads/, sessions/.
	 */
	createAgent(agent: Agent): Agent {
		const cp = this.agentPaths(agent.id);
		for (const dir of [cp.drive, cp.skills, cp.reports, cp.handoffs, cp.threadsDir, cp.sessionsDir]) ensureDir(dir);
		const templates = renderDriveTemplates(agent);
		for (const file of DRIVE_TEMPLATE_FILES) {
			const path = join(cp.drive, file);
			if (readText(path) === undefined) writeFileAtomic(path, templates[file]);
		}
		this.saveAgent(agent);
		if (!this.digests.has(agent.id)) this.setDigest(agent.id, emptyDigest(agent.createdAt));
		return agent;
	}

	/** The agent's stored avatar (`avatar.json`), seed 0 without traits when there is none. */
	getAvatar(agentId: string): AgentAvatar {
		let avatar = this.avatars.get(agentId);
		if (!avatar) {
			avatar = this.tryLoad(AgentAvatarSchema, this.agentPaths(agentId).avatarJson) ?? { kind: "procedural", seed: 0 };
			this.avatars.set(agentId, avatar);
		}
		return avatar;
	}

	saveAvatar(agentId: string, avatar: AgentAvatar): AgentAvatar {
		writeJsonAtomic(this.agentPaths(agentId).avatarJson, avatar);
		this.avatars.set(agentId, avatar);
		return avatar;
	}

	saveAgent(agent: Agent): Agent {
		writeJsonAtomic(this.agentPaths(agent.id).agentJson, agent);
		this.agents.set(agent.id, agent);
		return agent;
	}

	/** Remove the agent's directory (Drive, threads, sessions). Worktrees are not touched. */
	deleteAgent(agentId: string): void {
		for (const records of [this.threads.values(), this.tasks.values()])
			for (const r of records) if (r.agentId === agentId && numberedIdPrefix(r.id)) this.retiredIds.add(r.id);
		this.lastIds.delete(agentId);
		rmSync(this.agentPaths(agentId).dir, { recursive: true, force: true });
		this.agents.delete(agentId);
		this.digests.delete(agentId);
		this.needsHistory.delete(agentId);
		for (const [id, thread] of this.threads) if (thread.agentId === agentId) this.threads.delete(id);
		for (const [id, task] of this.tasks) if (task.agentId === agentId) this.tasks.delete(id);
	}

	/** Find an agent by id, alias, or exact name (case-insensitive), then by a former name or alias. */
	findAgent(ref: string): Agent | undefined {
		const lower = ref.toLowerCase();
		const all = [...this.agents.values()];
		return (
			this.agents.get(ref) ??
			all.find((c) => c.id === lower || c.alias?.toLowerCase() === lower || c.name.toLowerCase() === lower) ??
			all.find((c) => hasFormerAlias(c, ref))
		);
	}

	// ------------------------------------------------------------ threads

	listThreads(
		filter: { agentId?: string; role?: Thread["role"]; states?: ThreadState[]; includeArchived?: boolean } = {},
	): Thread[] {
		return [...this.threads.values()]
			.filter(
				(t) =>
					(!filter.agentId || t.agentId === filter.agentId) &&
					(!filter.role || t.role === filter.role) &&
					(!filter.states || filter.states.includes(t.state)) &&
					(filter.includeArchived || filter.states?.includes("archived") || t.state !== "archived"),
			)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	}

	getThread(threadId: string): Thread | undefined {
		return this.threads.get(threadId);
	}

	/**
	 * The prefix of an agent's next task and thread ids: the slug of its current name (as agent
	 * ids are made), so a renamed agent's new ids carry its new name. Its id when the slug is
	 * empty or is another agent's handle: another agent's id, alias, name slug, a former alias,
	 * or the prefix of another agent's ids. Old ids keep their prefix; every lookup goes through
	 * the stored records, never through the prefix.
	 */
	idPrefixFor(agentId: string): string {
		const agent = this.agents.get(agentId);
		if (!agent) return agentId;
		const slug = slugOrEmpty(agent.name, AGENT_ID_MAX);
		if (!slug || slug === agentId) return agentId;
		const cp = this.agentPaths(slug);
		if (existsSync(cp.dir) || existsSync(cp.worktreesDir)) return agentId;
		for (const other of this.agents.values()) {
			if (other.id === agentId) continue;
			const handles = [other.id, other.alias, other.name, ...(other.formerAliases ?? [])];
			if (handles.some((h) => h !== undefined && (h.toLowerCase() === slug || slugOrEmpty(h, AGENT_ID_MAX) === slug)))
				return agentId;
		}
		for (const owner of this.idPrefixOwners(slug)) if (owner !== agentId) return agentId;
		return slug;
	}

	/**
	 * The prefixes of an agent's stored task and thread ids other than its id (`telos` for
	 * `telos-157` after a rename from plato), oldest first.
	 */
	idPrefixesOf(agentId: string): string[] {
		const first = new Map<string, number>();
		for (const records of [this.threads.values(), this.tasks.values()])
			for (const r of records) {
				if (r.agentId !== agentId) continue;
				const prefix = numberedIdPrefix(r.id);
				if (!prefix || prefix === agentId) continue;
				const n = idNumber(r.id);
				if (n < (first.get(prefix) ?? Number.POSITIVE_INFINITY)) first.set(prefix, n);
			}
		return [...first.keys()].sort((a, b) => (first.get(a) ?? 0) - (first.get(b) ?? 0));
	}

	/**
	 * Reserve the next `count` task (and thread) ids for an agent: `<prefix>-<n>` (`idPrefixFor`), n
	 * counting on from the highest number it ever gave out under any prefix, so a rename keeps one
	 * counter (plato-156, then telos-157). A task's thread gets the task's id, so they share one
	 * space. A number some other record already holds under that prefix is skipped, and so is a
	 * deleted agent's.
	 *
	 * The counter is saved (`ids.json`) before the ids are returned, so the caller may take its time
	 * to save the record (`thread.start` asks git first): no other call gets the same id, also after a
	 * restart. An id that is never used leaves a gap.
	 */
	allocateIds(agentId: string, count: number): string[] {
		const prefix = this.idPrefixFor(agentId);
		let n = this.lastIds.get(agentId) ?? 0;
		for (const records of [this.threads.values(), this.tasks.values()])
			for (const r of records) if (r.agentId === agentId && numberedIdPrefix(r.id)) n = Math.max(n, idNumber(r.id));
		const ids: string[] = [];
		while (ids.length < count) {
			const id = `${prefix}-${++n}`;
			if (!this.threads.has(id) && !this.tasks.has(id) && !this.retiredIds.has(id)) ids.push(id);
		}
		writeJsonAtomic(this.agentPaths(agentId).idsJson, { last: n });
		this.lastIds.set(agentId, n);
		return ids;
	}

	/** The next thread id: see `allocateIds`. */
	allocateThreadId(agentId: string): string {
		return this.allocateIds(agentId, 1)[0] as string;
	}

	/** Same as `allocateThreadId`: tasks and threads share the id space. */
	allocateTaskId(agentId: string): string {
		return this.allocateThreadId(agentId);
	}

	// ------------------------------------------------------------ tasks

	/** An agent's tasks (or every agent's), oldest first. */
	listTasks(filter: { agentId?: string } = {}): Task[] {
		return [...this.tasks.values()]
			.filter((t) => !filter.agentId || t.agentId === filter.agentId)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || idNumber(a.id) - idNumber(b.id));
	}

	getTask(taskId: string): Task | undefined {
		return this.tasks.get(taskId);
	}

	/** Save a new task; refused (`Conflict`) when its id is taken. */
	createTask(task: Task): Task {
		if (this.tasks.has(task.id)) throw idTaken("task", task.id);
		return this.saveTask(task);
	}

	/** Save a task. Refused (`Conflict`) when that would overwrite a different task with the same id. */
	saveTask(task: Task): Task {
		const path = taskJsonPath(this.paths, task.agentId, task.id);
		checkSameRecord("task", this.tasks.get(task.id), task, path);
		writeJsonAtomic(path, task);
		this.tasks.set(task.id, task);
		return task;
	}

	/** Shallow-merge a patch into a task (an `undefined` value removes the field), bump `updatedAt`, save. */
	updateTask(taskId: string, patch: Partial<Omit<Task, "id" | "agentId">>): Task {
		const task = this.tasks.get(taskId);
		if (!task) throw new Error(`task ${taskId} not found`);
		const next: Task = { ...task, ...patch, updatedAt: new Date().toISOString() };
		for (const key of Object.keys(next) as (keyof Task)[]) if (next[key] === undefined) delete next[key];
		return this.saveTask(next);
	}

	/** An agent's open tasks counted by phase (done and cancelled left out), or undefined when none. */
	taskCounts(agentId: string): TaskCounts | undefined {
		const counts: TaskCounts = {};
		let any = false;
		for (const task of this.tasks.values()) {
			if (task.agentId !== agentId || task.status === "done" || task.status === "cancelled") continue;
			const phase = taskPhase(task, (id) => this.tasks.get(id), this.threads.get(task.id));
			counts[phase] = (counts[phase] ?? 0) + 1;
			any = true;
		}
		return any ? counts : undefined;
	}

	/** Session file path for a thread (the directory is created; Pi creates the file). */
	sessionFileFor(agentId: string, threadId: string): string {
		ensureDir(this.agentPaths(agentId).sessionsDir);
		return threadSessionPath(this.paths, agentId, threadId);
	}

	/** Save a new thread; refused (`Conflict`) when its id is taken. */
	createThread(thread: Thread): Thread {
		if (this.threads.has(thread.id)) throw idTaken("thread", thread.id);
		return this.saveThread(thread);
	}

	/** Save a thread. Refused (`Conflict`) when that would overwrite a different thread with the same id. */
	saveThread(thread: Thread): Thread {
		const path = threadJsonPath(this.paths, thread.agentId, thread.id);
		checkSameRecord("thread", this.threads.get(thread.id), thread, path);
		writeJsonAtomic(path, thread);
		this.threads.set(thread.id, thread);
		return thread;
	}

	/** Shallow-merge a patch into a thread, bump `updatedAt`, save, and return it. */
	updateThread(threadId: string, patch: Partial<Omit<Thread, "id" | "agentId">>): Thread {
		const thread = this.threads.get(threadId);
		if (!thread) throw new Error(`thread ${threadId} not found`);
		return this.saveThread({ ...thread, ...patch, updatedAt: new Date().toISOString() });
	}

	/**
	 * Set or clear a thread's quiet state (docs/DESIGN.md "Quiet threads"). It does not touch
	 * `updatedAt`: helmd noticing the silence is not the thread's activity.
	 */
	setThreadQuiet(threadId: string, quiet: ThreadQuiet | undefined): Thread {
		const thread = this.threads.get(threadId);
		if (!thread) throw new Error(`thread ${threadId} not found`);
		const next: Thread = { ...thread };
		if (quiet) next.quiet = quiet;
		else delete next.quiet;
		return this.saveThread(next);
	}

	/**
	 * On helmd start: threads that were `running` become `interrupted`. Returns them (after the
	 * change) so the caller can publish events and tell their agents.
	 */
	markInterrupted(include: (thread: Thread) => boolean = () => true): Thread[] {
		const changed: Thread[] = [];
		for (const thread of this.threads.values()) {
			if (thread.state === "running" && include(thread))
				changed.push(this.updateThread(thread.id, { state: "interrupted" }));
		}
		return changed;
	}

	// ------------------------------------------------------------ digests

	getDigest(agentId: string): Digest {
		return this.digests.get(agentId) ?? emptyDigest();
	}

	/**
	 * Normalize and store an agent's digest; writes digest.json and DIGEST.md. `fromAgent`: the
	 * input is an agent's, so helmd-owned needs-you fields (`askedAt`, `answer`) come from the
	 * stored digest, not the input (see `normalizeDigest`); `source` is where the input was written,
	 * stamped on its new and reworded needs-you items.
	 */
	setDigest(
		agentId: string,
		input: DigestInput | Digest,
		options: { fromAgent?: boolean; source?: NeedsYouSource } = {},
	): Digest {
		const agent = this.agents.get(agentId);
		const digest = options.fromAgent
			? normalizeDigest(input, new Date().toISOString(), this.getDigest(agentId), options.source)
			: normalizeDigest(input);
		// In progress is helmd's: the agent's active tasks (docs/design/tasks.md §5).
		digest.inProgress = this.derivedInProgress(agentId);
		const cp = this.agentPaths(agentId);
		writeJsonAtomic(cp.digestJson, digest);
		writeFileAtomic(cp.digestMd, renderAgentDigest(agent?.name ?? agentId, digest, this.listTasks({ agentId })));
		this.digests.set(agentId, digest);
		return digest;
	}

	/** The digest's "In progress": one item per active task (title, phase unless running, task id). */
	derivedInProgress(agentId: string): DigestItem[] {
		return this.listTasks({ agentId })
			.filter((t) => t.status === "active")
			.map((t) => {
				const phase = taskPhase(t, (id) => this.tasks.get(id), this.threads.get(t.id));
				return {
					id: `task-${t.id}`,
					text: phase === "running" ? t.title : `${t.title} (${phaseLabel(phase)})`,
					threadId: t.id,
				};
			});
	}

	/** Re-render the agent's DIGEST.md (its heading is the name, so after a rename). */
	rewriteAgentDigestMd(agentId: string): void {
		const agent = this.agents.get(agentId);
		if (!agent) return;
		writeFileAtomic(
			this.agentPaths(agentId).digestMd,
			renderAgentDigest(agent.name, this.getDigest(agentId), this.listTasks({ agentId })),
		);
	}

	/** How an agent's needs-you items ended (`NeedsYouRecord`), oldest first. */
	needsYouHistory(agentId: string): NeedsYouRecord[] {
		return this.needsHistory.get(agentId) ?? [];
	}

	/**
	 * Append records of items that left an agent's open list; a record for an item id already
	 * there replaces it (an id re-asked and resolved again). Keeps the newest
	 * `NEEDS_YOU_HISTORY_MAX`; writes `needs-you-history.json`.
	 */
	recordNeedsYou(agentId: string, records: NeedsYouRecord[]): NeedsYouRecord[] {
		if (records.length === 0) return this.needsYouHistory(agentId);
		const ids = new Set(records.map((r) => r.itemId));
		const next = [...this.needsYouHistory(agentId).filter((r) => !ids.has(r.itemId)), ...records].slice(
			-NEEDS_YOU_HISTORY_MAX,
		);
		writeJsonAtomic(this.agentPaths(agentId).needsYouHistory, { records: next });
		this.needsHistory.set(agentId, next);
		return next;
	}

	/** Roll-up entries for active agents (or all), needs-you first. */
	agentDigests(options: { includeArchived?: boolean } = {}): AgentDigest[] {
		const entries = this.listAgents(options).map((agent) => this.agentDigest(agent));
		return sortAgentDigests(entries);
	}

	agentDigest(agent: Agent): AgentDigest {
		const threads = this.listThreads({ agentId: agent.id });
		const own = this.threads.get(agent.threadId);
		const entry: AgentDigest = {
			agentId: agent.id,
			name: agent.name,
			state: agent.state,
			digest: this.getDigest(agent.id),
			running: threads.filter((t) => t.state === "running").length,
			needsInput: threads.filter((t) => t.state === "needs_input").length,
			agentThreadState: own?.state ?? "idle",
		};
		if (agent.alias) entry.alias = agent.alias;
		const idPrefixes = this.idPrefixesOf(agent.id);
		if (idPrefixes.length > 0) entry.idPrefixes = idPrefixes;
		if (own?.state === "interrupted" && own.waitingForNetwork) entry.agentWaitingForNetwork = true;
		if (own?.state === "error" && own.error) entry.agentThreadError = own.error;
		const taskCounts = this.taskCounts(agent.id);
		if (taskCounts) entry.taskCounts = taskCounts;
		// Messages, replies and reports all touch a thread (`lastTurnAt`/`updatedAt`); a digest change touches the digest.
		const times = [
			entry.digest.updatedAt,
			...threads.flatMap((t) => [t.lastTurnAt, t.updatedAt]),
			own?.lastTurnAt,
			own?.updatedAt,
		];
		const latest = times.filter((t): t is string => !!t).reduce((a, b) => (b > a ? b : a), "");
		if (latest) entry.lastActivityAt = latest;
		const quiet = threads
			.filter((t) => t.role === "thread" && t.state !== "archived" && t.quiet && quietShows(t.quiet))
			.map((t) => {
				const q = t.quiet!;
				const out: QuietThread = { threadId: t.id, name: t.name, since: q.since };
				if (q.graduatedAt) out.graduated = true;
				return out;
			})
			.sort((a, b) => a.since.localeCompare(b.since));
		if (quiet.length > 0) entry.quietThreads = quiet;
		const avatar = this.getAvatar(agent.id);
		entry.avatar = { ...avatar, traits: avatar.traits ?? avatarTraits(agent.name, agent.purpose) };
		return entry;
	}

	/** Render and write `~/.helm/DIGEST.md`; returns the Markdown. */
	writeGlobalDigest(): string {
		const markdown = renderGlobalDigest(this.agentDigests());
		writeFileAtomic(this.paths.globalDigest, markdown);
		return markdown;
	}

	readAgentDigestMarkdown(agentId: string): string {
		const agent = this.agents.get(agentId);
		return (
			readText(this.agentPaths(agentId).digestMd) ??
			renderAgentDigest(agent?.name ?? agentId, this.getDigest(agentId), this.listTasks({ agentId }))
		);
	}

	// ------------------------------------------------------------ schedules

	getSchedules(agentId: string): Schedule[] {
		return readJson<Schedule[]>(this.agentPaths(agentId).schedules) ?? [];
	}

	saveSchedules(agentId: string, schedules: Schedule[]): void {
		writeJsonAtomic(this.agentPaths(agentId).schedules, schedules);
	}

	// ------------------------------------------------------------ reports

	/** Write a thread report into the Drive's reports/ as `<timestamp>-<thread>-<slug>.md`. */
	writeReport(agentId: string, threadId: string, title: string, body: string, now = new Date()): string {
		const stamp = now.toISOString().replace(/[:.]/g, "-");
		const path = join(this.agentPaths(agentId).reports, `${stamp}-${threadId}-${slugify(title, 40)}.md`);
		writeFileAtomic(path, `# ${title}\n\nThread: \`${threadId}\`  \nTime: ${now.toISOString()}\n\n${body.trimEnd()}\n`);
		return path;
	}

	/** Size and mtime of a file, or undefined. Convenience for status displays. */
	static fileInfo(path: string): { size: number; mtime: Date } | undefined {
		try {
			const s = statSync(path);
			return { size: s.size, mtime: s.mtime };
		} catch {
			return undefined;
		}
	}
}
