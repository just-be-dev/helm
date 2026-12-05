/*
This oracle owns task handling in helmd, checked on what `task.plan`, `task.update`,
`thread.start { taskId }` and `thread.archive` answer and on the tasks `task.list` shows after each
of them. It owns `Tasks` in `src/daemon/supervisor/tasks.ts` (plan, update, the status rules,
readiness, `checkStart`, `archived`) and `taskPhase`/`waitingOn` in `src/protocol/tasks.ts`.

```ts
await plan([{ key: "a" }, { key: "b", blockedBy: ["a"] }])   // → board-1, board-2; ready [board-1]
await start("board-2")                                        // → InvalidState: blocked by board-1 (pending)
await update("board-1", { status: "done" })                   // → ready [board-2]
await update("board-1", { status: "pending" })                // → accepted (never ran); board-2 is blocked again
await start("board-1"); await archive("board-1")              // → board-1 active, then done
await update("board-1", { status: "pending" })                // → InvalidState: it already ran as a thread
```

Why may a done task be reopened only when it never ran? Because a task's thread lives under the
task's id, and one task has one thread ("One task, one thread" in docs/design/tasks.md): a task that
ran cannot run again, so reopening it would leave a pending task that can never start. The error
says to plan a follow-up instead.

The model is a plain simulation of the stored statuses: per task its status, its `blockedBy` and
whether its thread is none, live or archived. A task is *ready* when it is pending and every
blocker that exists is done; *blocked* when pending otherwise (a cancelled blocker keeps it
blocked). The model decides which requests are accepted:

- `task.plan`: refused when a blocker id does not exist, an item names its own key, or the stored
  edges plus the new ones have a cycle; otherwise every item is a new pending task, ids counted on
  from the highest.
- `task.update`: refused for an unknown task, an unknown or self `addBlockedBy`, or a cycle;
  `status: pending` is refused for a task that has (had) a thread and a no-op for a pending one;
  `done`/`cancelled` set the status and archive a live thread.
- `thread.start { taskId, force }`: refused unless the task is pending with no thread and, without
  `force`, ready.
- `thread.archive`: refused when there is no thread; archiving a live thread makes an active task
  done; archiving an archived thread changes nothing.

Laws. *Accepts*: each request is accepted exactly when the model accepts it. *Ready*: an accepted
`task.plan` or `task.update` returns `ready` = the tasks that were not ready before and are now,
in id order. *State*: after each step every task's status and `blockedBy` match the model, its
phase is `ready`/`blocked`/`done`/`cancelled` as the model derives it, and an active task's phase is
one of the thread phases. Authority: docs/design/tasks.md "1. Model" (the phase table, the state
diagram, "Only done unblocks"), the `task.update` row of "Tools" ("`addBlockedBy`/`removeBlockedBy`
(cycle-checked)"), and the doc comments of `Tasks.checkStart` ("Refused: another captain's, not
pending, already has a thread, or blocked without force") and `statusPatch`.

Histories are 1–7 requests on one captain: plans of 1–3 items whose blockers name ids `board-1`…
`board-6` (some not yet created) or keys of the same plan (forward and self references), updates
with a status and add/remove lists, starts (forced or not) and archives.

Limits: one captain, the user's connection for plans and updates and the captain's for starts and
archives (so who is told what is not checked); no titles, briefs, hints, parents or outcomes; the
active phases are not told apart (they depend on the fake child's timing).
*/

