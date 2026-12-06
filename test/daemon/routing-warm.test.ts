/**
 * The one-call router's pre-started Pi child (`src/daemon/routing/warm.ts`): a call takes the
 * started spare and a new one starts; each child answers one prompt and stops; a spare that no
 * longer fits or died is replaced; close stops the spare.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type WarmLaunch, WarmRunner } from "../../src/daemon/routing/warm.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { waitFor } from "../helpers.ts";

const launch: WarmLaunch = { command: "pi", extraArgs: [], model: "anthropic/claude-sonnet-5-5", system: "route" };
const call = { prompt: "the e2e test flakes" };

describe("router warm child", () => {
	it("answers on the started spare, then starts the next one", async () => {
		const world = new FakePiWorld({ respond: () => '{"route":"board"}' });
		const warm = new WarmRunner(world.factory, "Helm router");
		warm.prewarm(launch);
		assert.equal(world.children.length, 1);
		const spare = world.children[0]!;
		const answer = await warm.run(launch, call, new AbortController().signal, 5000);
		assert.equal(answer.text, '{"route":"board"}');
		assert.equal(warm.warmCalls, 1);
		assert.equal(warm.coldCalls, 0);
		assert.deepEqual(
			spare.received.map((r) => r.text),
			[call.prompt],
		);
		assert.deepEqual(spare.options.appendSystemPrompt, ["route"]);
		assert.ok(spare.options.extraArgs?.includes("--no-tools"));
		assert.equal(spare.status, "exited", "a child answers one prompt only");
		assert.equal(world.children.length, 2, "the next spare is started");
		assert.equal(world.live().length, 1);

		await warm.run(launch, { prompt: "again" }, new AbortController().signal, 5000);
		assert.equal(warm.warmCalls, 2);
		assert.deepEqual(
			world.children[1]!.received.map((r) => r.text),
			["again"],
		);
		warm.close();
		await waitFor(() => world.live().length === 0);
	});

	it("runs cold when there is no spare, or it no longer fits or died", async () => {
		const world = new FakePiWorld({ respond: () => "ok" });
		const warm = new WarmRunner(world.factory, "Helm router");
		await warm.run(launch, call, new AbortController().signal, 5000);
		assert.equal(warm.coldCalls, 1, "the first call is cold");

		// The model changed: the spare is dropped and the call runs cold on the new model.
		const other = { ...launch, model: "anthropic/claude-haiku-4-5" };
		await warm.run(other, call, new AbortController().signal, 5000);
		assert.equal(warm.coldCalls, 2);
		assert.equal(world.children.at(-1)!.options.model?.id, "claude-haiku-4-5");

		// The spare crashed while idle.
		await waitFor(() => world.live().length === 1 && world.live()[0]!.status === "ready");
		world.live()[0]!.crash();
		await warm.run(other, call, new AbortController().signal, 5000);
		assert.equal(warm.coldCalls, 3);
		warm.close();
		await waitFor(() => world.live().length === 0);
	});

	it("a bad model is an error, and nothing starts after close", async () => {
		const world = new FakePiWorld({ respond: () => "ok" });
		const warm = new WarmRunner(world.factory, "Helm router");
		await assert.rejects(
			warm.run({ ...launch, model: "nope" }, call, new AbortController().signal, 5000),
			/not "provider\/id"/,
		);
		warm.close();
		warm.prewarm(launch);
		assert.equal(world.children.length, 0);
	});
});
