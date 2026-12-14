/**
 * What agent and thread connections may do with the real supervisor's handlers.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadSelf } from "../../src/extension/agent/self.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("supervisor: role scoping", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rol-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("an agent may change only its own purpose with agent.update", async () => {
		h = await boot(home);
		const { agent } = await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("agent.create", { name: "Warp", purpose: "q" });
		const board = await h.child("agent", agent.threadId);
		const res = await board.request("agent.update", { agentId: "board", patch: { purpose: "new" } });
		assert.equal(res.agent.purpose, "new");
		const forbidden = (e: HelmError) => e.code === ErrorCode.Forbidden;
		await assert.rejects(board.request("agent.update", { agentId: "warp", patch: { purpose: "x" } }), forbidden);
		await assert.rejects(board.request("agent.update", { agentId: "board", patch: { name: "X" } }), forbidden);
		await assert.rejects(
			board.request("agent.update", { agentId: "board", patch: { purpose: "x", model: { provider: "a", id: "b" } } }),
			forbidden,
		);
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const workThread = await h.child("thread", thread.id);
		await assert.rejects(workThread.request("agent.update", { agentId: "board", patch: { purpose: "x" } }), forbidden);
	});

	it("a thread connection gets its own agent with agent.get, not another; loadSelf reads it fresh", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("agent.create", { name: "Warp", purpose: "q" });
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const workThread = await h.child("thread", thread.id);

		const mine = await workThread.request("agent.get", {});
		assert.equal(mine.agent.id, "board");
		assert.equal((await workThread.request("agent.get", { agentId: "board" })).agent.id, "board");
		await assert.rejects(
			workThread.request("agent.get", { agentId: "warp" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);

		// The thread module's view of itself follows changes to the agent (no Forbidden fallback).
		await h.client.request("agent.update", { agentId: "board", patch: { purpose: "new purpose" } });
		const self = await loadSelf({
			client: async () => workThread,
			env: { role: "thread", home, agentId: "board", threadId: thread.id },
			paths: helmPaths(home, testEnv(home)),
		});
		assert.equal(self?.source, "helmd");
		assert.equal(self?.agent.purpose, "new purpose");
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
	});
});
