/**
 * Thread model allowlist (src/protocol/thread-models.ts): agents pick a thread's model and
 * thinking within the user's list; tasks carry the choice into thread_start; reports and finished
 * tasks show what a thread ran on and spent.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { agentSettingsPatch } from "../../src/protocol/agent-settings.ts";
import { resolveConfig } from "../../src/protocol/config.ts";
import {
	checkThreadChoice,
	effectiveThreadModels,
	formatRunLine,
	parseAllowSpec,
} from "../../src/protocol/thread-models.ts";
import type { ThreadModelPolicy, HelmError, Thread } from "../../src/protocol/index.ts";
import { ErrorCode } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const ref = (s: string) => {
	const [provider, id] = s.split("/") as [string, string];
	return { provider, id };
};
const OPUS = ref("anthropic/claude-opus-5-5");
const SONNET = ref("anthropic/claude-sonnet-5-5");
const HAIKU = ref("anthropic/claude-haiku-5-5");
const policy: ThreadModelPolicy = { coding: OPUS, simple: SONNET, trivial: HAIKU };

describe("thread models: pure helpers", () => {
	it("an old config without threadAllowed gets the default list; bad entries are dropped with a warning", () => {
		const old = resolveConfig({ models: { thread: { coding: "a/coder" } } });
		assert.ok(old.config.models.threadAllowed.length >= 3);
		assert.equal(old.warnings.length, 0);
		const custom = resolveConfig({
			models: {
				threadAllowed: [
					"x/cheap:low",
					{ model: "y/mid", maxThinking: "high", goodFor: "most work", price: { input: 1, output: 5 } },
					{ model: "nope" },
					{ model: "z/w", maxThinking: "huge" },
				],
			},
		});
		assert.deepEqual(custom.config.models.threadAllowed, [
			{ model: ref("x/cheap"), maxThinking: "low" },
			{ model: ref("y/mid"), maxThinking: "high", goodFor: "most work", price: { input: 1, output: 5 } },
		]);
		assert.equal(custom.warnings.length, 2);
	});

	it("the effective list adds the kind models, and an agent's own list replaces the global one", () => {
		const global = [{ model: ref("x/cheap"), maxThinking: "low" as const, goodFor: "lookups" }];
		const list = effectiveThreadModels({ threadModels: policy }, global);
		assert.deepEqual(
			list.map((e) => [`${e.model.provider}/${e.model.id}`, e.kinds]),
			[
				["x/cheap", undefined],
				["anthropic/claude-opus-5-5", ["coding"]],
				["anthropic/claude-sonnet-5-5", ["simple"]],
				["anthropic/claude-haiku-5-5", ["trivial"]],
			],
		);
		const own = effectiveThreadModels({ threadModels: policy, threadAllowed: [{ model: ref("x/cheap") }] }, global);
		// The agent's entry keeps the global note; its cap is its own (none).
		assert.equal(own[0]?.goodFor, "lookups");
		assert.equal(own[0]?.maxThinking, undefined);
		assert.equal(own.length, 4);
	});

	it("checkThreadChoice refuses models off the list and thinking above the cap, naming the choices", () => {
		const list = effectiveThreadModels({ threadModels: policy }, [{ model: ref("x/cheap"), maxThinking: "low" }]);
		assert.equal(checkThreadChoice(list, ref("x/cheap"), "low").model.id, "cheap");
		assert.throws(
			() => checkThreadChoice(list, ref("x/other"), undefined),
			/not on this agent's thread model list.*x\/cheap \(max thinking low\)/,
		);
		assert.throws(
			() => checkThreadChoice(list, ref("x/cheap"), "high"),
			/thinking high is above the cap .* \(max low\)/,
		);
		assert.deepEqual(parseAllowSpec("a/b:medium"), { model: ref("a/b"), maxThinking: "medium" });
		assert.deepEqual(parseAllowSpec("openrouter/x:y"), { model: ref("openrouter/x:y") });
	});

	it("agent set turns --allow/--disallow/--allowed into the patch", () => {
		const { patch, models } = agentSettingsPatch({ allow: "x/a:low, x/b", disallow: "anthropic/claude-opus-5-5" });
		assert.deepEqual(patch.threadAllowedAdd, [{ model: ref("x/a"), maxThinking: "low" }, { model: ref("x/b") }]);
		assert.deepEqual(patch.threadAllowedRemove, [OPUS]);
		assert.deepEqual(models, ["x/a", "x/b"]);
		assert.equal(agentSettingsPatch({ allowed: "default" }).patch.threadAllowed, null);
		assert.throws(() => agentSettingsPatch({ allowed: "default", allow: "x/a" }), /cannot be combined/);
	});

	it("agent set --coding p/id:level sets the kind's thinking, :default drops it", () => {
		const { patch, models } = agentSettingsPatch({ coding: "x/a:high", simple: "x/b:default", trivial: "x/c" });
		assert.deepEqual(patch.threadModels, { coding: ref("x/a"), simple: ref("x/b"), trivial: ref("x/c") });
		assert.deepEqual(patch.threadThinking, { coding: "high", simple: null });
		assert.deepEqual(models, ["x/a", "x/b", "x/c"]);
	});

	it("models.threadThinking fills in the defaults and drops a bad level with a warning", () => {
		const { config, warnings } = resolveConfig({ models: { threadThinking: { coding: "high", simple: "huge" } } });
		assert.deepEqual(config.models.threadThinking, { coding: "high", simple: "low", trivial: "off" });
		assert.equal(warnings.length, 1);
	});

	it("formatRunLine says model, kind, thinking, turns and cost", () => {
		const line = formatRunLine({
			model: SONNET,
			kind: "simple",
			thinking: "low",
			usage: { turns: 3, costUsd: 0.4213 } as Thread["usage"],
		});
		assert.equal(line, "anthropic/claude-sonnet-5-5 (simple), thinking low, 3 turns, $0.42");
	});
});

describe("supervisor: thread model allowlist", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let agentTexts: string[];
	let agent: HelmClient;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-thread-models-"));
		agentTexts = [];
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "agent") agentTexts.push(text);
				return "done the work";
			},
		});
		h = await boot(home, {
			world,
			config: {
				models: {
					thread: {
						coding: "anthropic/claude-opus-5-5",
						simple: "anthropic/claude-sonnet-5-5",
						trivial: "anthropic/claude-haiku-5-5",
					},
					threadThinking: { trivial: "minimal" },
					threadAllowed: [{ model: "x/cheap", maxThinking: "low", goodFor: "lookups" }],
				},
			},
		});
		const created = await h.client.request("agent.create", { name: "Board", purpose: "p" });
		agent = await h.child("agent", created.agent.threadId);
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	const invalid = (pattern: RegExp) => (e: HelmError) => e.code === ErrorCode.InvalidParams && pattern.test(e.message);

	it("thread_start: refuses a model off the list or thinking above its cap; caps the kind's default", async () => {
		await assert.rejects(
			agent.request("thread.start", { name: "n", task: "t", model: ref("x/other") }),
			invalid(
				/not on this agent's thread model list.*Allowed: x\/cheap \(max thinking low\), anthropic\/claude-opus-5-5/,
			),
		);
		await assert.rejects(
			agent.request("thread.start", { name: "n", task: "t", model: ref("x/cheap"), thinking: "high" }),
			invalid(/above the cap/),
		);
		// The kind models are on the list implicitly, at any level.
		const opus = await agent.request("thread.start", { name: "n", task: "t", kind: "coding", thinking: "xhigh" });
		assert.equal(opus.thread.thinking, "xhigh");
		// A capped model without thinking gets the kind default lowered to its cap.
		const cheap = await agent.request("thread.start", { name: "c", task: "t", model: ref("x/cheap") });
		assert.equal(cheap.thread.thinking, "low");
		assert.deepEqual(cheap.thread.model, ref("x/cheap"));
		// The user (dispatch connection) is not limited by the list.
		const user = await h!.client.request("thread.start", {
			agentId: "board",
			name: "u",
			task: "t",
			model: ref("x/other"),
		});
		assert.deepEqual(user.thread.model, ref("x/other"));
	});

	it("task_plan stores model and thinking, checks them, and thread_start taskId uses them", async () => {
		await assert.rejects(
			agent.request("task.plan", { tasks: [{ title: "a", brief: "b", model: "x/other" }] }),
			invalid(/tasks\[0\]: model x\/other is not on/),
		);
		const plan = await agent.request("task.plan", {
			tasks: [
				{ title: "cheap one", brief: "b", model: "x/cheap", thinking: "minimal" },
				{ title: "plain one", brief: "b", kind: "simple" },
			],
		});
		const [cheapTask, plainTask] = plan.tasks;
		assert.deepEqual(cheapTask?.model, ref("x/cheap"));
		assert.equal(cheapTask?.thinking, "minimal");
		assert.equal(plainTask?.model, undefined);
		await assert.rejects(
			agent.request("task.update", { taskId: plainTask!.id, model: "x/cheap", thinking: "high" }),
			invalid(/above the cap/),
		);

		const started = await agent.request("thread.start", { taskId: cheapTask!.id });
		assert.deepEqual(started.thread.model, ref("x/cheap"));
		assert.equal(started.thread.thinking, "minimal");
		// An explicit choice overrides the task's.
		const plain = await agent.request("thread.start", { taskId: plainTask!.id, model: OPUS, thinking: "high" });
		assert.deepEqual(plain.thread.model, OPUS);
		assert.equal(plain.thread.thinking, "high");
	});

	it("reports say what the thread ran on; a done task records model, thinking, cost and status", async () => {
		const started = await agent.request("thread.start", { name: "n", task: "t", model: ref("x/cheap") });
		const id = started.thread.id;
		await waitFor(() => agentTexts.find((t) => t.includes("[helm] Thread report")), 5000);
		const report = agentTexts.find((t) => t.includes("[helm] Thread report")) ?? "";
		assert.match(report, /Ran on: x\/cheap, thinking low, \d+ turns?, \$/);

		const done = await agent.request("task.update", { taskId: id, status: "done", outcome: "ok" });
		assert.deepEqual(done.task.run?.model, ref("x/cheap"));
		assert.equal(done.task.run?.thinking, "low");
		assert.equal(done.task.run?.status, "done");
		assert.equal(typeof done.task.run?.costUsd, "number");
		assert.equal(h!.ctx.store.getTask(id)?.run?.status, "done");
	});

	it("thread_send model moves a thread to a stronger model within the list", async () => {
		const started = await agent.request("thread.start", { name: "n", task: "t", model: ref("x/cheap") });
		await waitFor(() => h!.ctx.store.getThread(started.thread.id)?.state === "idle", 5000);
		await assert.rejects(
			agent.request("thread.send", { threadId: started.thread.id, text: "x", model: ref("x/other") }),
			invalid(/not on/),
		);
		await agent.request("thread.send", { threadId: started.thread.id, text: "try again", model: OPUS });
		const t = h!.ctx.store.getThread(started.thread.id);
		assert.deepEqual(t?.model, OPUS);
		assert.equal(t?.thinking, "low"); // kept; Opus has no cap
	});

	it("agent.update edits the allowlist; agent.get returns the effective choices", async () => {
		const added = await h!.client.request("agent.update", {
			agentId: "board",
			patch: {
				threadAllowedAdd: [{ model: ref("y/new"), maxThinking: "medium" }],
				threadAllowedRemove: [ref("x/cheap")],
			},
		});
		assert.deepEqual(added.agent.threadAllowed, [{ model: ref("y/new"), maxThinking: "medium" }]);
		const allow = async (entry: object) =>
			(
				await h!.client.request("agent.update", {
					agentId: "board",
					patch: { threadAllowedAdd: [{ model: ref("y/new"), ...entry }] },
				})
			).agent.threadAllowed;
		assert.deepEqual(await allow({ goodFor: "bulk", maxThinking: "low" }), [
			{ model: ref("y/new"), goodFor: "bulk", maxThinking: "low" },
		]);
		// Without a cap: the old one goes ("any thinking" in the app), the note stays.
		assert.deepEqual(await allow({}), [{ model: ref("y/new"), goodFor: "bulk" }]);
		await allow({ maxThinking: "medium" });
		const got = await h!.client.request("agent.get", { agentId: "board" });
		assert.deepEqual(
			got.threadChoices?.map((c) => c.model.id),
			["new", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
		);
		await assert.rejects(
			agent.request("thread.start", { name: "n", task: "t", model: ref("x/cheap") }),
			invalid(/not on/),
		);
		const reset = await h!.client.request("agent.update", { agentId: "board", patch: { threadAllowed: null } });
		assert.equal(reset.agent.threadAllowed, undefined);
	});

	it("a kind's thinking: config's default, then the agent's own, then the default again", async () => {
		const start = async (name: string) =>
			(await agent.request("thread.start", { name, task: "t", kind: "trivial" })).thread.thinking;
		assert.equal(await start("a"), "minimal");
		const set = await h!.client.request("agent.update", {
			agentId: "board",
			patch: { threadThinking: { trivial: "xhigh" } },
		});
		assert.deepEqual(set.agent.threadThinking, { trivial: "xhigh" });
		assert.equal(await start("c"), "xhigh");
		const got = await h!.client.request("agent.get", { agentId: "board" });
		assert.equal(got.threadAllowedOwn, false);
		assert.deepEqual(got.threadThinkingDefaults, { coding: "medium", simple: "low", trivial: "minimal" });
		const cleared = await h!.client.request("agent.update", {
			agentId: "board",
			patch: { threadThinking: { trivial: null } },
		});
		assert.equal(cleared.agent.threadThinking, undefined);
		await assert.rejects(
			h!.client.request("agent.update", {
				agentId: "board",
				patch: { threadThinking: { coding: "huge" as "high" } },
			}),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
	});
});
