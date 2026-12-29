/**
 * Open questions (DESIGN.md "Open questions"): an agent reply that defers to threads opens the user's
 * message; the turn that reads the thread's report answers it and reaches Dispatch; unrelated report
 * turns stay hidden; questions close when superseded or stale; `agent.answer` answers explicitly.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { interpretEvent } from "../../src/extension/dispatch/events.ts";
import { DispatchState } from "../../src/extension/dispatch/state.ts";
import { FakePiWorld, type FakeReply, type FakeTurnInput } from "../../src/pi-child/fake.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

type AgentTurn = (input: FakeTurnInput, agent: HelmClient) => FakeReply | Promise<FakeReply>;

describe("open questions", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-questions-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	/** An agent "Board" whose turns `agentTurn` answers; its threads answer "found it". */
	const start = async (agentTurn: AgentTurn) => {
		let agent: HelmClient | undefined;
		const world = new FakePiWorld({
			respond: async (input) => {
				if (roleOf(input.child) === "thread") return "found it: 42";
				if (!agent) return "ready";
				return agentTurn(input, agent);
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		agent = await h.child("agent", "board-agent");
		return h;
	};

	const isUser = (text: string) => text.includes("USER:");
	const isReport = (text: string) => text.includes("Lookup");
	const startThread = (agent: HelmClient) =>
		agent.request("thread.start", { name: "Lookup", task: "find the number", worktree: false });

	it("a deferring reply opens the question; the report turn answers it and shows in Dispatch", async () => {
		const h = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await startThread(agent);
				return "Checking with a thread.";
			}
			if (isReport(text)) return "The number is 42.";
			return "noted";
		});
		const sent = await h.client.request("agent.send", { agentId: "board", text: "USER: what is the number?" });
		const ack = await h.event("agent.reply", (e) => e.inReplyTo === sent.messageId);
		assert.equal(ack.question?.status, "open");
		assert.equal(ack.question?.messageId, sent.messageId);
		assert.equal(ack.question?.text, "USER: what is the number?");
		assert.deepEqual(ack.question?.threadIds, ["board-1"]);

		const answer = await h.event("agent.reply", (e) => e.question?.status === "answered");
		assert.equal(answer.inReplyToUser, false);
		assert.equal(answer.text, "The number is 42.");
		assert.equal(answer.question?.messageId, sent.messageId);
		assert.equal(answer.question?.ack, "Checking with a thread.");
		assert.deepEqual(h.supervisor.questions.list("board"), []);

		// Dispatch shows the answer (before this change it dropped every report turn).
		const state = new DispatchState();
		const shown = interpretEvent(answer, state);
		assert.equal(shown.length, 1);
		const reply = shown[0];
		assert.ok(reply?.type === "reply");
		assert.equal(reply.details.question?.status, "answered");
		assert.equal(reply.details.question?.messageId, sent.messageId);
	});

	it("a task made in a turn keeps the user messages the turn answers; other turns' tasks have none", async () => {
		const h = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await agent.request("task.plan", { tasks: [{ title: "Later", brief: "not yet" }] });
				await startThread(agent);
				return "Planned one, started one.";
			}
			if (isReport(text)) await agent.request("task.plan", { tasks: [{ title: "Follow-up", brief: "more" }] });
			return "noted";
		});
		await h.client.request("task.plan", { agentId: "board", tasks: [{ title: "Mine", brief: "by hand" }] });
		const sent = await h.client.request("agent.send", { agentId: "board", text: "USER: two things" });
		const made = async () => (await h.client.request("task.list", { agentId: "board", includeDone: true })).tasks;
		await waitFor(async () => (await made()).some((t) => t.task.title === "Follow-up"));
		const asked = Object.fromEntries((await made()).map((t) => [t.task.title, t.task.messageIds]));
		assert.deepEqual(asked, {
			Mine: undefined,
			Later: [sent.messageId],
			Lookup: [sent.messageId],
			"Follow-up": undefined,
		});
	});

	it("a report turn that answers no open question stays out of Dispatch", async () => {
		const h = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await startThread(agent);
				return "Started it.";
			}
			return "Noted the report.";
		});
		// The question opens and the first report answers it; a second report is unrelated.
		await h.client.request("agent.send", { agentId: "board", text: "USER: start the lookup" });
		await h.event("agent.reply", (e) => e.question?.status === "answered");
		const before = h.eventsOf("agent.reply").length;
		// The user writes to the thread directly: its report wakes the agent again.
		await h.client.request("thread.send", { threadId: "board-1", text: "again please" });
		await waitFor(() => h.eventsOf("agent.reply").length > before);
		const last = h.eventsOf("agent.reply").at(-1);
		assert.ok(last);
		assert.equal(last.question, undefined);
		assert.equal(last.inReplyToUser, false);
		assert.deepEqual(interpretEvent(last, new DispatchState()), []);
	});

	it("a report turn that defers again keeps the question open, with the new thread", async () => {
		let reports = 0;
		const h = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await startThread(agent);
				return "Checking.";
			}
			if (isReport(text) && reports++ === 0) {
				await agent.request("thread.send", { threadId: "board-1", text: "dig deeper" });
				return "Asked for more.";
			}
			return "Here it is: 42.";
		});
		const sent = await h.client.request("agent.send", { agentId: "board", text: "USER: the number?" });
		const answer = await h.event("agent.reply", (e) => e.question?.status === "answered");
		assert.equal(answer.question?.messageId, sent.messageId);
		assert.equal(answer.text, "Here it is: 42.");
		// The middle turn (it messaged thread again) carried no question and stayed hidden.
		const middle = h.eventsOf("agent.reply").find((e) => e.text === "Asked for more.");
		assert.ok(middle);
		assert.equal(middle.question, undefined);
	});

	it("a newer message answered directly supersedes an open question whose thread is done", async () => {
		const h = await start(async ({ text }, agent) => {
			if (text.includes("USER: first")) {
				await startThread(agent);
				return "Looking.";
			}
			if (isUser(text)) return "Sure, done.";
			return ""; // the report turn ends without text: no answer
		});
		const first = await h.client.request("agent.send", { agentId: "board", text: "USER: first" });
		await h.event("agent.reply", (e) => e.question?.status === "open");
		await waitFor(() => h.supervisor.thread("board-1").state === "idle" && h.eventsOf("agent.reply").length >= 3);
		assert.equal(h.supervisor.questions.list("board").length, 1);
		await h.client.request("agent.send", { agentId: "board", text: "USER: second" });
		const closed = await h.event("question.closed");
		assert.equal(closed.messageId, first.messageId);
		assert.equal(closed.reason, "superseded");
		assert.deepEqual(h.supervisor.questions.list("board"), []);
	});

	it("expires questions open too long", async () => {
		const h = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await startThread(agent);
				return "Looking.";
			}
			return "";
		});
		const sent = await h.client.request("agent.send", { agentId: "board", text: "USER: slow one" });
		await h.event("agent.reply", (e) => e.question?.status === "open");
		h.supervisor.expireQuestions(new Date(Date.now() + 1000), 60 * 60 * 1000);
		assert.equal(h.supervisor.questions.list("board").length, 1);
		h.supervisor.expireQuestions(new Date(Date.now() + 2 * 60 * 60 * 1000), 60 * 60 * 1000);
		const closed = await h.event("question.closed");
		assert.equal(closed.messageId, sent.messageId);
		assert.equal(closed.reason, "expired");
		assert.equal(closed.threadId, "board-agent");
	});

	it("agent.answer answers an open question explicitly; only the agent may", async () => {
		const h = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await startThread(agent);
				return "Looking.";
			}
			return "";
		});
		const sent = await h.client.request("agent.send", { agentId: "board", text: "USER: explicit" });
		await h.event("agent.reply", (e) => e.question?.status === "open");
		const agent = await h.child("agent", "board-agent");
		await assert.rejects(
			h.client.request("agent.answer", { agentId: "board", text: "x" }),
			/may not call agent.answer/,
		);
		const r = await agent.request("agent.answer", { text: "It is 42." });
		assert.equal(r.messageId, sent.messageId);
		const answer = await h.event("agent.reply", (e) => e.question?.status === "answered");
		assert.equal(answer.text, "It is 42.");
		await assert.rejects(agent.request("agent.answer", { text: "again" }), /no open question/);
	});

	it("keeps open questions across a helmd restart", async () => {
		const h1 = await start(async ({ text }, agent) => {
			if (isUser(text)) {
				await startThread(agent);
				return "Looking.";
			}
			return "";
		});
		await h1.client.request("agent.send", { agentId: "board", text: "USER: persisted" });
		await h1.event("agent.reply", (e) => e.question?.status === "open");
		await waitFor(() => h1.supervisor.thread("board-1").state === "idle");
		await h1.close();
		h = await boot(home, { world: new FakePiWorld() });
		assert.equal(h.supervisor.questions.list("board")[0]?.text, "USER: persisted");
	});
});
