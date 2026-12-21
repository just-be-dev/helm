/**
 * UI questions from the Helm app are answered in a light read-only session on `models.question`,
 * not by the agent; UI change annotations still go to the agent.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { DaemonContext } from "../../src/daemon/context.ts";
import { answerUiQuestion } from "../../src/daemon/supervisor/ui-questions.ts";
import { DEFAULT_CONFIG } from "../../src/protocol/config.ts";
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
		assert.deepEqual(light.options.model, { provider: "anthropic", id: "claude-sonnet-5-6" });
		assert.equal(light.options.thinking, "low");
		// Read-only tools only, never bash, and the allowlist comes last so nothing overrides it.
		const args = light.options.extraArgs ?? [];
		const tools = args[args.lastIndexOf("--tools") + 1]?.split(",") ?? [];
		assert.deepEqual(tools, ["read", "grep", "find", "ls"]);
		assert.ok(!tools.includes("bash"));
		assert.ok(args[args.lastIndexOf("--exclude-tools") + 1]?.split(",").includes("bash"));
		// Extensions stay on (pi-sub-anthropic is an extension provider); Helm's own extension registers nothing.
		assert.ok(!args.includes("--no-extensions"));
		assert.equal(light.options.env?.HELM_ROLE, "");
		for (const flag of ["--no-mcp", "--no-skills", "--no-context-files"]) assert.ok(args.includes(flag), flag);
		// The agent's own conversation never saw it.
		if (agentChild)
			assert.ok(!world.history(agentChild.options.sessionFile).some((m) => m.text.includes("UI question")));
		assert.equal(h.supervisor.thread("board-agent").state, "idle");
	});

	it("a question model without credentials falls back to the agent's model; one warning", async () => {
		const world = new FakePiWorld({
			respond: ({ child }) =>
				child.options.model?.provider === "pi-sub-anthropic"
					? { text: "", error: "No API key found for pi-sub-anthropic." }
					: "fallback answer",
		});
		const warnings: string[] = [];
		const published: Array<Record<string, unknown>> = [];
		const config = {
			...DEFAULT_CONFIG,
			models: { ...DEFAULT_CONFIG.models, question: "pi-sub-anthropic/claude-sonnet-5-5" },
		};
		// SAFETY: answerUiQuestion only uses config, piChildFactory, paths, log and publish.
		const ctx = {
			config: () => config,
			piChildFactory: world.factory,
			paths: { attachments: home },
			log: { info: () => undefined, warn: (m: string) => warnings.push(m) },
			publish: (e: Record<string, unknown>) => published.push(e),
		} as unknown as DaemonContext;
		// SAFETY: the session reads id, name, purpose, model and profile of the agent.
		const agent = {
			id: "board",
			name: "Board",
			purpose: "p",
			model: { provider: "anthropic", id: "claude-opus-5-5" },
		} as unknown as Parameters<typeof answerUiQuestion>[1]["agent"];
		for (const id of ["a", "b"])
			await answerUiQuestion(ctx, { agent, threadId: "board-agent", cwd: home, text: QUESTION, messageId: id });
		assert.deepEqual(
			published.map((e) => e.text),
			["fallback answer", "fallback answer"],
		);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /Helper models/);
		assert.deepEqual(world.children.at(-1)?.options.model, { provider: "anthropic", id: "claude-opus-5-5" });
	});

	it("a question that runs past the hard timeout is stopped and answered with an error", async () => {
		const world = new FakePiWorld({ respond: () => ({ text: "late", delayMs: 60_000 }) });
		const published: Array<Record<string, unknown>> = [];
		// SAFETY: answerUiQuestion only uses config, piChildFactory, paths.attachments, log and publish.
		const ctx = {
			config: () => DEFAULT_CONFIG,
			piChildFactory: world.factory,
			paths: { attachments: home },
			log: { info: () => undefined, warn: () => undefined },
			publish: (e: Record<string, unknown>) => published.push(e),
		} as unknown as DaemonContext;
		// SAFETY: the session reads only id, name and purpose of the agent.
		const agent = { id: "board", name: "Board", purpose: "p" } as unknown as Parameters<
			typeof answerUiQuestion
		>[1]["agent"];
		await answerUiQuestion(ctx, { agent, threadId: "board-agent", cwd: home, text: QUESTION, messageId: "t1" }, 50);
		assert.equal(published.length, 1);
		assert.equal(published[0]?.inReplyTo, "t1");
		assert.match(String(published[0]?.error), /no answer within/);
		assert.equal(world.children[0]?.status, "exited");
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
