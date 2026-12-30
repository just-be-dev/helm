/**
 * Task and thread ids after an agent rename: new ids carry the new name and count on from the
 * same counter (plato-1, then telos-2); old and new ids both resolve to the agent; a new name
 * that is another agent's handle falls back to the agent id.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { reviewPlugin } from "../../src/daemon/review/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("task and thread ids after a rename", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rename-ids-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup(): Promise<Harness> {
		h = await boot(home, { world: new FakePiWorld({ respond: () => "ok" }), plugins: [reviewPlugin()] });
		await h.client.request("agent.create", { name: "Plato", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("plato-agent").state === "idle");
		return h;
	}

	async function reboot(): Promise<Harness> {
		await h?.close();
		h = await boot(home, { world: new FakePiWorld({ respond: () => "ok" }) });
		return h;
	}

	it("new ids use the new name and the same counter; old and new ids resolve", async () => {
		const h = await setup();
		const agent = await h.child("agent", "plato-agent");
		const before = await agent.request("task.plan", { tasks: [{ title: "Old", brief: "b" }] });
		assert.deepEqual(
			before.tasks.map((t) => t.id),
			["plato-1"],
		);
		const { thread: oldThread } = await h.client.request("thread.start", {
			agentId: "plato",
			name: "Old work",
			task: "t",
			worktree: false,
		});
		assert.equal(oldThread.id, "plato-2");

		await h.client.request("agent.rename", { agentId: "plato", name: "Telos" });
		const after = await agent.request("task.plan", {
			tasks: [
				{ key: "a", title: "New", brief: "b", blockedBy: ["plato-1"] },
				{ title: "Next", brief: "b", blockedBy: ["a"] },
			],
		});
		assert.deepEqual(
			after.tasks.map((t) => t.id),
			["telos-3", "telos-4"],
		);
		assert.deepEqual(h.ctx.store.getTask("telos-4")?.blockedBy, ["telos-3"]);
		assert.equal(h.ctx.store.getTask("telos-3")?.agentId, "plato");

		// Both prefixes resolve: task.update, thread.start for a task, thread.send/read, review.
		await agent.request("task.update", { taskId: "plato-1", title: "Old, renamed" });
		await agent.request("task.update", { taskId: "telos-3", title: "New, renamed" });
		await agent.request("task.update", { taskId: "plato-1", status: "done" });
		const { thread: newThread } = await h.client.request("thread.start", {
			agentId: "plato",
			taskId: "telos-3",
			worktree: false,
		});
		assert.equal(newThread.id, "telos-3");
		assert.equal(newThread.agentId, "plato");
		for (const id of [oldThread.id, newThread.id]) {
			await waitFor(() => h.supervisor.thread(id).state === "idle");
			await agent.request("thread.send", { threadId: id, text: "more" });
			const read = await agent.request("thread.read", { threadId: id });
			assert.equal(read.thread.agentId, "plato");
			// The review link (`helm://review/<id>`) finds the thread and its agent; it has no branch.
			await assert.rejects(agent.request("review.get", { threadId: id }), /has no branch to review/);
		}
		// A plain thread counts on too.
		const { thread: plain } = await h.client.request("thread.start", {
			agentId: "plato",
			name: "Plain",
			task: "t",
			worktree: false,
		});
		assert.equal(plain.id, "telos-5");

		// The app learns the new prefix from the digest (its feed finds `telos-<n>` in replies).
		const status = await h.client.request("status", {});
		assert.deepEqual(status.agents.find((a) => a.agentId === "plato")?.idPrefixes, ["telos"]);

		// Ids survive a restart: the counter and prefixes come from the stored records.
		const again = await reboot();
		assert.equal(again.ctx.store.getTask("telos-3")?.agentId, "plato");
		assert.equal(again.ctx.store.getThread("plato-2")?.agentId, "plato");
		assert.equal(again.ctx.store.allocateTaskId("plato"), "telos-6");
	});

	it("falls back to the agent id when the new name is another agent's handle", async () => {
		const h = await setup();
		await h.client.request("agent.create", { name: "Other", purpose: "p", id: "telos" });
		// "Telos!" is free as a name, but its slug is the other agent's id.
		await h.client.request("agent.rename", { agentId: "plato", name: "Telos!" });
		assert.equal(h.ctx.store.allocateTaskId("plato"), "plato-1");
		assert.equal(h.ctx.store.idPrefixFor("plato"), "plato");
		// A name whose slug is empty falls back too.
		await h.client.request("agent.rename", { agentId: "plato", name: "!!!" });
		assert.equal(h.ctx.store.idPrefixFor("plato"), "plato");
		// And a name whose slug is another agent's alias.
		await h.client.request("agent.update", { agentId: "telos", patch: { alias: "sage" } });
		await h.client.request("agent.rename", { agentId: "plato", name: "Sage!" });
		assert.equal(h.ctx.store.idPrefixFor("plato"), "plato");
		await h.client.request("agent.rename", { agentId: "plato", name: "Socrates" });
		assert.equal(h.ctx.store.idPrefixFor("plato"), "socrates");
		const agent = await h.child("agent", "plato-agent");
		await agent.request("task.plan", { tasks: [{ title: "T", brief: "b" }] });
		// Number 1 was reserved above (plato-1), so it is not given out again.
		assert.ok(h.ctx.store.getTask("socrates-2"));
		// A new agent named Socrates later does not get the id "socrates": its ids would mix with these.
		await h.client.request("agent.rename", { agentId: "plato", name: "Aristotle" });
		const { agent: created } = await h.client.request("agent.create", { name: "Socrates", purpose: "p" });
		assert.equal(created.id, "socrates-2");
		// Nor does Plato's next name clash with Socrates' ids: a slug another agent's ids use falls back.
		assert.equal(h.ctx.store.idPrefixFor("socrates-2"), "socrates-2");
	});
});