import { type Observation, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import type { HelmClient } from "../../src/client/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { tempHome } from "../helpers.ts";
import { boot } from "../supervisor/harness.ts";

const CAPTAIN = "board";
const MAX_ID = 6;
const tid = (n: number): string => `${CAPTAIN}-${n}`;

type Ref = { id: number } | { key: number };
type Op =
	| { kind: "plan"; items: Ref[][] }
	| { kind: "update"; n: number; status?: "pending" | "done" | "cancelled"; add: number[]; remove: number[] }
	| { kind: "start"; n: number; force: boolean }
	| { kind: "archive"; n: number };
type History = Op[];

// Mostly ids a plan or two has created, so a history gets past its first requests.
const idN = fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }) }, fc.integer({ min: 1, max: MAX_ID }));
const ref: fc.Arbitrary<Ref> = fc.oneof(fc.record({ id: idN }), fc.record({ key: fc.nat(2) }));
const planArb = fc.record({
	kind: fc.constant("plan" as const),
	items: fc.array(fc.array(ref, { maxLength: 1 }), { minLength: 1, maxLength: 3 }),
});
const opArb: fc.Arbitrary<Op> = fc.oneof(
	{ weight: 2, arbitrary: planArb },
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant("update" as const),
			n: idN,
			status: fc.option(fc.constantFrom("pending" as const, "done" as const, "cancelled" as const), {
				nil: undefined,
			}),
			add: fc.array(idN, { maxLength: 2 }),
			remove: fc.array(idN, { maxLength: 1 }),
		}),
	},
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("start" as const), n: idN, force: fc.boolean() }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("archive" as const), n: idN }) },
);
/** A plan first (a history without tasks only collects refusals), then up to 7 requests. */
const arbitrary: fc.Arbitrary<History> = fc.tuple(planArb, fc.array(opArb, { maxLength: 7 })).map(
	([first, rest]): History => [first, ...rest],
	(value) => {
		if (!Array.isArray(value) || value.length === 0 || value[0]?.kind !== "plan") throw new Error("not a history");
		return [value[0], value.slice(1)];
	},
);

// ---------------------------------------------------------------- the model

type Status = "pending" | "active" | "done" | "cancelled";
interface MTask {
	status: Status;
	blockedBy: string[];
	thread: "none" | "live" | "archived";
}
interface MStep {
	/** true: accepted, false: refused, undefined: either. */
	accepted: boolean | undefined;
	/** For an accepted plan or update: the ready list it must return. */
	ready?: string[];
	tasks: Array<{ id: string; status: Status; blockedBy: string[]; phase: string }>;
	/** States this step enters. */
	states: string[];
}

function hasCycle(edges: Map<string, string[]>): boolean {
	// Kahn's algorithm over the keyed ids; ids that are not keys are leaves.
	const indeg = new Map<string, number>();
	for (const k of edges.keys()) indeg.set(k, 0);
	for (const deps of edges.values()) for (const d of deps) if (indeg.has(d)) indeg.set(d, indeg.get(d)! + 1);
	const queue = [...indeg].filter(([, d]) => d === 0).map(([k]) => k);
	let seen = 0;
	while (queue.length > 0) {
		const k = queue.pop()!;
		seen++;
		for (const d of edges.get(k) ?? []) {
			if (!indeg.has(d)) continue;
			indeg.set(d, indeg.get(d)! - 1);
			if (indeg.get(d) === 0) queue.push(d);
		}
	}
	return seen < edges.size;
}

function ids(tasks: Map<string, MTask>): string[] {
	return [...tasks.keys()].sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]));
}

function waiting(tasks: Map<string, MTask>, t: MTask): boolean {
	return t.blockedBy.some((b) => tasks.has(b) && tasks.get(b)!.status !== "done");
}

function readySet(tasks: Map<string, MTask>): Set<string> {
	return new Set(ids(tasks).filter((id) => tasks.get(id)!.status === "pending" && !waiting(tasks, tasks.get(id)!)));
}

function phaseOf(tasks: Map<string, MTask>, t: MTask): string {
	if (t.status === "pending") return waiting(tasks, t) ? "blocked" : "ready";
	return t.status; // "active" stands for any thread phase
}

function snapshot(tasks: Map<string, MTask>): MStep["tasks"] {
	return ids(tasks).map((id) => {
		const t = tasks.get(id)!;
		return { id, status: t.status, blockedBy: [...t.blockedBy], phase: phaseOf(tasks, t) };
	});
}

