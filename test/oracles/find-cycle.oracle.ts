/*
This oracle owns `findCycle`'s promise, checked on what `findCycle(edges)` returns for a task
dependency graph: a cycle exactly when the graph has one, and then a real one. It owns
`src/daemon/supervisor/tasks.ts#findCycle`, which `task.plan` and `task.update` use to refuse a
plan whose `blockedBy` edges loop.

```ts
findCycle(new Map([["a", ["b"]], ["b", []]]))                  // → undefined
findCycle(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["b"]]])) // → ["b", "c", "b"]
findCycle(new Map([["a", ["a"]]]))                             // → ["a", "a"]
```

Why does `a → b → c → b` report `b → c → b` and not `a → b → c → b`? Because `a` is only on the way
into the loop: the depth-first search keeps an open path, and the cycle is the part of that path
from the first repeated id, not the path from where the search started. A blocker id that is not
a key of the map (a task of another plan, or one already written) has no edges of its own: it is a
leaf, never part of a loop.

Two laws. *Decides*: for every graph, `findCycle` returns undefined exactly when no task can
reach itself by following `blockedBy` edges (a self-edge counts). A miss lets helmd store a
dependency loop whose tasks never become ready; a false alarm refuses a valid plan. *Witness*: for
every graph with a cycle, the result is a path of at least two ids that starts and ends with the
same id, and every step of it is an edge of the graph, so the error message `dependency cycle:
b → c → b` names a loop the user can find in the plan. Authority: the function's doc comment
("A cycle in a dependency graph … as a path that starts and ends with the same id, or
undefined") and DESIGN.md "Supervisor" (tasks with `blockedBy`; `task.plan` refuses cycles).

The model is a transitive closure over the same edges, computed by repeated relaxation instead
of a search, so it shares no code or traversal order with production. Histories are small graphs
(1 to 6 keyed tasks, ids `t0`… in key order, edges may name two ids that are not keys);
constructed histories pin a self-loop, a loop behind an acyclic prefix, and a long acyclic chain.
The driver records the returned value; the check compares the verdict with the model's and walks
the returned path over the plan's edges.

Limits: the witness law does not require the shortest cycle or the first one in key order, and
does not require the path's inner ids to be distinct; the error message is the only consumer and
neither promise is documented.
*/

