/**
 * Tasks that deliver something for the user wait for their acceptance (docs/design/tasks.md):
 * an agent's "done" becomes `delivered` when the thread published an artifact or `needsUserAck`
 * is set; the user accepts, asks for changes, or reopens a done task.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const code = (c: HelmError["code"]) => (e: HelmError) => e.code === c;

describe("supervisor: delivered tasks", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let agentTexts: string[];

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-delivered-"));
		agentTexts = [];
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup() {
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "agent") agentTexts.push(text);
				return "ok";
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const agent = await h.child("agent", "board-agent");
		return { h, agent };
	}

	async function start(h: Harness, name: string, extra: Record<string, unknown> = {}) {
		const { thread } = await h.client.request("thread.start", {
			agentId: "board",
			name,
			task: "do it",
			worktree: false,
			...extra,
		});
		await waitFor(() => h.supervisor.thread(thread.id).state === "idle");
		return thread.id;
	}

	it("done becomes delivered when the thread published an artifact; accept makes it done", async () => {
		const { h, agent } = await setup();
		const id = await start(h, "Video");
		const work = await h.child("thread", id);
		await work.request("artifact.publish", { title: "Walkthrough", kind: "markdown", body: "# hi" });
		const res = await agent.request("task.update", { taskId: id, status: "done", outcome: "Video ready" });
		assert.equal(res.task.status, "delivered");
		assert.equal(res.task.outcome, "Video ready");
		assert.equal(res.task.endedAt, undefined);
		const info = (await h.client.request("task.get", { taskId: id })).task;
		assert.equal(info.phase, "delivered");
		// The agent may not accept for the user.
		await assert.rejects(agent.request("task.accept", { taskId: id }));
		const accepted = await h.client.request("task.accept", { taskId: id });
		assert.equal(accepted.task.status, "done");
		assert.equal(accepted.task.outcome, "Video ready");
		assert.ok(accepted.task.endedAt);
		assert.equal(h.supervisor.thread(id).state, "archived");
		await assert.rejects(h.client.request("task.accept", { taskId: id }), code(ErrorCode.InvalidState));
		await work.close();
		await agent.close();
	});

	it("needsUserAck makes done delivered; needsUserAck false opts out of the artifact rule", async () => {
		const { h, agent } = await setup();
		const a = await start(h, "List", { needsUserAck: true });
		assert.equal((await agent.request("task.update", { taskId: a, status: "done" })).task.status, "delivered");

		const b = await start(h, "Notes");
		const work = await h.child("thread", b);
		await work.request("artifact.publish", { title: "Notes", kind: "markdown", body: "# n" });
		const res = await agent.request("task.update", { taskId: b, status: "done", needsUserAck: false });
		assert.equal(res.task.status, "done");
		await work.close();
		await agent.close();
	});

	it("a task without artifact or flag goes straight to done", async () => {
		const { h, agent } = await setup();
		const id = await start(h, "Fix");
		const res = await agent.request("task.update", { taskId: id, status: "done", outcome: "Fixed" });
		assert.equal(res.task.status, "done");
		assert.ok(res.task.endedAt);
		await agent.close();
	});

	it("delivered does not unblock dependents", async () => {
		const { h, agent } = await setup();
		await agent.request("task.plan", {
			tasks: [
				{ key: "a", title: "A", brief: "a", needsUserAck: true },
				{ title: "B", brief: "b", blockedBy: ["a"] },
			],
		});
		await agent.request("thread.start", { taskId: "board-1", worktree: false });
		await waitFor(() => h.supervisor.thread("board-1").state === "idle");
		const res = await agent.request("task.update", { taskId: "board-1", status: "done" });
		assert.equal(res.task.status, "delivered");
		assert.deepEqual(res.ready, []);
		const b = (await h.client.request("task.get", { taskId: "board-2" })).task;
		assert.equal(b.phase, "blocked");
		const accepted = await h.client.request("task.accept", { taskId: "board-1" });
		assert.deepEqual(accepted.ready, ["board-2"]);
		await agent.close();
	});

	it("requestChanges returns the task to active and tells the agent; reopen works on done tasks", async () => {
		const { h, agent } = await setup();
		const id = await start(h, "List", { needsUserAck: true });
		await agent.request("task.update", { taskId: id, status: "done" });
		await assert.rejects(h.client.request("task.requestChanges", { taskId: id, text: " " }));
		const back = await h.client.request("task.requestChanges", { taskId: id, text: "shorter please" });
		assert.equal(back.task.status, "active");
		await waitFor(() =>
			agentTexts.some((t) => t.includes("asked for changes on") && t.includes(id) && t.includes("shorter please")),
		);
		// Not delivered any more: requestChanges again is refused.
		await assert.rejects(
			h.client.request("task.requestChanges", { taskId: id, text: "x" }),
			code(ErrorCode.InvalidState),
		);

		// A done task (user-accepted) can be reopened, with the agent told.
		await agent.request("task.update", { taskId: id, status: "done" });
		await h.client.request("task.accept", { taskId: id });
		const reopened = await h.client.request("task.reopen", { taskId: id, text: "not what I meant" });
		assert.equal(reopened.task.status, "active");
		assert.equal(reopened.task.endedAt, undefined);
		assert.notEqual(h.supervisor.thread(id).state, "archived");
		await waitFor(() => agentTexts.some((t) => t.includes("reopened") && t.includes("not what I meant")));
		await assert.rejects(h.client.request("task.reopen", { taskId: id }), code(ErrorCode.InvalidState));
		await agent.close();
	});
});