function edgesWith(tasks: Map<string, MTask>, extra: Map<string, string[]>): Map<string, string[]> {
	const edges = new Map<string, string[]>();
	for (const [id, t] of tasks) edges.set(id, t.blockedBy);
	for (const [id, deps] of extra) edges.set(id, deps);
	return edges;
}

function model(history: History): MStep[] {
	const tasks = new Map<string, MTask>();
	const steps: MStep[] = [];
	for (const op of history) {
		const before = readySet(tasks);
		const states: string[] = [];
		let accepted: boolean | undefined = true;
		let reportsReady = false;
		if (op.kind === "plan") {
			const first = tasks.size + 1;
			const newIds = op.items.map((_, i) => tid(first + i));
			const resolved: string[][] = [];
			for (const [i, refs] of op.items.entries()) {
				const deps: string[] = [];
				for (const r of refs) {
					if ("id" in r) {
						if (!tasks.has(tid(r.id))) accepted = false;
						deps.push(tid(r.id));
					} else {
						// A key past the plan's end is no key: it is taken as an id, which does not exist.
						if (r.key >= op.items.length) {
							accepted = false;
							continue;
						}
						deps.push(newIds[r.key]!);
					}
				}
				const unique = [...new Set(deps)];
				if (unique.includes(newIds[i]!)) accepted = false;
				resolved.push(unique);
			}
			if (accepted && hasCycle(edgesWith(tasks, new Map(newIds.map((id, i) => [id, resolved[i]!]))))) {
				accepted = false;
				states.push("cycle refused");
			}
			if (accepted)
				for (const [i, id] of newIds.entries())
					tasks.set(id, { status: "pending", blockedBy: resolved[i]!, thread: "none" });
			reportsReady = true;
		} else if (op.kind === "update") {
			const id = tid(op.n);
			const t = tasks.get(id);
			const add = [...new Set(op.add.map(tid))];
			const remove = new Set(op.remove.map(tid));
			const next: MTask | undefined = t && { ...t, blockedBy: [...t.blockedBy] };
			if (!t || !next) accepted = false;
			else {
				if (add.length > 0 || remove.size > 0) {
					if (add.some((a) => !tasks.has(a)) || add.includes(id)) accepted = false;
					else {
						const blockedBy = [
							...new Set([...t.blockedBy.filter((b) => !remove.has(b)), ...add.filter((b) => !remove.has(b))]),
						];
						if (hasCycle(edgesWith(tasks, new Map([[id, blockedBy]])))) {
							accepted = false;
							states.push("cycle refused");
						} else next.blockedBy = blockedBy;
					}
				}
				if (accepted && op.status === "pending") {
					if (t.status !== "pending") {
						if (t.thread !== "none") {
							accepted = false;
							states.push("reopen refused");
						} else {
							next.status = "pending";
							states.push("reopened");
						}
					}
				} else if (accepted && op.status !== undefined && t.status !== op.status) {
					next.status = op.status;
					if (t.thread === "live") {
						next.thread = "archived";
						states.push("ended a live thread");
					}
				}
				if (accepted) tasks.set(id, next);
			}
			reportsReady = true;
		} else if (op.kind === "start") {
			const t = tasks.get(tid(op.n));
			if (t?.thread !== "none" || t.status !== "pending") accepted = false;
			else if (waiting(tasks, t) && !op.force) {
				accepted = false;
				states.push("blocked start refused");
			} else {
				if (waiting(tasks, t)) states.push("forced start");
				t.status = "active";
				t.thread = "live";
				states.push("started");
			}
		} else {
			const t = tasks.get(tid(op.n));
			if (!t || t.thread === "none") accepted = false;
			else if (t.thread === "live") {
				t.thread = "archived";
				if (t.status === "active") t.status = "done";
				states.push("archived");
			}
		}
		if (accepted === false) states.push("refused");
		const step: MStep = { accepted, tasks: snapshot(tasks), states };
		if (accepted && reportsReady) {
			step.ready = [...readySet(tasks)].filter((id) => !before.has(id));
			if (step.ready.length > 0) states.push("ready reported");
		}
		steps.push(step);
	}
	return steps;
}

