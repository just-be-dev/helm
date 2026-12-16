/**
 * Tasks (docs/design/tasks.md): plans with dependencies, starting a task as a thread under
 * its id, done on accept, the agent told what became ready, the derived "In progress", and the
 * backfill of threads from before tasks.
 */

import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { findCycle } from "../../src/daemon/supervisor/tasks.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { formatTaskList } from "../../src/protocol/tasks.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const code = (c: HelmError["code"]) => (e: HelmError) => e.code === c;

describe("findCycle", () => {
	it("finds a cycle and returns its path, or nothing", () => {
		assert.equal(
			findCycle(
				new Map([
					["a", ["b"]],
					["b", ["c"]],
					["c", []],
				]),
			),
			undefined,
		);
		const cycle = findCycle(
			new Map([
				["a", ["b"]],
				["b", ["c"]],
				["c", ["a"]],
			]),
		);
		assert.ok(cycle);
		assert.equal(cycle[0], cycle.at(-1));
		assert.deepEqual(findCycle(new Map([["a", ["a"]]])), ["a", "a"]);
	});
});

describe("supervisor: tasks", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	/** Every text an agent's Pi child got, in order. */
	let agentTexts: string[];
	/** Every first text a thread child got, by its HELM_THREAD_ID. */
	let workThreadTexts: Map<string, string[]>;

	function world(): FakePiWorld {
		return new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "agent") agentTexts.push(text);
				else {
					const id = child.options.env?.HELM_THREAD_ID ?? "?";
					workThreadTexts.set(id, [...(workThreadTexts.get(id) ?? []), text]);
				}
				return `ok`;
			},
		});
	}

	async function bootWithAgent(): Promise<Harness> {
		h = await boot(home, { world: world() });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		return h;
	}

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-tasks-"));
		agentTexts = [];
		workThreadTexts = new Map();
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("plans tasks with dependencies in one call and refuses cycles, self and unknown blockers", async () => {
		const { client } = await bootWithAgent();
		const plan = await client.request("task.plan", {
			agentId: "board",
			tasks: [
				{ key: "api", title: "API", brief: "Build the API." },
				{ key: "ui", title: "UI", brief: "Build the UI.", blockedBy: ["api"], kind: "simple" },
				{ title: "Docs", brief: "Write docs.", blockedBy: ["api", "ui"], parent: "api" },
			],
		});
		assert.deepEqual(
			plan.tasks.map((t) => t.id),
			["board-1", "board-2", "board-3"],
		);
		assert.deepEqual(plan.keys, { api: "board-1", ui: "board-2" });
		assert.deepEqual(plan.ready, ["board-1"]);
		assert.deepEqual(plan.tasks[2]?.blockedBy, ["board-1", "board-2"]);
		assert.equal(plan.tasks[2]?.parent, "board-1");
		assert.ok(readFileSync(join(home, "agents", "board", "tasks", "board-2.json"), "utf8").includes('"UI"'));

		await assert.rejects(
			client.request("task.plan", {
				agentId: "board",
				tasks: [
					{ key: "x", title: "X", brief: "x", blockedBy: ["y"] },
					{ key: "y", title: "Y", brief: "y", blockedBy: ["x"] },
				],
			}),
			code(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			client.request("task.plan", {
				agentId: "board",
				tasks: [{ key: "s", title: "S", brief: "s", blockedBy: ["s"] }],
			}),
			code(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			client.request("task.plan", { agentId: "board", tasks: [{ title: "Z", brief: "z", blockedBy: ["nope-9"] }] }),
		);
		// A cycle through an existing task, by update.
		await assert.rejects(
			client.request("task.update", { taskId: "board-1", addBlockedBy: ["board-3"] }),
			code(ErrorCode.InvalidParams),
		);
		// Nothing of the refused plans was created.
		const list = await client.request("task.list", { agentId: "board" });
		assert.equal(list.tasks.length, 3);
		assert.deepEqual(
			list.tasks.map((t) => [t.task.id, t.phase]),
			[
				["board-1", "ready"],
				["board-2", "blocked"],
				["board-3", "blocked"],
			],
		);
		assert.deepEqual(list.tasks[2]?.waitingOn, ["board-1", "board-2"]);
		const text = formatTaskList(list.tasks);
		assert.match(text, /Ready \(1\):\n {2}board-1 "API"/);
		assert.match(text, /board-3 "Docs" \(blocked; after board-1, board-2\)/);
	});

	it("starts a task as a thread under its id, makes dependents ready on done, and tells the agent", async () => {
		const harness = await bootWithAgent();
		const { client } = harness;
		await client.request("task.plan", {
			agentId: "board",
			tasks: [
				{ key: "a", title: "First", brief: "Do the first thing." },
				{ key: "b", title: "Second", brief: "Do the second thing.", blockedBy: ["a"] },
			],
		});
		const agent = await harness.child("agent", "board-agent");

		// A blocked task is refused unless forced.
		await assert.rejects(agent.request("thread.start", { taskId: "board-2" }), code(ErrorCode.InvalidState));

		const started = await agent.request("thread.start", { taskId: "board-1" });
		assert.equal(started.thread.id, "board-1");
		assert.equal(started.thread.name, "First");
		await waitFor(() => workThreadTexts.get("board-1")?.some((t) => t.includes("Do the first thing.")));
		// A second start of the same task is refused: it has its thread.
		await assert.rejects(agent.request("thread.start", { taskId: "board-1" }), code(ErrorCode.InvalidState));
		const changed = await harness.event("task.changed", (e) =>
			e.tasks.some((t) => t.id === "board-1" && t.status === "active"),
		);
		assert.equal(changed.agentId, "board");

		// In progress is derived from the active task.
		await waitFor(async () => {
			const got = await client.request("digest.get", { agentId: "board" });
			return got.agents[0]?.digest.inProgress.some((i) => i.threadId === "board-1");
		});

		// A thread_start without a task creates one, with the next id of the shared space.
		const adhoc = await agent.request("thread.start", { name: "Ad hoc", task: "Look into it." });
		assert.equal(adhoc.thread.id, "board-3");
		const adhocTask = await client.request("task.get", { taskId: "board-3" });
		assert.equal(adhocTask.task.task.status, "active");
		assert.equal(adhocTask.task.task.createdBy, "agent");

		// The user accepts board-1 (from the app): the thread is archived, board-2 is ready, and the
		// agent hears about it.
		const done = await client.request("task.update", { taskId: "board-1", status: "done", outcome: "Shipped." });
		assert.equal(done.task.status, "done");
		assert.deepEqual(done.ready, ["board-2"]);
		assert.equal((await client.request("thread.get", { threadId: "board-1" })).thread.state, "archived");
		await waitFor(() => agentTexts.some((t) => t.includes("Now ready") && t.includes("board-2")), 5000);
		await waitFor(async () => {
			const got = await client.request("digest.get", { agentId: "board" });
			return !got.agents[0]?.digest.inProgress.some((i) => i.threadId === "board-1");
		});

		// The dependent's thread gets the brief plus what its blocker produced.
		const second = await agent.request("thread.start", { taskId: "board-2" });
		assert.equal(second.thread.id, "board-2");
		await waitFor(() => workThreadTexts.get("board-2")?.some((t) => t.includes("## Depends on")));
		const brief = workThreadTexts.get("board-2")?.find((t) => t.includes("## Depends on")) ?? "";
		assert.match(brief, /- board-1 "First": done; Shipped\./);

		// Archiving is accepting: thread_archive makes the task done.
		await agent.request("thread.archive", { threadId: "board-2" });
		assert.equal((await client.request("task.get", { taskId: "board-2" })).task.task.status, "done");
	});

	it("unarchives a thread: messageable again, its task active", async () => {
		const harness = await bootWithAgent();
		const { client } = harness;
		const agent = await harness.child("agent", "board-agent");
		await agent.request("thread.start", { name: "Work", task: "Do it." });
		await agent.request("thread.archive", { threadId: "board-1" });
		await assert.rejects(client.request("thread.send", { threadId: "board-1", text: "hi" }));
		assert.equal((await client.request("task.get", { taskId: "board-1" })).task.task.status, "done");
		const { thread } = await client.request("thread.unarchive", { threadId: "board-1" });
		assert.equal(thread.state, "stopped");
		assert.equal(thread.archivedAt, undefined);
		assert.equal((await client.request("task.get", { taskId: "board-1" })).task.task.status, "active");
		await client.request("thread.send", { threadId: "board-1", text: "hi" });
	});

	it("cancels a task, reopens a never-started one, and keeps threads away from tasks", async () => {
		const harness = await bootWithAgent();
		const { client } = harness;
		await client.request("task.plan", {
			agentId: "board",
			tasks: [
				{ key: "a", title: "A", brief: "a" },
				{ title: "B", brief: "b", blockedBy: ["a"] },
			],
		});
		const cancelled = await client.request("task.update", { taskId: "board-1", status: "cancelled" });
		assert.equal(cancelled.task.status, "cancelled");
		// A cancelled blocker does not unblock.
		assert.deepEqual(cancelled.ready, []);
		const b = await client.request("task.get", { taskId: "board-2" });
		assert.equal(b.task.phase, "blocked");
		const reopened = await client.request("task.update", { taskId: "board-1", status: "pending" });
		assert.equal(reopened.task.status, "pending");
		assert.equal((await client.request("task.list", { agentId: "board" })).tasks.length, 2);
		assert.equal((await client.request("task.list", { agentId: "board", includeDone: true })).tasks.length, 2);

		const agent = await harness.child("agent", "board-agent");
		await agent.request("thread.start", { taskId: "board-1" });
		const workThread = await harness.child("thread", "board-1");
		await assert.rejects(workThread.request("task.list", {}), code(ErrorCode.Forbidden));
	});

	it("backfills a task for every thread from before tasks, under the same id", async () => {
		let harness = await bootWithAgent();
		const agent = await harness.child("agent", "board-agent");
		await agent.request("thread.start", { name: "Old live", task: "Old brief." });
		await agent.request("thread.start", { name: "Old done", task: "Done brief." });
		await agent.request("thread.archive", { threadId: "board-2" });
		await harness.close();
		h = undefined;
		// As if these threads were made before tasks existed.
		rmSync(join(home, "agents", "board", "tasks"), { recursive: true, force: true });

		harness = await boot(home, { world: world() });
		h = harness;
		const list = await harness.client.request("task.list", { agentId: "board", includeDone: true });
		const byId = new Map(list.tasks.map((t) => [t.task.id, t.task]));
		assert.equal(byId.get("board-1")?.status, "active");
		assert.equal(byId.get("board-1")?.title, "Old live");
		assert.equal(byId.get("board-1")?.brief, "Old brief.");
		assert.equal(byId.get("board-1")?.createdBy, "migration");
		assert.equal(byId.get("board-2")?.status, "done");
		// The next id continues after both.
		const plan = await harness.client.request("task.plan", {
			agentId: "board",
			tasks: [{ title: "New", brief: "n" }],
		});
		assert.equal(plan.tasks[0]?.id, "board-3");
	});
});
