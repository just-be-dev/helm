/**
 * MCP elicitation in helmd (plan elicit-v2 T2): `elicitation.open` adds a needs-you item owned by
 * the calling thread, the user's answer goes to that thread as `elicitation.answered`, and close,
 * expiry and the thread's end take the item off.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { elicitationPlugin } from "../../src/daemon/elicitation/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { type Digest, ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { boot, type Harness } from "../supervisor/harness.ts";
import { tempHome, waitFor } from "../helpers.ts";

const isCode = (code: number) => (e: HelmError) => e.code === code;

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
		const threadClient = await h.child("thread", thread.id);
		const agent = await h.child("agent", "board-agent");
		app = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli", client: { name: "helm-app" } },
			reconnect: false,
		});
		return { h, world, threadClient, agent, app, threadId: thread.id };
	}

	const open = (c: HelmClient) =>
		c.request("elicitation.open", {
			server: "hub",
			mode: "url",
			message: "Approve desk_add_comment?",
			url: "https://hub.example/approve/1",
		});

	it("opens an item owned by the thread; the answer goes to the thread, not the agent", async () => {
		const { h, world, threadClient, app, threadId } = await setup();
		const before = world.live().flatMap((c) => c.received.map((r) => r.text)).length;
		const { itemId } = await open(threadClient);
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

		assert.deepEqual(await threadClient.request("elicitation.close", { itemId, outcome: "resolved" }), {
			closed: true,
		});
		assert.ok(!h.digests.current("board").needsYou.some((i) => i.id === itemId));
		assert.deepEqual(await threadClient.request("elicitation.close", { itemId, outcome: "resolved" }), {
			closed: false,
		});
	});

	it("maps a form with the shared mapping: a bad answer is refused, a good one validated", async () => {
		const { h, threadClient, app } = await setup();
		const requestedSchema = { type: "object", properties: { n: { type: "integer", minimum: 1 } }, required: ["n"] };
		const { itemId } = await threadClient.request("elicitation.open", {
			server: "s",
			mode: "form",
			message: "How many?",
			requestedSchema,
		});
		const item = h.digests.current("board").needsYou.find((i) => i.id === itemId);
		assert.deepEqual(
			item?.options?.map((o) => o.label),
			["Decline"],
		);
		assert.match(item?.context ?? "", /integer/);
		await assert.rejects(app.request("needsYou.answer", { itemId, text: "zero" }), isCode(ErrorCode.InvalidParams));
		await assert.rejects(app.request("needsYou.answer", { itemId, text: "0" }), isCode(ErrorCode.InvalidParams));
		await app.request("needsYou.answer", { itemId, text: " 4 " });
		const event = await h.event("elicitation.answered", (e) => e.itemId === itemId);
		assert.equal(event.action, "accept");
		assert.deepEqual(event.content, { n: 4 });
	});

	it("keeps openLink and the elicitation field through storage and the agent's digest writes", async () => {
		const { h, threadClient, agent, threadId } = await setup();
		const { itemId } = await open(threadClient);
		const stored = () => {
			const file = JSON.parse(readFileSync(h.ctx.store.agentPaths("board").digestJson, "utf8")) as Digest;
			return [h.digests.current("board"), file].map((d) => d.needsYou.find((i) => i.id === itemId));
		};
		const check = (why: string) => {
			for (const item of stored()) {
				assert.equal(item?.options?.[0]?.openLink, true, `${why}: openLink`);
				assert.deepEqual(item?.elicitation, { threadId, server: "hub", mode: "url" }, `${why}: elicitation`);
				assert.equal(item?.link, "https://hub.example/approve/1", `${why}: link`);
			}
		};
		check("opened");
		// The agent adds another item, then rewrites its whole digest from what it last read.
		await agent.request("digest.needsYou", { add: { text: "Which colour?" } });
		check("after digest.needsYou");
		const digest = (await agent.request("digest.get", {})).agents[0]?.digest;
		assert.ok(digest);
		await agent.request("digest.set", { digest: { headline: "h", needsYou: digest.needsYou } });
		check("after digest.set with the item as read");
		// An agent that drops openLink, or rewrites the options, cannot change how the item answers.
		const stripped = digest.needsYou.map((i) =>
			i.id === itemId ? { id: i.id, text: i.text, options: [{ label: "Sure" }, { label: "Nope" }] } : i,
		);
		await agent.request("digest.set", { digest: { headline: "h", needsYou: stripped } });
		check("after digest.set with other options");
		assert.deepEqual(
			stored()[0]?.options?.map((o) => o.label),
			["Open approval", "Decline"],
		);
	});

	it("only the waiting thread closes its item; other items still answer the agent", async () => {
		const { h, threadClient, agent, app } = await setup();
		const { itemId } = await open(threadClient);
		await assert.rejects(
			agent.request("elicitation.close", { itemId, outcome: "dropped" }),
			isCode(ErrorCode.Forbidden),
		);
		await assert.rejects(
			threadClient.request("elicitation.open", {
				threadId: "board-agent",
				server: "s",
				mode: "url",
				message: "m",
				url: "u",
			}),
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
		const { h, threadClient, threadId } = await setup();
		const { itemId } = await threadClient.request("elicitation.open", {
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

		const second = await open(threadClient);
		await h.client.request("thread.stop", { threadId });
		await waitFor(() => !h.digests.current("board").needsYou.some((i) => i.id === second.itemId));
	});
});
