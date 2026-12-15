/**
 * User messages to agents: agent.send idempotency, a new agent's first message, and
 * routing corrections.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const userTexts = (h: Harness, agentId: string): string[] =>
	h.world
		.history(h.ctx.store.sessionFileFor(agentId, `${agentId}-agent`))
		.filter((item) => item.role === "user")
		.map((item) => item.text);

describe("supervisor: user messages to agents", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-snd-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("agent.send is idempotent on messageId per agent: retries, concurrent duplicates, and after a restart", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("agent.create", { name: "Warp", purpose: "q" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");

		const first = await h.client.request("agent.send", { agentId: "board", text: "fix it", messageId: "x1" });
		assert.equal(first.delivery, "started");
		assert.equal(first.duplicate, undefined);
		const again = await h.client.request("agent.send", { agentId: "board", text: "fix it", messageId: "x1" });
		assert.deepEqual(again, { ...first, duplicate: true });

		// Two identical requests at once, the first still being delivered: one delivery.
		const hold = deferred();
		world.respond = async ({ text }) => {
			if (text === "slow") await hold.promise;
			return `ok: ${text}`;
		};
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const [a, b] = await Promise.all([
			h.client.request("agent.send", { agentId: "board", text: "slow", messageId: "c1" }),
			h.client.request("agent.send", { agentId: "board", text: "slow", messageId: "c1" }),
		]);
		assert.deepEqual([a.duplicate, b.duplicate].sort(), [true, undefined].sort());
		assert.equal(a.delivery, b.delivery);
		hold.resolve();
		await h.event("agent.reply", (e) => e.inReplyTo === "c1");

		// The same id to another agent (a routing correction) is a new message.
		const warp = await h.client.request("agent.send", { agentId: "warp", text: "fix it", messageId: "x1" });
		assert.equal(warp.duplicate, undefined);
		await h.event("agent.reply", (e) => e.agentId === "warp" && e.inReplyTo === "x1");

		const board = (e: { agentId: string; messageId: string; source: string }, id: string) =>
			e.agentId === "board" && e.messageId === id && e.source === "user";
		assert.equal(h.eventsOf("agent.message").filter((e) => board(e, "x1")).length, 1);
		assert.equal(h.eventsOf("agent.message").filter((e) => board(e, "c1")).length, 1);
		assert.equal(userTexts(h, "board").filter((t) => t === "fix it").length, 1);
		assert.equal(userTexts(h, "board").filter((t) => t === "slow").length, 1);
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");

		// After a restart helmd still knows the ids (from events.jsonl).
		await h.close();
		h = await boot(home, { world });
		const afterRestart = await h.client.request("agent.send", {
			agentId: "board",
			text: "fix it",
			messageId: "x1",
		});
		assert.equal(afterRestart.duplicate, true);
		assert.equal(afterRestart.delivery, "started");
		const fresh = await h.client.request("agent.send", { agentId: "board", text: "new", messageId: "x2" });
		assert.equal(fresh.duplicate, undefined);
		await h.event("agent.reply", (e) => e.inReplyTo === "x2");
		assert.equal(userTexts(h, "board").filter((t) => t === "fix it").length, 1);
	});

	it("a send that Pi refused but helm kept counts as accepted; one refused by helm can be retried", async () => {
		const world = new FakePiWorld({ failStart: () => "no pi" });
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await assert.rejects(
			h.client.request("agent.send", { agentId: "board", text: "hi", messageId: "k1" }),
			(e: HelmError) => e.code === ErrorCode.PiError,
		);
		const retry = await h.client.request("agent.send", { agentId: "board", text: "hi", messageId: "k1" });
		assert.equal(retry.duplicate, true);
		assert.equal(retry.delivery, "waiting");
		assert.equal(h.supervisor.pendingFor("board-agent").deferred.filter((d) => d.messageId === "k1").length, 1);

		await h.client.request("agent.archive", { agentId: "board" });
		// A retry of a message the agent already has is still a duplicate.
		assert.equal(
			(await h.client.request("agent.send", { agentId: "board", text: "hi", messageId: "k1" })).duplicate,
			true,
		);
		await assert.rejects(
			h.client.request("agent.send", { agentId: "board", text: "later", messageId: "k2" }),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
		await h.client.request("agent.unarchive", { agentId: "board" });
		world.failStart = undefined;
		const accepted = await h.client.request("agent.send", { agentId: "board", text: "later", messageId: "k2" });
		assert.equal(accepted.duplicate, undefined);
	});

	it("a message kept after Pi refused it shows the error and goes out again after a restart", async () => {
		const world = new FakePiWorld({ failStart: () => "No API key found for pi-sub-anthropic" });
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Warp", purpose: "p" });
		await assert.rejects(h.client.request("agent.send", { agentId: "warp", text: "hi", messageId: "w1" }));
		const digest = h.ctx.store.agentDigests().find((d) => d.agentId === "warp");
		assert.equal(digest?.agentThreadState, "error");
		assert.match(digest?.agentThreadError ?? "", /No API key found for pi-sub-anthropic/);
		assert.ok(h.supervisor.pendingFor("warp-agent").deferred.some((d) => d.messageId === "w1"));

		// The cause is fixed and helmd restarts: the kept message is delivered without a new one.
		await h.close();
		world.failStart = undefined;
		h = await boot(home, { world });
		await h.event("agent.reply", (e) => e.agentId === "warp");
		const texts = userTexts(h, "warp");
		assert.equal(texts.length, 1, "one run took the kept messages");
		assert.match(texts[0] ?? "", /\bhi$/);
		assert.equal(h.ctx.store.agentDigests().find((d) => d.agentId === "warp")?.agentThreadError, undefined);
	});

	it("agent.create delivers firstMessage as the user's message, after helm's setup note", async () => {
		h = await boot(home);
		const created = await h.client.request("agent.create", {
			name: "Board",
			purpose: "Run the board app.",
			firstMessage: "  Start with the flaky e2e test.  ",
			messageId: "first-1",
		});
		assert.equal(created.messageId, "first-1");
		assert.equal(created.delivery, "started");
		const msg = await h.event("agent.message", (e) => e.agentId === "board");
		assert.equal(msg.source, "user");
		assert.equal(msg.messageId, "first-1");
		assert.equal(msg.text, "Start with the flaky e2e test.");
		const reply = await h.event("agent.reply", (e) => e.agentId === "board");
		assert.equal(reply.inReplyToUser, true);
		assert.equal(reply.inReplyTo, "first-1");
		const [delivered] = userTexts(h, "board");
		assert.ok(delivered?.startsWith('[helm] You are the new agent "Board"'));
		assert.match(delivered ?? "", /Get set up: write your rules/);
		assert.ok(delivered?.endsWith("The user's first message:\n\nStart with the flaky e2e test."));
		// The id is taken: a retry of the same message is not delivered again.
		const retry = await h.client.request("agent.send", { agentId: "board", text: "x", messageId: "first-1" });
		assert.equal(retry.duplicate, true);

		// Without a firstMessage: only the setup note, as helm's own message; an id is generated otherwise.
		const plain = await h.client.request("agent.create", { name: "Warp", purpose: "q" });
		assert.equal(plain.messageId, undefined);
		const sys = await h.event("agent.message", (e) => e.agentId === "warp");
		assert.equal(sys.source, "system");
		assert.ok(sys.text.startsWith("[helm] "));
		assert.equal((await h.event("agent.reply", (e) => e.agentId === "warp")).inReplyToUser, false);
		const generated = await h.client.request("agent.create", { name: "Docs", purpose: "d", firstMessage: "hi" });
		assert.ok(generated.messageId);
	});

	it("routing.correct resends with the original mode, tells the old agent, and follows earlier corrections", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		for (const name of ["Board", "Warp", "Docs"]) await h.client.request("agent.create", { name, purpose: "p" });
		await waitFor(() => h?.eventsOf("agent.reply").length === 3);
		await h.client.request("routing.log", {
			record: { messageId: "u1", text: "fix the flaky test", step: "classifier", target: "board", mode: "steer" },
		});
		await h.client.request("agent.send", { agentId: "board", text: "fix the flaky test", messageId: "u1" });
		await h.event("agent.reply", (e) => e.agentId === "board" && e.inReplyTo === "u1");

		const moved = await h.client.request("routing.correct", { messageId: "u1", toAgentId: "warp" });
		assert.equal(moved.record.fromAgentId, "board");
		assert.equal(moved.mode, "steer");
		assert.equal(moved.send?.messageId, "u1");
		assert.equal(moved.send?.duplicate, undefined);
		assert.equal(moved.fromNotified, true);
		const toWarp = await h.event("agent.message", (e) => e.agentId === "warp" && e.messageId === "u1");
		assert.equal(toWarp.mode, "steer");
		assert.equal(toWarp.source, "user");
		const isMovedNote = (e: { source: string; text: string }) =>
			e.source === "system" && e.text.startsWith("[helm] The user moved");
		const note = await h.event("agent.message", (e) => e.agentId === "board" && isMovedNote(e));
		assert.equal(note.mode, "steer");
		assert.equal(
			note.text,
			'[helm] The user moved their message "fix the flaky test" to agent Warp. It was not for you: stop any work you started for it (stop or archive threads you started for it) and do not reply about it.',
		);
		const noteReply = await h.event("agent.reply", (e) => e.agentId === "board" && e.text.includes("moved"));
		assert.equal(noteReply.inReplyToUser, false);

		// A second /reroute of the same message moves it from where it is now.
		const again = await h.client.request("routing.correct", { messageId: "u1", toAgentId: "docs" });
		assert.equal(again.record.fromAgentId, "warp");
		await h.event("agent.message", (e) => e.agentId === "warp" && isMovedNote(e));
		assert.equal(h.eventsOf("agent.message").filter((e) => e.agentId === "board" && isMovedNote(e)).length, 1);

		// Moving it to where it already is delivers nothing and tells no one.
		const same = await h.client.request("routing.correct", { messageId: "u1", toAgentId: "docs" });
		assert.equal(same.send?.duplicate, true);
		assert.equal(same.fromNotified, undefined);
		assert.equal(h.eventsOf("agent.message").filter((e) => e.agentId === "docs" && e.messageId === "u1").length, 1);

		// A resend that fails writes no correction.
		await h.client.request("agent.create", { name: "Old", purpose: "o" });
		await h.client.request("agent.archive", { agentId: "old" });
		await assert.rejects(
			h.client.request("routing.correct", { messageId: "u1", toAgentId: "old" }),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
		const corrections = await h.client.request("routing.recent", { kind: "correction" });
		assert.deepEqual(
			corrections.records.map((r) => (r.kind === "correction" ? [r.fromAgentId, r.toAgentId] : [])),
			[
				["board", "warp"],
				["warp", "docs"],
				["docs", "docs"],
			],
		);
	});

	it("routing.correct with part moves one part of a split message, framed again for its new agent", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		for (const name of ["Board", "Warp", "Docs"]) await h.client.request("agent.create", { name, purpose: "p" });
		await waitFor(() => h?.eventsOf("agent.reply").length === 3);
		const message = "@board fix the modal wrap. @warp bump the deps.";
		const parts = [
			{ target: "board", text: "fix the modal wrap." },
			{ target: "warp", text: "bump the deps." },
		];
		for (const [i, p] of parts.entries()) {
			await h.client.request("routing.log", {
				record: {
					messageId: "s1",
					text: p.text,
					step: "address",
					target: p.target,
					mode: "queue",
					part: i + 1,
					parts: 2,
					message,
				},
			});
			await h.client.request("agent.send", { agentId: p.target, text: `framed ${i + 1}`, messageId: "s1" });
		}
		await h.event("agent.reply", (e) => e.agentId === "warp" && e.inReplyTo === "s1");

		await assert.rejects(
			h.client.request("routing.correct", { messageId: "s1", toAgentId: "docs", part: 3 }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
		const moved = await h.client.request("routing.correct", { messageId: "s1", toAgentId: "docs", part: 2 });
		assert.equal(moved.record.fromAgentId, "warp");
		assert.equal(moved.record.part, 2);
		assert.equal(moved.record.text, "bump the deps.");
		const toDocs = await h.event("agent.message", (e) => e.agentId === "docs" && e.messageId === "s1");
		assert.equal(
			toDocs.text,
			`You were addressed in a message that also went to Board. Do only your part; that agent handles the rest.\n\nYour part:\nbump the deps.\n\nFull message, for context:\n${message}`,
		);
		const note = await h.event(
			"agent.message",
			(e) => e.agentId === "warp" && e.source === "system" && e.text.startsWith("[helm] The user moved"),
		);
		assert.match(note.text, /moved one part of their split message, "bump the deps\.", to agent Docs/u);
		assert.equal(
			h.eventsOf("agent.message").some((e) => e.agentId === "board" && e.text.startsWith("[helm] The user moved")),
			false,
		);

		// Part 1 to the agent that now holds part 2: a new delivery under the same id, naming no one else.
		const merged = await h.client.request("routing.correct", { messageId: "s1", toAgentId: "docs", part: 1 });
		assert.equal(merged.record.fromAgentId, "board");
		assert.equal(merged.send?.duplicate, undefined);
		const second = await h.event(
			"agent.message",
			(e) => e.agentId === "docs" && e.messageId === "s1" && e.text.includes("Your part:\nfix the modal wrap"),
		);
		assert.match(second.text, /^You were addressed in a message that had parts for several agents/u);
	});
});
