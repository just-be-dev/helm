/**
 * The wake window: an idle agent's `[helm]` notifications wait for more and go out as one turn;
 * the user's messages and threads' questions or failures do not wait; no-action notes wake nothing;
 * a restart neither loses nor doubles what the window held.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChildOptions } from "../../src/pi-child/types.ts";
import { advanceUntil, sleep, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const WINDOW = { wakeWindowMs: 60_000, wakeWindowMaxMs: 120_000, commandTimeoutMs: 200, stopTimeoutMs: 100 };

describe("supervisor: wake window", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-ww-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	const agentTurns = (world: FakePiWorld): string[] =>
		world
			.history(join(home, "agents", "board", "sessions", "board-agent.jsonl"))
			.filter((m) => m.role === "user")
			.map((m) => m.text);

	async function start(world: FakePiWorld, clock: ManualClock): Promise<Harness> {
		h = await boot(home, { world, clock, plugin: WINDOW });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		return h;
	}

	/** Start a thread and wait until its turn's report reached the agent's pending reports. */
	async function finishThread(h: Harness, name: string, reports: number): Promise<void> {
		await h.client.request("thread.start", { agentId: "board", name, task: `do ${name}` });
		await waitFor(() => h.supervisor.pendingFor("board-agent").reports.length >= reports);
	}

	it("coalesces a burst of reports into one agent turn when the window closes", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `done: ${text.slice(0, 20)}` });
		const clock = new ManualClock();
		const h = await start(world, clock);
		const before = agentTurns(world).length;

		await finishThread(h, "A", 1);
		await finishThread(h, "B", 2);
		await clock.advance(50_000); // quiet for 50 s: still inside the window
		await sleep(20);
		await finishThread(h, "C", 3); // extends the window (capped at 120 s from the first)
		assert.equal(agentTurns(world).length, before, "no agent turn inside the window");
		assert.equal(h.supervisor.thread("board-agent").state, "idle");

		await advanceUntil(clock, () => agentTurns(world).length > before, 1000, 200);
		await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
		const turns = agentTurns(world).slice(before);
		assert.equal(turns.length, 1, JSON.stringify(turns));
		assert.match(turns[0] ?? "", /Thread reports \(3, batched\)/);
		for (const name of ["A", "B", "C"]) assert.match(turns[0] ?? "", new RegExp(`## ${name} \\(`));
		assert.equal(h.supervisor.pendingFor("board-agent").reports.length, 0);
	});

	it("the window is capped from its first notification", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `done: ${text.slice(0, 20)}` });
		const clock = new ManualClock();
		const h = await start(world, clock);
		const before = agentTurns(world).length;
		const t0 = clock.now();
		await finishThread(h, "A", 1);
		for (const [i, name] of ["B", "C"].entries()) {
			await clock.advance(50_000);
			await sleep(20);
			await finishThread(h, name, i + 2);
		}
		// 100 s in, C arrived: quiet would run to 160 s, the cap closes it at 120 s.
		await advanceUntil(clock, () => agentTurns(world).length > before, 1000, 200);
		assert.ok(clock.now() - t0 <= 121_000, `woke at ${clock.now() - t0} ms`);
		assert.equal(agentTurns(world).slice(before).length, 1);
	});

	it("a user message is not delayed and takes the held reports along", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `done: ${text.slice(0, 20)}` });
		const clock = new ManualClock();
		const h = await start(world, clock);
		const before = agentTurns(world).length;
		await finishThread(h, "A", 1);
		const sent = await h.client.request("agent.send", { agentId: "board", text: "status please" });
		assert.equal(sent.delivery, "started");
		await waitFor(() => agentTurns(world).length > before);
		const turns = agentTurns(world).slice(before);
		assert.equal(turns.length, 1);
		assert.match(turns[0] ?? "", /status please/);
		assert.match(turns[0] ?? "", /## A \(/);
		// Nothing is left for the window to deliver later.
		await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
		await clock.advance(130_000);
		await sleep(50);
		assert.equal(agentTurns(world).length, before + 1);
	});

	it("a thread's question goes at once, with what the window held", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `done: ${text.slice(0, 20)}` });
		const clock = new ManualClock();
		const h = await start(world, clock);
		const before = agentTurns(world).length;
		await finishThread(h, "A", 1);
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		await h.supervisor.ask("board-1", "Which database?");
		await waitFor(() => agentTurns(world).length > before);
		const turns = agentTurns(world).slice(before);
		assert.equal(turns.length, 1);
		assert.match(turns[0] ?? "", /Which database\?/);
		assert.match(turns[0] ?? "", /finished its turn/);
	});

	it("a failed thread goes at once", async () => {
		const world = new FakePiWorld({
			respond: ({ text }) => `done: ${text.slice(0, 20)}`,
			failStart: (o: PiChildOptions) => (o.env?.HELM_THREAD_ID === "board-1" ? "spawn pi ENOENT" : undefined),
		});
		const clock = new ManualClock();
		const h = await start(world, clock);
		const before = agentTurns(world).length;
		await assert.rejects(h.client.request("thread.start", { agentId: "board", name: "A", task: "t" }));
		await waitFor(() => agentTurns(world).length > before);
		assert.match(agentTurns(world).at(-1) ?? "", /ENOENT/);
	});

	it("a task change the user made in the app wakes nothing and rides along with the next turn", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `done: ${text.slice(0, 20)}` });
		const clock = new ManualClock();
		const h = await start(world, clock);
		const agent = await h.child("agent", "board-agent");
		const plan = await agent.request("task.plan", { tasks: [{ title: "Later", brief: "b" }] });
		const taskId = plan.tasks[0]?.id ?? "";
		const before = agentTurns(world).length;
		await h.client.request("task.update", { taskId, status: "cancelled" });
		await waitFor(() => h.supervisor.pendingFor("board-agent").reports.length === 1);
		assert.equal(h.supervisor.pendingFor("board-agent").reports[0]?.quiet, true);
		await clock.advance(200_000);
		await sleep(50);
		assert.equal(agentTurns(world).length, before, "the cancel woke the agent");
		assert.equal(h.supervisor.thread("board-agent").state, "idle");

		await h.client.request("agent.send", { agentId: "board", text: "next" });
		await waitFor(() => agentTurns(world).length > before);
		const turn = agentTurns(world).at(-1) ?? "";
		assert.match(turn, /## Task changes/);
		assert.match(turn, /cancel/i);
	});

	it("held reports survive a restart and are delivered once", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `done: ${text.slice(0, 20)}` });
		const h1 = await start(world, new ManualClock());
		const before = agentTurns(world).length;
		await finishThread(h1, "A", 1);
		await waitFor(() => h1.supervisor.thread("board-1").state === "idle");
		h = undefined;
		await h1.close();
		assert.equal(agentTurns(world).length, before, "delivered before the restart");

		const clock = new ManualClock();
		h = await boot(home, { world, clock, plugin: WINDOW });
		const h2 = h;
		await sleep(100);
		// Held again by the new helmd's window, not lost and not delivered twice.
		assert.equal(h2.supervisor.pendingFor("board-agent").reports.length, 1);
		assert.equal(agentTurns(world).length, before);
		await advanceUntil(clock, () => agentTurns(world).length > before, 1000, 200);
		await waitFor(() => h2.supervisor.thread("board-agent").state === "idle");
		await clock.advance(200_000);
		await sleep(50);
		const turns = agentTurns(world).slice(before);
		assert.equal(turns.length, 1, JSON.stringify(turns));
		assert.equal(turns.filter((t) => t.includes("## A (")).length, 1);
		assert.equal(h2.supervisor.pendingFor("board-agent").reports.length, 0);
	});
});
