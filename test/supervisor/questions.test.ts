/**
 * Open questions (DESIGN.md "Open questions"): a captain reply that defers to crew opens the user's
 * message; the turn that reads the crew's report answers it and reaches Dispatch; unrelated report
 * turns stay hidden; questions close when superseded or stale; `captain.answer` answers explicitly.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { interpretEvent } from "../../src/extension/dispatch/events.ts";
import { DispatchState } from "../../src/extension/dispatch/state.ts";
import { FakePiWorld, type FakeReply, type FakeTurnInput } from "../../src/pi-child/fake.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

type CaptainTurn = (input: FakeTurnInput, captain: HelmClient) => FakeReply | Promise<FakeReply>;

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

	/** A captain "Board" whose turns `captainTurn` answers; its crew answer "found it". */
	const start = async (captainTurn: CaptainTurn) => {
		let captain: HelmClient | undefined;
		const world = new FakePiWorld({
			respond: async (input) => {
				if (roleOf(input.child) === "crew") return "found it: 42";
				if (!captain) return "ready";
				return captainTurn(input, captain);
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		captain = await h.child("captain", "board-captain");
		return h;
	};

	const isUser = (text: string) => text.includes("USER:");
	const isReport = (text: string) => text.includes("Lookup");
	const startCrew = (captain: HelmClient) =>
		captain.request("thread.start", { name: "Lookup", task: "find the number", worktree: false });

	it("a deferring reply opens the question; the report turn answers it and shows in Dispatch", async () => {
		const h = await start(async ({ text }, captain) => {
			if (isUser(text)) {
				await startCrew(captain);
				return "Checking with a crew thread.";
			}
			if (isReport(text)) return "The number is 42.";
			return "noted";
		});
		const sent = await h.client.request("captain.send", { captainId: "board", text: "USER: what is the number?" });
		const ack = await h.event("captain.reply", (e) => e.inReplyTo === sent.messageId);
		assert.equal(ack.question?.status, "open");
		assert.equal(ack.question?.messageId, sent.messageId);
		assert.equal(ack.question?.text, "USER: what is the number?");
		assert.deepEqual(ack.question?.threadIds, ["board-1"]);

		const answer = await h.event("captain.reply", (e) => e.question?.status === "answered");
		assert.equal(answer.inReplyToUser, false);
		assert.equal(answer.text, "The number is 42.");
		assert.equal(answer.question?.messageId, sent.messageId);
		assert.equal(answer.question?.ack, "Checking with a crew thread.");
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

	it("a report turn that answers no open question stays out of Dispatch", async () => {
		const h = await start(async ({ text }, captain) => {
			if (isUser(text)) {
				await startCrew(captain);
				return "Started it.";
			}
			return "Noted the report.";
		});
		// The question opens and the first report answers it; a second report is unrelated.
		await h.client.request("captain.send", { captainId: "board", text: "USER: start the lookup" });
		await h.event("captain.reply", (e) => e.question?.status === "answered");
		const before = h.eventsOf("captain.reply").length;
		// The user writes to the crew thread directly: its report wakes the captain again.
		await h.client.request("thread.send", { threadId: "board-1", text: "again please" });
		await waitFor(() => h.eventsOf("captain.reply").length > before);
		const last = h.eventsOf("captain.reply").at(-1);
		assert.ok(last);
		assert.equal(last.question, undefined);
		assert.equal(last.inReplyToUser, false);
		assert.deepEqual(interpretEvent(last, new DispatchState()), []);
	});

	it("a report turn that defers again keeps the question open, with the new thread", async () => {
		let reports = 0;
		const h = await start(async ({ text }, captain) => {
			if (isUser(text)) {
				await startCrew(captain);
				return "Checking.";
			}
			if (isReport(text) && reports++ === 0) {
				await captain.request("thread.send", { threadId: "board-1", text: "dig deeper" });
				return "Asked for more.";
			}
			return "Here it is: 42.";
		});
		const sent = await h.client.request("captain.send", { captainId: "board", text: "USER: the number?" });
		const answer = await h.event("captain.reply", (e) => e.question?.status === "answered");
		assert.equal(answer.question?.messageId, sent.messageId);
		assert.equal(answer.text, "Here it is: 42.");
		// The middle turn (it messaged crew again) carried no question and stayed hidden.
		const middle = h.eventsOf("captain.reply").find((e) => e.text === "Asked for more.");
		assert.ok(middle);
		assert.equal(middle.question, undefined);
	});

	it("a newer message answered directly supersedes an open question whose crew is done", async () => {
		const h = await start(async ({ text }, captain) => {
			if (text.includes("USER: first")) {
				await startCrew(captain);
				return "Looking.";
			}
			if (isUser(text)) return "Sure, done.";
			return ""; // the report turn ends without text: no answer
		});
		const first = await h.client.request("captain.send", { captainId: "board", text: "USER: first" });
		await h.event("captain.reply", (e) => e.question?.status === "open");
		await waitFor(() => h.supervisor.thread("board-1").state === "idle" && h.eventsOf("captain.reply").length >= 3);
		assert.equal(h.supervisor.questions.list("board").length, 1);
		await h.client.request("captain.send", { captainId: "board", text: "USER: second" });
		const closed = await h.event("question.closed");
		assert.equal(closed.messageId, first.messageId);
		assert.equal(closed.reason, "superseded");
		assert.deepEqual(h.supervisor.questions.list("board"), []);
	});

	it("expires questions open too long", async () => {
		const h = await start(async ({ text }, captain) => {
			if (isUser(text)) {
				await startCrew(captain);
				return "Looking.";
			}
			return "";
		});
		const sent = await h.client.request("captain.send", { captainId: "board", text: "USER: slow one" });
		await h.event("captain.reply", (e) => e.question?.status === "open");
		h.supervisor.expireQuestions(new Date(Date.now() + 1000), 60 * 60 * 1000);
		assert.equal(h.supervisor.questions.list("board").length, 1);
		h.supervisor.expireQuestions(new Date(Date.now() + 2 * 60 * 60 * 1000), 60 * 60 * 1000);
		const closed = await h.event("question.closed");
		assert.equal(closed.messageId, sent.messageId);
		assert.equal(closed.reason, "expired");
		assert.equal(closed.threadId, "board-captain");
	});

	it("captain.answer answers an open question explicitly; only the captain may", async () => {
		const h = await start(async ({ text }, captain) => {
			if (isUser(text)) {
				await startCrew(captain);
				return "Looking.";
			}
			return "";
		});
		const sent = await h.client.request("captain.send", { captainId: "board", text: "USER: explicit" });
		await h.event("captain.reply", (e) => e.question?.status === "open");
		const captain = await h.child("captain", "board-captain");
		await assert.rejects(
			h.client.request("captain.answer", { captainId: "board", text: "x" }),
			/may not call captain.answer/,
		);
		const r = await captain.request("captain.answer", { text: "It is 42." });
		assert.equal(r.messageId, sent.messageId);
		const answer = await h.event("captain.reply", (e) => e.question?.status === "answered");
		assert.equal(answer.text, "It is 42.");
		await assert.rejects(captain.request("captain.answer", { text: "again" }), /no open question/);
	});

	it("keeps open questions across a helmd restart", async () => {
		const h1 = await start(async ({ text }, captain) => {
			if (isUser(text)) {
				await startCrew(captain);
				return "Looking.";
			}
			return "";
		});
		await h1.client.request("captain.send", { captainId: "board", text: "USER: persisted" });
		await h1.event("captain.reply", (e) => e.question?.status === "open");
		await waitFor(() => h1.supervisor.thread("board-1").state === "idle");
		await h1.close();
		h = await boot(home, { world: new FakePiWorld() });
		assert.equal(h.supervisor.questions.list("board")[0]?.text, "USER: persisted");
	});
});
