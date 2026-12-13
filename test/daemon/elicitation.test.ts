/**
 * MCP elicitation in helmd (plan elicit-v2 T2): `elicitation.open` adds a needs-you item owned by
 * the calling thread, the user's answer goes to that thread as `elicitation.answered`, and close,
 * expiry and the thread's end take the item off.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { answerToResult, elicitationPlugin, itemShape } from "../../src/daemon/elicitation/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { boot, type Harness } from "../supervisor/harness.ts";
import { tempHome, waitFor } from "../helpers.ts";

const isCode = (code: number) => (e: HelmError) => e.code === code;

describe("elicitation: mapping", () => {
	it("maps url mode, enums and booleans to options, and answers to an ElicitResult", () => {
		const url = itemShape({ server: "hub", mode: "url", message: "m", url: "https://x" });
		assert.deepEqual(
			url.options.map((o) => o.label),
			["Open approval", "Decline"],
		);
		assert.equal(url.options[0]?.openLink, true);
		const schema = { type: "object", properties: { color: { type: "string", enum: ["red", "blue"] } } };
		const form = itemShape({ server: "s", mode: "form", message: "m", requestedSchema: schema });
		assert.deepEqual(
			form.options.map((o) => o.label),
			["red", "blue", "Decline"],
		);
		assert.deepEqual(answerToResult({ mode: "form", requestedSchema: schema }, form, { option: "blue" }), {
			action: "accept",
			content: { color: "blue" },
		});
		assert.deepEqual(answerToResult({ mode: "url" }, url, { option: "Decline" }), { action: "decline" });
		const n = { type: "object", properties: { n: { type: "integer" } } };
		assert.deepEqual(answerToResult({ mode: "form", requestedSchema: n }, {}, { text: "4" }), {
			action: "accept",
			content: { n: 4 },
		});
	});
});

describe("elicitation: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let app: HelmClient | undefined;
	const clock = new ManualClock();

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-elicit-"));
	});
	afterEach(async () => {
		await app?.close();
		app = undefined;
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup() {
		const world = new FakePiWorld();
		h = await boot(home, { world, clock, plugins: [elicitationPlugin()] });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const crew = await h.child("thread", thread.id);
		const agent = await h.child("agent", "board-agent");
		app = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli", client: { name: "helm-app" } },
			reconnect: false,
		});
		return { h, world, crew, agent, app, threadId: thread.id };
	}

	const open = (c: HelmClient) =>
		c.request("elicitation.open", {
			server: "hub",
			mode: "url",
			message: "Approve desk_add_comment?",
			url: "https://hub.example/approve/1",
		});

	it("opens an item owned by the thread; the answer goes to the thread, not the agent", async () => {
		const { h, world, crew, app, threadId } = await setup();
		const before = world.live().flatMap((c) => c.received.map((r) => r.text)).length;
		const { itemId } = await open(crew);
		const item = h.digests.current("board").needsYou.find((i) => i.id === itemId);
		assert.ok(item);
		assert.equal(item.text, "hub: Approve desk_add_comment?");
		assert.equal(item.link, "https://hub.example/approve/1");
		assert.deepEqual(item.elicitation, { threadId, server: "hub", mode: "url" });

		const answered = await app.request("needsYou.answer", { itemId, option: "Open approval" });
		assert.equal(answered.item.answer?.option, "Open approval");
		const event = await h.event("elicitation.answered", (e) => e.itemId === itemId);
		assert.equal(event.threadId, threadId);
		assert.equal(event.action, "accept");
		await assert.rejects(app.request("needsYou.answer", { itemId, option: "Decline" }), isCode(ErrorCode.InvalidState));
		const after = world.live().flatMap((c) => c.received.map((r) => r.text));
		assert.ok(!after.slice(before).some((t) => /Approve desk_add_comment/.test(t)), "no [helm] message to the agent");

		assert.deepEqual(await crew.request("elicitation.close", { itemId, outcome: "resolved" }), { closed: true });
		assert.ok(!h.digests.current("board").needsYou.some((i) => i.id === itemId));
		assert.deepEqual(await crew.request("elicitation.close", { itemId, outcome: "resolved" }), { closed: false });
	});

	it("only the waiting thread closes its item; other items still answer the agent", async () => {
		const { h, crew, agent, app } = await setup();
		const { itemId } = await open(crew);
		await assert.rejects(
			agent.request("elicitation.close", { itemId, outcome: "dropped" }),
			isCode(ErrorCode.Forbidden),
		);
		await assert.rejects(
			crew.request("elicitation.open", { threadId: "board-agent", server: "s", mode: "url", message: "m", url: "u" }),
			isCode(ErrorCode.Forbidden),
		);
		await assert.rejects(agent.request("needsYou.answer", { itemId, option: "Decline" }), isCode(ErrorCode.Forbidden));
		assert.ok(h.digests.current("board").needsYou.some((i) => i.id === itemId));

		const { itemId: q } = await agent.request("digest.needsYou", { add: { text: "Which colour?" } });
		assert.ok(q);
		const plain = await app.request("needsYou.answer", { itemId: q, text: "blue" });
		assert.equal(plain.item.answer?.text, "blue");
		assert.equal(h.eventsOf("elicitation.answered").length, 0);
	});

	it("drops the item at expiresAt and when the thread ends", async () => {
		const { h, crew, threadId } = await setup();
		const { itemId } = await crew.request("elicitation.open", {
			server: "s",
			mode: "form",
			message: "Name?",
			requestedSchema: { type: "object", properties: { name: { type: "string" } } },
			expiresAt: new Date(clock.now() + 60_000).toISOString(),
		});
		const item = h.digests.current("board").needsYou.find((i) => i.id === itemId);
		assert.notEqual(item?.allowText, false);
		await clock.advance(61_000);
		await waitFor(() => !h.digests.current("board").needsYou.some((i) => i.id === itemId));
		const record = h.digests.history("board").find((r) => r.itemId === itemId);
		assert.equal(record?.outcome, "dropped");

		const second = await open(crew);
		await h.client.request("thread.stop", { threadId });
		await waitFor(() => !h.digests.current("board").needsYou.some((i) => i.id === second.itemId));
	});
});