// ---------------------------------------------------------------- the driver

const ACTIVE_PHASES = new Set(["running", "needs_input", "stopped", "reported", "failed"]);

interface Seen {
	outcome: string;
	ready?: string[];
	tasks: Array<{ id: string; status: string; blockedBy: string[]; phase: string }>;
}

async function run(op: Op, user: HelmClient, captain: HelmClient): Promise<string[] | undefined> {
	if (op.kind === "plan") {
		const result = await user.request("task.plan", {
			captainId: CAPTAIN,
			tasks: op.items.map((refs, i) => ({
				key: `k${i}`,
				title: `Task ${i}`,
				brief: "Do it.",
				...(refs.length > 0 ? { blockedBy: refs.map((r) => ("id" in r ? tid(r.id) : `k${r.key}`)) } : {}),
			})),
		});
		return result.ready;
	}
	if (op.kind === "update") {
		const result = await user.request("task.update", {
			taskId: tid(op.n),
			...(op.status ? { status: op.status } : {}),
			...(op.add.length > 0 ? { addBlockedBy: op.add.map(tid) } : {}),
			...(op.remove.length > 0 ? { removeBlockedBy: op.remove.map(tid) } : {}),
		});
		return result.ready;
	}
	if (op.kind === "start") {
		await captain.request("thread.start", { taskId: tid(op.n), ...(op.force ? { force: true } : {}) });
		return undefined;
	}
	await captain.request("thread.archive", { threadId: tid(op.n) });
	return undefined;
}

async function driver(history: History, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
	const { home, cleanup } = tempHome("helm-oracle-tasks-");
	const h = await boot(home, { world: new FakePiWorld({ respond: () => "ok" }) });
	try {
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		const captain = await h.child("captain", `${CAPTAIN}-captain`);
		for (const op of history) {
			const seen: Seen = { outcome: "accepted", tasks: [] };
			try {
				const ready = await run(op, h.client, captain);
				if (ready) seen.ready = ready;
			} catch (error) {
				seen.outcome = `refused: ${(error as Error).message}`;
			}
			const list = await h.client.request("task.list", { captainId: CAPTAIN, includeDone: true });
			seen.tasks = list.tasks.map((i) => ({
				id: i.task.id,
				status: i.task.status,
				blockedBy: [...i.task.blockedBy],
				// The active phases follow the fake child's timing, so the trace records only "active".
				phase: ACTIVE_PHASES.has(i.phase) ? "active" : i.phase,
			}));
			observe("step", seen);
		}
	} finally {
		await h.close();
		cleanup();
	}
}

// ---------------------------------------------------------------- the laws

// SAFETY: the driver records exactly this shape at "step".
const steps = (obs: ReadonlyArray<Observation>) =>
	obs.filter((o) => o.checkpoint === "step").map((o) => o.value as Seen);

function checkAccepts(obs: ReadonlyArray<Observation>, expected: MStep[]) {
	for (const [i, seen] of steps(obs).entries()) {
		const want = expected[i]!.accepted;
		if (want === undefined) continue;
		if ((seen.outcome === "accepted") !== want)
			return violation("step", `step ${i + 1}: ${seen.outcome}`, "accepts", {
				actual: seen.outcome,
				expected: want ? "accepted" : "refused",
			});
	}
	return pass;
}

function checkReady(obs: ReadonlyArray<Observation>, expected: MStep[]) {
	for (const [i, seen] of steps(obs).entries()) {
		const want = expected[i]!;
		if (want.ready === undefined || seen.outcome !== "accepted") continue;
		if (JSON.stringify(seen.ready ?? []) !== JSON.stringify(want.ready))
			return violation("step", `step ${i + 1}: ready ${JSON.stringify(seen.ready ?? [])}`, "ready", {
				actual: seen.ready ?? [],
				expected: want.ready,
			});
	}
	return pass;
}

