/**
 * Pauses that meet something else at the same moment (docs/DESIGN.md "Pause"). The rules are in
 * src/daemon/supervisor/thread-life/thread-life.telos.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { RESUME_AFTER_PAUSE_NOTE } from "../../src/daemon/supervisor/messages.ts";
import { type FakePiChild, FakePiWorld } from "../../src/pi-child/fake.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("pauses that meet something else", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	let step: ReturnType<typeof deferred<void>>;
	let id: string;
	const state = () => h.ctx.store.getThread(id);
	const child = (): FakePiChild =>
		h.world.children.findLast((c) => c.options.env?.HELM_THREAD_ID === id) as FakePiChild;

	/** A thread inside its first step, which ends when `step` resolves. */
	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-pause-races-"));
		step = deferred<void>();
		const world = new FakePiWorld({
			respond: ({ text }) => (text.includes("steps") ? { text: "done", toolSteps: 2, hold: () => step.promise } : "ok"),
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		const agent = await h.child("agent", "board-agent");
		id = (await agent.request("thread.start", { name: "Steps", task: "do the steps", worktree: false })).thread.id;
		await waitFor(() => state()?.state === "running" && child()?.received.length === 1);
	});
	afterEach(async () => {
		step.resolve();
		await h.close();
		cleanup();
	});

	it("continues a run that had just stopped for the pause when it's resumed", async () => {
		await h.supervisor.deliver(id, { text: "also this", source: "user" });
		// The run gets to its step boundary while helmd still takes back what Pi has queued.
		const pi = child();
		const command = pi.command.bind(pi);
		pi.command = async (c) => {
			if (c.type === "clear_queue") {
				step.resolve();
				await pi.waitForSettled();
			}
			return command(c);
		};
		const paused = h.supervisor.pauseThread(id, "user");
		const resumed = h.supervisor.resumeThread(id);
		await Promise.all([paused, resumed]);
		await waitFor(() => pi.received.some((m) => m.text.startsWith(RESUME_AFTER_PAUSE_NOTE)));
		await waitFor(() => state()?.state === "idle");
		assert.equal(state()?.pause, undefined);
	});

	it("keeps a pause that the user took over just as the restart was cancelled", async () => {
		h.supervisor.pauseForRestart();
		step.resolve();
		await waitFor(() => state()?.state === "paused");
		assert.equal(state()?.pause?.reason, "restart");
		const mine = h.supervisor.pauseThread(id, "user");
		h.supervisor.cancelRestartPause();
		await mine;
		await waitFor(() => h.supervisor.busyThreads().length === 0);
		assert.equal(state()?.state, "paused");
		assert.equal(state()?.pause?.reason, "user");
	});

	it("ends when Pi crashes on the way to the boundary, so that messages get through again", async () => {
		await h.supervisor.pauseThread(id, "user");
		child().crash();
		await waitFor(() => state()?.state === "error");
		assert.equal(state()?.pause, undefined);
		assert.equal(await h.supervisor.deliver(id, { text: "go on", source: "user" }), "started");
	});
});
