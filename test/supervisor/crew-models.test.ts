/**
 * Crew model allowlist (src/protocol/crew-models.ts): captains pick a crew thread's model and
 * thinking within the user's list; tasks carry the choice into crew_start; reports and finished
 * tasks show what a thread ran on and spent.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { captainSettingsPatch } from "../../src/protocol/captain-settings.ts";
import { resolveConfig } from "../../src/protocol/config.ts";
import { checkCrewChoice, effectiveCrewModels, formatRunLine, parseAllowSpec } from "../../src/protocol/crew-models.ts";
import type { CrewModelPolicy, HelmError, Thread } from "../../src/protocol/index.ts";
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
const policy: CrewModelPolicy = { coding: OPUS, simple: SONNET, trivial: HAIKU };

describe("crew models: pure helpers", () => {
	it("an old config without crewAllowed gets the default list; bad entries are dropped with a warning", () => {
		const old = resolveConfig({ models: { crew: { coding: "a/coder" } } });
		assert.ok(old.config.models.crewAllowed.length >= 3);
		assert.equal(old.warnings.length, 0);
		const custom = resolveConfig({
			models: {
				crewAllowed: [
					"x/cheap:low",
					{ model: "y/mid", maxThinking: "high", goodFor: "most work", price: { input: 1, output: 5 } },
					{ model: "nope" },
					{ model: "z/w", maxThinking: "huge" },
				],
			},
		});
		assert.deepEqual(custom.config.models.crewAllowed, [
			{ model: ref("x/cheap"), maxThinking: "low" },
			{ model: ref("y/mid"), maxThinking: "high", goodFor: "most work", price: { input: 1, output: 5 } },
		]);
		assert.equal(custom.warnings.length, 2);
	});

	it("the effective list adds the kind models, and a captain's own list replaces the global one", () => {
		const global = [{ model: ref("x/cheap"), maxThinking: "low" as const, goodFor: "lookups" }];
		const list = effectiveCrewModels({ crewModels: policy }, global);
		assert.deepEqual(
			list.map((e) => [`${e.model.provider}/${e.model.id}`, e.kinds]),
			[
				["x/cheap", undefined],
				["anthropic/claude-opus-5-5", ["coding"]],
				["anthropic/claude-sonnet-5-5", ["simple"]],
				["anthropic/claude-haiku-5-5", ["trivial"]],
			],
		);
		const own = effectiveCrewModels({ crewModels: policy, crewAllowed: [{ model: ref("x/cheap") }] }, global);
		// The captain's entry keeps the global note; its cap is its own (none).
		assert.equal(own[0]?.goodFor, "lookups");
		assert.equal(own[0]?.maxThinking, undefined);
		assert.equal(own.length, 4);
	});

	it("checkCrewChoice refuses models off the list and thinking above the cap, naming the choices", () => {
		const list = effectiveCrewModels({ crewModels: policy }, [{ model: ref("x/cheap"), maxThinking: "low" }]);
		assert.equal(checkCrewChoice(list, ref("x/cheap"), "low").model.id, "cheap");
		assert.throws(
			() => checkCrewChoice(list, ref("x/other"), undefined),
			/not on this captain's crew model list.*x\/cheap \(max thinking low\)/,
		);
		assert.throws(() => checkCrewChoice(list, ref("x/cheap"), "high"), /thinking high is above the cap .* \(max low\)/);
		assert.deepEqual(parseAllowSpec("a/b:medium"), { model: ref("a/b"), maxThinking: "medium" });
		assert.deepEqual(parseAllowSpec("openrouter/x:y"), { model: ref("openrouter/x:y") });
	});

	it("captain set turns --allow/--disallow/--allowed into the patch", () => {
		const { patch, models } = captainSettingsPatch({ allow: "x/a:low, x/b", disallow: "anthropic/claude-opus-5-5" });
		assert.deepEqual(patch.crewAllowedAdd, [{ model: ref("x/a"), maxThinking: "low" }, { model: ref("x/b") }]);
		assert.deepEqual(patch.crewAllowedRemove, [OPUS]);
		assert.deepEqual(models, ["x/a", "x/b"]);
		assert.equal(captainSettingsPatch({ allowed: "default" }).patch.crewAllowed, null);
		assert.throws(() => captainSettingsPatch({ allowed: "default", allow: "x/a" }), /cannot be combined/);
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

describe("supervisor: crew model allowlist", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let captainTexts: string[];
	let captain: HelmClient;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-crew-models-"));
		captainTexts = [];
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "captain") captainTexts.push(text);
				return "done the work";
			},
		});
		h = await boot(home, {
			world,
			config: {
				models: {
					crew: {
						coding: "anthropic/claude-opus-5-5",
						simple: "anthropic/claude-sonnet-5-5",
						trivial: "anthropic/claude-haiku-5-5",
					},
					crewAllowed: [{ model: "x/cheap", maxThinking: "low", goodFor: "lookups" }],
				},
			},
		});
		const created = await h.client.request("captain.create", { name: "Board", purpose: "p" });
		captain = await h.child("captain", created.captain.threadId);
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	const invalid = (pattern: RegExp) => (e: HelmError) => e.code === ErrorCode.InvalidParams && pattern.test(e.message);

	it("crew_start: refuses a model off the list or thinking above its cap; caps the kind's default", async () => {
		await assert.rejects(
			captain.request("thread.start", { name: "n", task: "t", model: ref("x/other") }),
			invalid(
				/not on this captain's crew model list.*Allowed: x\/cheap \(max thinking low\), anthropic\/claude-opus-5-5/,
			),
		);
		await assert.rejects(
			captain.request("thread.start", { name: "n", task: "t", model: ref("x/cheap"), thinking: "high" }),
			invalid(/above the cap/),
		);
		// The kind models are on the list implicitly, at any level.
		const opus = await captain.request("thread.start", { name: "n", task: "t", kind: "coding", thinking: "xhigh" });
		assert.equal(opus.thread.thinking, "xhigh");
		// A capped model without thinking gets the kind default lowered to its cap.
		const cheap = await captain.request("thread.start", { name: "c", task: "t", model: ref("x/cheap") });
		assert.equal(cheap.thread.thinking, "low");
		assert.deepEqual(cheap.thread.model, ref("x/cheap"));
		// The user (dispatch connection) is not limited by the list.
		const user = await h!.client.request("thread.start", {
			captainId: "board",
			name: "u",
			task: "t",
			model: ref("x/other"),
		});
		assert.deepEqual(user.thread.model, ref("x/other"));
	});

	it("task_plan stores model and thinking, checks them, and crew_start taskId uses them", async () => {
		await assert.rejects(
			captain.request("task.plan", { tasks: [{ title: "a", brief: "b", model: "x/other" }] }),
			invalid(/tasks\[0\]: model x\/other is not on/),
		);
		const plan = await captain.request("task.plan", {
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
			captain.request("task.update", { taskId: plainTask!.id, model: "x/cheap", thinking: "high" }),
			invalid(/above the cap/),
		);

		const started = await captain.request("thread.start", { taskId: cheapTask!.id });
		assert.deepEqual(started.thread.model, ref("x/cheap"));
		assert.equal(started.thread.thinking, "minimal");
		// An explicit choice overrides the task's.
		const plain = await captain.request("thread.start", { taskId: plainTask!.id, model: OPUS, thinking: "high" });
		assert.deepEqual(plain.thread.model, OPUS);
		assert.equal(plain.thread.thinking, "high");
	});

	it("reports say what the thread ran on; a done task records model, thinking, cost and status", async () => {
		const started = await captain.request("thread.start", { name: "n", task: "t", model: ref("x/cheap") });
		const id = started.thread.id;
		await waitFor(() => captainTexts.find((t) => t.includes("[helm] Crew report")), 5000);
		const report = captainTexts.find((t) => t.includes("[helm] Crew report")) ?? "";
		assert.match(report, /Ran on: x\/cheap, thinking low, \d+ turns?, \$/);

		const done = await captain.request("task.update", { taskId: id, status: "done", outcome: "ok" });
		assert.deepEqual(done.task.run?.model, ref("x/cheap"));
		assert.equal(done.task.run?.thinking, "low");
		assert.equal(done.task.run?.status, "done");
		assert.equal(typeof done.task.run?.costUsd, "number");
		assert.equal(h!.ctx.store.getTask(id)?.run?.status, "done");
	});

	it("crew_send model moves a thread to a stronger model within the list", async () => {
		const started = await captain.request("thread.start", { name: "n", task: "t", model: ref("x/cheap") });
		await waitFor(() => h!.ctx.store.getThread(started.thread.id)?.state === "idle", 5000);
		await assert.rejects(
			captain.request("thread.send", { threadId: started.thread.id, text: "x", model: ref("x/other") }),
			invalid(/not on/),
		);
		await captain.request("thread.send", { threadId: started.thread.id, text: "try again", model: OPUS });
		const t = h!.ctx.store.getThread(started.thread.id);
		assert.deepEqual(t?.model, OPUS);
		assert.equal(t?.thinking, "low"); // kept; Opus has no cap
	});

	it("captain.update edits the allowlist; captain.get returns the effective choices", async () => {
		const added = await h!.client.request("captain.update", {
			captainId: "board",
			patch: { crewAllowedAdd: [{ model: ref("y/new"), maxThinking: "medium" }], crewAllowedRemove: [ref("x/cheap")] },
		});
		assert.deepEqual(added.captain.crewAllowed, [{ model: ref("y/new"), maxThinking: "medium" }]);
		const got = await h!.client.request("captain.get", { captainId: "board" });
		assert.deepEqual(
			got.crewChoices?.map((c) => c.model.id),
			["new", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
		);
		await assert.rejects(
			captain.request("thread.start", { name: "n", task: "t", model: ref("x/cheap") }),
			invalid(/not on/),
		);
		const reset = await h!.client.request("captain.update", { captainId: "board", patch: { crewAllowed: null } });
		assert.equal(reset.captain.crewAllowed, undefined);
	});
});