function checkState(obs: ReadonlyArray<Observation>, expected: MStep[]) {
	for (const [i, seen] of steps(obs).entries()) {
		const want = expected[i]!.tasks;
		if (JSON.stringify(seen.tasks) !== JSON.stringify(want))
			return violation("step", `step ${i + 1}: the tasks differ`, "state", { actual: seen.tasks, expected: want });
	}
	return pass;
}

// ---------------------------------------------------------------- histories

const plan = (...items: Ref[][]): Op => ({ kind: "plan", items });
const update = (
	n: number,
	change: { status?: "pending" | "done" | "cancelled"; add?: number[]; remove?: number[] },
): Op => ({
	kind: "update",
	n,
	add: change.add ?? [],
	remove: change.remove ?? [],
	// The arbitrary's record always has the key (fc.option's nil), so a built op must too.
	status: change.status,
});
const start = (n: number, force = false): Op => ({ kind: "start", n, force });
const archive = (n: number): Op => ({ kind: "archive", n });

const constructed = [
	{
		name: "a chain run to the end",
		enters: ["blocked start refused", "started", "archived", "ready reported", "reopen refused"],
		build: (): History => [plan([], [{ key: 0 }]), start(2), start(1), archive(1), update(1, { status: "pending" })],
	},
	{
		name: "reopen a done blocker",
		enters: ["ready reported", "reopened"],
		build: (): History => [plan([], [{ key: 0 }]), update(1, { status: "done" }), update(1, { status: "pending" })],
	},
	{
		name: "a cancelled blocker, re-planned",
		enters: ["ready reported", "ended a live thread", "forced start"],
		build: (): History => [
			plan([], [{ key: 0 }], [{ key: 1 }]),
			start(2, true),
			update(1, { status: "cancelled" }),
			update(3, { remove: [2] }),
			update(2, { status: "cancelled" }),
		],
	},
	{
		name: "cycles refused",
		enters: ["cycle refused", "refused"],
		build: (): History => [plan([{ key: 1 }], [{ key: 0 }]), plan([], [{ key: 0 }]), update(1, { add: [2] })],
	},
];

const histories = {
	arbitrary,
	states: [
		"refused",
		"cycle refused",
		"ready reported",
		"reopened",
		"reopen refused",
		"started",
		"forced start",
		"blocked start refused",
		"archived",
		"ended a live thread",
	],
	runs: 25,
	fixedSeeds: [82],
	bases: 1,
	constructed,
};

const reached = (_plan: History, _trace: unknown, expected: MStep[]) => expected.flatMap((s) => s.states);

const mapStep = (trace: ReadonlyArray<Observation>, index: number, f: (s: Seen) => Seen) => {
	let n = -1;
	return trace.map((o) => {
		if (o.checkpoint !== "step") return o;
		n++;
		// SAFETY: as in `steps`.
		return n === index ? { ...o, value: f(o.value as Seen) } : o;
	});
};

const common = {
	histories,
	model: (h: History) => model(h),
	reached,
	driver,
	timeout: 120_000,
};

oracleProperty({
	id: "tasks-accepts",
	law: {
		statement:
			"task.plan, task.update, thread.start { taskId } and thread.archive are accepted exactly when the task model accepts them (known ids, no self or cyclic blockedBy, reopen only a task that never ran, start only a pending task without a thread that is ready or forced).",
		authority:
			'docs/design/tasks.md "1. Model" (state diagram, "One task, one thread") and "Tools" (task_update cycle-checked); Tasks.checkStart and statusPatch doc comments',
		limits: "One captain; no titles, hints, parents or outcomes.",
	},
	owns: [
		"src/daemon/supervisor/tasks.ts#Tasks.info",
		"src/daemon/supervisor/tasks.ts#Tasks.readyIds",
		"src/daemon/supervisor/tasks.ts#Tasks.checkAcyclic",
		"src/daemon/supervisor/tasks.ts#Tasks.plan",
		"src/daemon/supervisor/tasks.ts#Tasks.update",
		"src/daemon/supervisor/tasks.ts#Tasks.statusPatch",
		"src/daemon/supervisor/tasks.ts#Tasks.checkStart",
		"src/daemon/supervisor/tasks.ts#Tasks.started",
		"src/daemon/supervisor/tasks.ts#Tasks.archived",
		"src/protocol/tasks.ts#taskPhase",
		"src/protocol/tasks.ts#waitingOn",
	],
	...common,
	check: (_plan, obs, expected) => checkAccepts(obs, expected),
	calibrations: [
		{
			name: "a blocked start accepted",
			law: "accepts",
			history: { constructed: "a chain run to the end" },
			corrupt: (trace) => mapStep(trace, 1, (s) => ({ ...s, outcome: "accepted" })),
		},
	],
});

