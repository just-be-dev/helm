/**
 * Task and thread ids are reserved when they are chosen (docs/DESIGN.md "Thread ids"): starts and
 * plans at the same moment never share a number, and everything reported as created is there.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { HelmStore } from "../../src/store/store.ts";
import { makeRepo, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("ids of tasks and threads created at once", () => {
	let home: string;
	let cleanup: () => void;
	let repo: string;
	let h: Harness | undefined;

	const hook = (body: string) =>
		writeFileSync(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	const start = (name: string, extra: { baseBranch?: string } = {}) =>
		h!.client.request("thread.start", { agentId: "board", name, task: `do ${name}`, ...extra });
	const plan = (...titles: string[]) =>
		h!.client.request("task.plan", { agentId: "board", tasks: titles.map((title) => ({ title, brief: title })) });

	/**
	 * Three starts and three plans at once; every id is its own, in memory and on disk. Each plan is
	 * sent when a start has chosen its id and is still asking git about the repository: the moment
	 * helm-122 was given out twice.
	 */
	const batch = async () => {
		const plans = [["Plan 1"], ["Plan 2", "Plan 3"], ["Plan 4"]];
		const sent: ReturnType<typeof plan>[] = [];
		const store = h!.ctx.store;
		const allocate = store.allocateThreadId.bind(store);
		store.allocateThreadId = (agentId) => {
			const id = allocate(agentId);
			const titles = plans.shift();
			if (titles) sent.push(plan(...titles));
			return id;
		};
		const [a, b, c] = await Promise.all([start("Start A"), start("Start B"), start("Start C")]);
		assert.equal(sent.length, 3);
		const planned = await Promise.all(sent);
		const created = [
			...[a, b, c].map((r) => ({ id: r.thread.id, title: r.thread.name })),
			...planned.flatMap((r) => r.tasks.map((t) => ({ id: t.id, title: t.title }))),
		];
		assert.equal(new Set(created.map((t) => t.id)).size, 7, JSON.stringify(created));
		const onDisk = new HelmStore(h!.ctx.paths);
		for (const { id, title } of created) {
			assert.equal(h!.ctx.store.getTask(id)?.title, title);
			assert.equal(onDisk.getTask(id)?.title, title);
		}
		for (const r of [a, b, c]) assert.equal(onDisk.getThread(r.thread.id)?.name, r.thread.name);
		return [a, b, c].map((r) => r.thread.id);
	};

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-ids-"));
		repo = makeRepo(join(home, "proj"));
		h = await boot(home, { world: new FakePiWorld({ respond: () => "done" }) });
		await h.client.request("agent.create", { name: "Board", purpose: "p", projectDir: repo });
	});
	afterEach(async () => {
		writeFileSync(join(home, "go"), "");
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("parallel starts and plans keep every task, also while the worktrees are slow", async () => {
		hook(`while [ ! -f '${home}/go' ]; do sleep 0.05; done`);
		const ids = await batch();
		for (const id of ids) assert.ok(h!.supervisor.thread(id).worktreePending);
		writeFileSync(join(home, "go"), "");
		await waitFor(() => ids.every((id) => h!.supervisor.thread(id).lastTurnAt !== undefined));
	});

	it("and when making the worktrees fails", async () => {
		hook("exit 1");
		const ids = await batch();
		await waitFor(() => ids.every((id) => h!.supervisor.thread(id).state === "error"));
		for (const id of ids) assert.equal(h!.ctx.store.getTask(id)?.status, "active");
	});

	it("a start that is refused leaves the plan beside it alone, and its number is not used again", async () => {
		const [refused, planned] = await Promise.allSettled([start("Bad", { baseBranch: "nope" }), plan("Plan")]);
		assert.equal(refused.status, "rejected");
		assert.equal(planned.status, "fulfilled");
		assert.equal(h!.ctx.store.listTasks({ agentId: "board" }).length, 1);
		const last = h!.ctx.store.allocateTaskId("board");
		await h!.close();
		h = await boot(home, { world: new FakePiWorld({ respond: () => "done" }) });
		const { tasks } = await plan("After the restart");
		assert.equal(Number(tasks[0]!.id.split("-")[1]), Number(last.split("-")[1]) + 1);
	});

	it("a deleted agent's ids are not used by a new agent of the same name", async () => {
		await plan("One", "Two");
		await h!.client.request("agent.archive", { agentId: "board" });
		await h!.client.request("agent.delete", { agentId: "board" });
		rmSync(join(home, "worktrees", "board"), { recursive: true, force: true });
		assert.ok(readdirSync(join(home, "deleted")).length === 1 && !existsSync(join(home, "agents", "board")));
		await h!.client.request("agent.create", { name: "Board", purpose: "p" });
		assert.equal((await plan("Three")).tasks[0]!.id, "board-3");
		assert.equal(new HelmStore(h!.ctx.paths).allocateTaskId("board"), "board-4");
	});
});
