/**
 * UI questions from the Helm app are answered in a light read-only session on `models.question`,
 * not by the agent; UI change annotations still go to the agent.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const QUESTION =
	"UI question from the Helm app: the user asks about one place in Helm's own UI.\nAnswer the question in your reply.\n1. What is this button?";

describe("supervisor: UI questions", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-uiq-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("a UI question is answered by a light session on the configured model, linked to the message id", async () => {
		const world = new FakePiWorld({ respond: ({ text }) => `answer: ${text.slice(0, 11)}` });
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const agentChild = world.children.find((c) => c.options.sessionFile.includes("board"));
		const before = world.children.length;

		const sent = await h.client.request("agent.send", { agentId: "board", text: QUESTION, messageId: "q1" });
		assert.equal(sent.delivery, "started");
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === "q1");
		assert.equal(reply.agentId, "board");
		assert.equal(reply.inReplyToUser, true);
		assert.equal(reply.text, "answer: UI question");

		const light = world.children.slice(before).find((c) => c.options.name?.startsWith("Helm question"));
		assert.ok(light, "a question session ran");
		assert.deepEqual(light.options.model, { provider: "pi-sub-anthropic", id: "claude-sonnet-5-5" });
		assert.equal(light.options.thinking, "low");
		assert.ok(light.options.extraArgs?.includes("read,grep,find,ls"));
		// The agent's own conversation never saw it.
		if (agentChild)
			assert.ok(!world.history(agentChild.options.sessionFile).some((m) => m.text.includes("UI question")));
		assert.equal(h.supervisor.thread("board-agent").state, "idle");
	});

	it("a UI change annotation still goes to the agent", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const text = "UI annotations from the Helm app (1): the user marked one place in Helm's own UI to fix or change.";
		await h.client.request("agent.send", { agentId: "board", text, messageId: "c1" });
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === "c1");
		assert.equal(reply.threadId, "board-agent");
		assert.ok(!world.children.some((c) => c.options.name?.startsWith("Helm question")));
	});
});