oracleProperty({
	id: "tasks-ready",
	law: {
		statement:
			"An accepted task.plan or task.update returns as ready exactly the tasks that were not ready before it and are now (pending, every existing blocker done), in id order.",
		authority:
			'docs/design/tasks.md "1. Model" (ready: every blockedBy task is done; "Only done unblocks") and "Telling the captain" (the tool result says "Now ready: …"); Tasks.readyAfter doc',
		limits: "As for the accepts law; the captain's report of the same list is not checked.",
	},
	owns: [
		"src/daemon/supervisor/tasks.ts#Tasks.info",
		"src/daemon/supervisor/tasks.ts#Tasks.readyIds",
		"src/daemon/supervisor/tasks.ts#Tasks.checkAcyclic",
		"src/daemon/supervisor/tasks.ts#Tasks.plan",
		"src/daemon/supervisor/tasks.ts#Tasks.update",
		"src/daemon/supervisor/tasks.ts#Tasks.statusPatch",
		"src/daemon/supervisor/tasks.ts#Tasks.checkStart",
		"src/daemon/supervisor/tasks.ts#Tasks.started",
		"src/daemon/supervisor/tasks.ts#Tasks.archived",
		"src/protocol/tasks.ts#taskPhase",
		"src/protocol/tasks.ts#waitingOn",
	],
	...common,
	check: (_plan, obs, expected) => checkReady(obs, expected),
	calibrations: [
		{
			name: "a dependent not reported when its blocker is done",
			law: "ready",
			history: { constructed: "reopen a done blocker" },
			corrupt: (trace) => mapStep(trace, 1, (s) => ({ ...s, ready: [] })),
		},
	],
});

oracleProperty({
	id: "tasks-state",
	law: {
		statement:
			"After every request each task's status and blockedBy match the task model, and its phase is ready/blocked (pending: by its blockers), done, cancelled, or a thread phase when active.",
		authority: 'docs/design/tasks.md "1. Model" (the phase table: blocked when some blockedBy task is not done)',
		limits: "Active phases are not told apart.",
	},
	owns: [
		"src/daemon/supervisor/tasks.ts#Tasks.info",
		"src/daemon/supervisor/tasks.ts#Tasks.readyIds",
		"src/daemon/supervisor/tasks.ts#Tasks.checkAcyclic",
		"src/daemon/supervisor/tasks.ts#Tasks.plan",
		"src/daemon/supervisor/tasks.ts#Tasks.update",
		"src/daemon/supervisor/tasks.ts#Tasks.statusPatch",
		"src/daemon/supervisor/tasks.ts#Tasks.checkStart",
		"src/daemon/supervisor/tasks.ts#Tasks.started",
		"src/daemon/supervisor/tasks.ts#Tasks.archived",
		"src/protocol/tasks.ts#taskPhase",
		"src/protocol/tasks.ts#waitingOn",
	],
	...common,
	check: (_plan, obs, expected) => checkState(obs, expected),
	calibrations: [
		{
			name: "a cancelled blocker unblocks",
			law: "state",
			history: { constructed: "a cancelled blocker, re-planned" },
			corrupt: (trace) =>
				mapStep(trace, 2, (s) => ({
					...s,
					tasks: s.tasks.map((t) => (t.id === "board-3" ? { ...t, phase: "ready" } : t)),
				})),
		},
	],
});
