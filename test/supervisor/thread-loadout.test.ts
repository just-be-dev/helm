/**
 * A thread child's fixed prompt: the tools it leaves out (`pi.threadExcludeTools`, passed to Pi as
 * `--exclude-tools`). Skills (`pi.threadExcludeSkills`) and the task section are the thread module's
 * (test/thread/thread.test.ts).
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	threadExcludeToolArgs,
	DEFAULT_CONFIG,
	DEFAULT_THREAD_EXCLUDE_TOOLS,
	matchesNamePattern,
	resolveConfig,
} from "../../src/protocol/config.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("pi.threadExcludeTools / pi.threadExcludeSkills config", () => {
	it("leaves todo, lens_diagnostics and pi-lens's skills out by default", () => {
		assert.ok(DEFAULT_THREAD_EXCLUDE_TOOLS.includes("todo"));
		assert.ok(DEFAULT_THREAD_EXCLUDE_TOOLS.includes("lens_diagnostics"));
		for (const kept of ["codemode", "web_search", "fetch_content", "bash", "read", "report"])
			assert.ok(!DEFAULT_THREAD_EXCLUDE_TOOLS.includes(kept), kept);
		assert.deepEqual(threadExcludeToolArgs(DEFAULT_CONFIG), [
			"--exclude-tools",
			DEFAULT_THREAD_EXCLUDE_TOOLS.join(","),
		]);
		assert.deepEqual(DEFAULT_CONFIG.pi.threadExcludeSkills, ["pi-lens-*"]);
	});

	it("reads both lists; [] keeps every tool; a wrong type is ignored with a warning", () => {
		const { config } = resolveConfig({ pi: { threadExcludeTools: [], threadExcludeSkills: ["effect*", "web-perf"] } });
		assert.deepEqual(threadExcludeToolArgs(config), []);
		assert.deepEqual(config.pi.threadExcludeSkills, ["effect*", "web-perf"]);
		const bad = resolveConfig({ pi: { threadExcludeTools: "todo" } });
		assert.deepEqual(bad.config.pi.threadExcludeTools, [...DEFAULT_THREAD_EXCLUDE_TOOLS]);
		assert.ok(bad.warnings.some((w) => w.includes("pi.threadExcludeTools")));
	});

	it("matches names exactly or with * patterns", () => {
		assert.ok(matchesNamePattern("effect-setup", ["effect*"]));
		assert.ok(matchesNamePattern("web-perf", ["web-perf"]));
		assert.ok(!matchesNamePattern("web-perf-x", ["web-perf"]));
		assert.ok(matchesNamePattern("a.b", ["a.b"]));
		assert.ok(!matchesNamePattern("axb", ["a.b"]), "a dot is literal");
		assert.ok(matchesNamePattern("durable-objects", ["*objects"]));
	});
});

describe("supervisor: thread tool loadout", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-loadout-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function startThread(world: FakePiWorld) {
		await h!.client.request("agent.create", { name: "Board", purpose: "Run the board." });
		await h!.event("agent.reply");
		const { thread } = await h!.client.request("thread.start", { agentId: "board", name: "Fix", task: "x" });
		await waitFor(() => world.children.find((c) => c.options.env?.HELM_THREAD_ID === thread.id));
		return {
			agent: world.children.find((c) => c.options.env?.HELM_ROLE === "agent")!,
			thread: world.children.find((c) => c.options.env?.HELM_THREAD_ID === thread.id)!,
		};
	}

	it("passes each role its own --exclude-tools, before pi.threadArgs / pi.agentArgs", async () => {
		const world = new FakePiWorld();
		h = await boot(home, {
			world,
			config: {
				pi: {
					threadArgs: ["--no-mcp"],
					threadExcludeTools: ["todo", "x_*"],
					agentExcludeTools: ["y"],
					agentArgs: ["-v"],
				},
			},
		});
		const { agent, thread: workThread } = await startThread(world);
		assert.deepEqual(workThread.options.extraArgs, ["--exclude-tools", "todo,x_*", "--no-mcp"]);
		assert.deepEqual(agent.options.extraArgs, ["--exclude-tools", "y", "-v"]);
	});

	it("leaves out the default tools for agents unless agentExcludeTools is []", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: { pi: { agentExcludeTools: [] } } });
		const { agent } = await startThread(world);
		assert.ok(!agent.options.extraArgs?.includes("--exclude-tools"), "agents keep every tool");
	});

	it("passes no --exclude-tools when the list is empty", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: { pi: { threadExcludeTools: [] } } });
		const { thread: workThread } = await startThread(world);
		assert.deepEqual(workThread.options.extraArgs, []);
	});
});