import { type Calibration, differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import { findCycle } from "../../src/daemon/supervisor/tasks.ts";

/** A generated graph: `n` keyed tasks, and edges as (from, to) indices; `to` may be ≥ n (not a key). */
interface History {
	n: number;
	edges: Array<[number, number]>;
}
/** The graph as production receives it, keys in order. */
type Plan = Map<string, string[]>;

const MAX_KEYED = 6;
const MAX_ID = MAX_KEYED + 2;
const id = (i: number): string => `t${i}`;

// Every history is legal: an edge's source is taken modulo `n`, so no filter narrows the grammar.
const arbitrary = fc.record({
	n: fc.integer({ min: 1, max: MAX_KEYED }),
	edges: fc.array(fc.tuple(fc.nat(MAX_ID - 1), fc.nat(MAX_ID - 1)), { maxLength: 14 }),
});

function resolve(h: History): Plan {
	const plan: Plan = new Map();
	for (let i = 0; i < h.n; i++) plan.set(id(i), []);
	for (const [from, to] of h.edges) plan.get(id(from % h.n))!.push(id(to));
	return plan;
}

/** Ids reachable from each id in one or more steps, by relaxation to a fixed point. */
function closure(plan: Plan): Map<string, Set<string>> {
	const reach = new Map<string, Set<string>>();
	for (const [from, tos] of plan) reach.set(from, new Set(tos));
	for (let changed = true; changed; ) {
		changed = false;
		for (const set of reach.values()) {
			for (const mid of [...set]) {
				for (const next of reach.get(mid) ?? []) {
					if (!set.has(next)) {
						set.add(next);
						changed = true;
					}
				}
			}
		}
	}
	return reach;
}

interface Expected {
	cyclic: boolean;
	selfLoop: boolean;
	/** Some loop does not contain the first key, although the first key reaches it. */
	loopBehindPrefix: boolean;
}

function model(plan: Plan): Expected {
	const reach = closure(plan);
	const onLoop = [...plan.keys()].filter((k) => reach.get(k)!.has(k));
	const first = id(0);
	return {
		cyclic: onLoop.length > 0,
		selfLoop: [...plan].some(([k, tos]) => tos.includes(k)),
		loopBehindPrefix: !reach.get(first)!.has(first) && onLoop.some((k) => reach.get(first)!.has(k)),
	};
}

function reached(_plan: Plan, _trace: unknown, e: Expected): string[] {
	const states = [e.cyclic ? "cyclic" : "acyclic"];
	if (e.selfLoop) states.push("self-loop");
	if (e.loopBehindPrefix) states.push("loop-behind-prefix");
	return states;
}

function driver(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
	try {
		observe("result", findCycle(plan) ?? null);
	} catch (error) {
		observe("result", { threw: String(error) });
	}
}

function resultOf(observations: ReadonlyArray<{ checkpoint: string; value: unknown }>): unknown {
	return observations.find((o) => o.checkpoint === "result")?.value;
}

const checkDecides = (_plan: Plan, observations: ReadonlyArray<{ checkpoint: string; value: unknown }>, e: Expected) =>
	differs("result", "decides", Array.isArray(resultOf(observations)), e.cyclic, "cycle found ≠ graph has a cycle") ??
	pass;

function checkWitness(plan: Plan, observations: ReadonlyArray<{ checkpoint: string; value: unknown }>) {
	const path = resultOf(observations);
	if (!Array.isArray(path)) return pass; // the decides law judges a missing cycle
	if (path.length < 2 || path[0] !== path[path.length - 1])
		return violation("result", "the path does not start and end with the same id", "witness", {
			actual: path,
			expected: "a closed path",
		});
	for (let i = 0; i + 1 < path.length; i++) {
		if (!(plan.get(path[i]) ?? []).includes(path[i + 1]))
			return violation("result", `${path[i]} → ${path[i + 1]} is not an edge`, "witness", {
				actual: path,
				expected: "a path along blockedBy edges",
			});
	}
	return pass;
}

const constructed = [
	{ name: "self-loop", enters: ["cyclic", "self-loop"], build: (h: History): History => ({ ...h, edges: [[0, 0]] }) },
	{
		name: "loop behind a prefix",
		enters: ["cyclic", "loop-behind-prefix"],
		build: (): History => ({
			n: 3,
			edges: [
				[0, 1],
				[1, 2],
				[2, 1],
			],
		}),
	},
	{
		name: "three-cycle",
		enters: ["cyclic"],
		build: (): History => ({
			n: 3,
			edges: [
				[0, 1],
				[1, 2],
				[2, 0],
			],
		}),
	},
	{
		name: "acyclic chain to unkeyed ids",
		enters: ["acyclic"],
		build: (): History => ({
			n: 6,
			edges: [
				[0, 1],
				[1, 2],
				[2, 3],
				[3, 4],
				[4, 5],
				[5, 6],
				[0, 7],
				[2, 5],
			],
		}),
	},
];

const histories = {
	arbitrary,
	states: ["cyclic", "acyclic", "self-loop", "loop-behind-prefix"],
	runs: 200,
	fixedSeeds: [61],
	constructed,
};

const decidesCalibrations: Array<Calibration<History, Plan>> = [
	{
		name: "a missed cycle",
		law: "decides",
		history: { constructed: "loop behind a prefix" },
		corrupt: (trace) => trace.map((o) => (o.checkpoint === "result" ? { ...o, value: null } : o)),
	},
	{
		name: "a false alarm",
		law: "decides",
		history: { constructed: "acyclic chain to unkeyed ids" },
		corrupt: (trace) => trace.map((o) => (o.checkpoint === "result" ? { ...o, value: ["t0", "t0"] } : o)),
	},
];

oracleProperty({
	id: "find-cycle-decides",
	law: {
		statement:
			"For every dependency graph, findCycle returns undefined exactly when no task reaches itself along blockedBy edges.",
		authority:
			'src/daemon/supervisor/tasks.ts findCycle doc ("A cycle in a dependency graph … or undefined"); DESIGN.md "Supervisor" (task.plan refuses cycles)',
		limits: "Graphs of at most 6 keyed tasks and 14 edges; ids not in the map are leaves.",
	},
	owns: ["src/daemon/supervisor/tasks.ts#findCycle"],
	histories,
	resolve,
	model: (plan) => model(plan),
	reached,
	driver,
	check: checkDecides,
	calibrations: decidesCalibrations,
});

oracleProperty({
	id: "find-cycle-witness",
	law: {
		statement:
			"For every graph with a cycle, findCycle returns a path of two or more ids that starts and ends with the same id, each step an edge.",
		authority:
			'src/daemon/supervisor/tasks.ts findCycle doc ("as a path that starts and ends with the same id"); the task.plan error message prints it',
		limits: "Not the shortest or first cycle; inner ids need not be distinct.",
	},
	owns: ["src/daemon/supervisor/tasks.ts#findCycle"],
	histories,
	resolve,
	model: (plan) => model(plan),
	reached,
	driver,
	check: (plan, observations) => checkWitness(plan, observations),
	calibrations: [
		{
			name: "the cycle reversed",
			law: "witness",
			history: { constructed: "three-cycle" },
			corrupt: (trace) =>
				trace.map((o) =>
					o.checkpoint === "result" && Array.isArray(o.value) ? { ...o, value: [...o.value].reverse() } : o,
				),
		},
		{
			name: "the search prefix kept",
			law: "witness",
			history: { constructed: "loop behind a prefix" },
			corrupt: (trace) => trace.map((o) => (o.checkpoint === "result" ? { ...o, value: ["t0", "t1", "t2", "t1"] } : o)),
		},
	],
});
