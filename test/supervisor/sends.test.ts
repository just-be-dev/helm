/**
 * User messages to captains: captain.send idempotency, a new captain's first message, and
 * routing corrections.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const userTexts = (h: Harness, captainId: string): string[] =>
	h.world
		.history(h.ctx.store.sessionFileFor(captainId, `${captainId}-captain`))
		.filter((item) => item.role === "user")
		.map((item) => item.text);

describe("supervisor: user messages to captains", () => {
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

	it("captain.send is idempotent on messageId per captain: retries, concurrent duplicates, and after a restart", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await h.client.request("captain.create", { name: "Warp", purpose: "q" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");

		const first = await h.client.request("captain.send", { captainId: "board", text: "fix it", messageId: "x1" });
		assert.equal(first.delivery, "started");
		assert.equal(first.duplicate, undefined);
		const again = await h.client.request("captain.send", { captainId: "board", text: "fix it", messageId: "x1" });
		assert.deepEqual(again, { ...first, duplicate: true });

		// Two identical requests at once, the first still being delivered: one delivery.
		const hold = deferred();
		world.respond = async ({ text }) => {
			if (text === "slow") await hold.promise;
			return `ok: ${text}`;
		};
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const [a, b] = await Promise.all([
			h.client.request("captain.send", { captainId: "board", text: "slow", messageId: "c1" }),
			h.client.request("captain.send", { captainId: "board", text: "slow", messageId: "c1" }),
		]);
		assert.deepEqual([a.duplicate, b.duplicate].sort(), [true, undefined].sort());
		assert.equal(a.delivery, b.delivery);
		hold.resolve();
		await h.event("captain.reply", (e) => e.inReplyTo === "c1");

		// The same id to another captain (a routing correction) is a new message.
		const warp = await h.client.request("captain.send", { captainId: "warp", text: "fix it", messageId: "x1" });
		assert.equal(warp.duplicate, undefined);
		await h.event("captain.reply", (e) => e.captainId === "warp" && e.inReplyTo === "x1");

		const board = (e: { captainId: string; messageId: string; source: string }, id: string) =>
			e.captainId === "board" && e.messageId === id && e.source === "user";
		assert.equal(h.eventsOf("captain.message").filter((e) => board(e, "x1")).length, 1);
		assert.equal(h.eventsOf("captain.message").filter((e) => board(e, "c1")).length, 1);
		assert.equal(userTexts(h, "board").filter((t) => t === "fix it").length, 1);
		assert.equal(userTexts(h, "board").filter((t) => t === "slow").length, 1);
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");

		// After a restart helmd still knows the ids (from events.jsonl).
		await h.close();
		h = await boot(home, { world });
		const afterRestart = await h.client.request("captain.send", {
			captainId: "board",
			text: "fix it",
			messageId: "x1",
		});
		assert.equal(afterRestart.duplicate, true);
		assert.equal(afterRestart.delivery, "started");
		const fresh = await h.client.request("captain.send", { captainId: "board", text: "new", messageId: "x2" });
		assert.equal(fresh.duplicate, undefined);
		await h.event("captain.reply", (e) => e.inReplyTo === "x2");
		assert.equal(userTexts(h, "board").filter((t) => t === "fix it").length, 1);
	});

	it("a send that Pi refused but helm kept counts as accepted; one refused by helm can be retried", async () => {
		const world = new FakePiWorld({ failStart: () => "no pi" });
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await assert.rejects(
			h.client.request("captain.send", { captainId: "board", text: "hi", messageId: "k1" }),
			(e: HelmError) => e.code === ErrorCode.PiError,
		);
		const retry = await h.client.request("captain.send", { captainId: "board", text: "hi", messageId: "k1" });
		assert.equal(retry.duplicate, true);
		assert.equal(retry.delivery, "waiting");
		assert.equal(h.supervisor.pendingFor("board-captain").deferred.filter((d) => d.messageId === "k1").length, 1);

		await h.client.request("captain.archive", { captainId: "board" });
		// A retry of a message the captain already has is still a duplicate.
		assert.equal(
			(await h.client.request("captain.send", { captainId: "board", text: "hi", messageId: "k1" })).duplicate,
			true,
		);
		await assert.rejects(
			h.client.request("captain.send", { captainId: "board", text: "later", messageId: "k2" }),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
		await h.client.request("captain.unarchive", { captainId: "board" });
		world.failStart = undefined;
		const accepted = await h.client.request("captain.send", { captainId: "board", text: "later", messageId: "k2" });
		assert.equal(accepted.duplicate, undefined);
	});

	it("captain.create delivers firstMessage as the user's message, after helm's setup note", async () => {
		h = await boot(home);
		const created = await h.client.request("captain.create", {
			name: "Board",
			purpose: "Run the board app.",
			firstMessage: "  Start with the flaky e2e test.  ",
			messageId: "first-1",
		});
		assert.equal(created.messageId, "first-1");
		assert.equal(created.delivery, "started");
		const msg = await h.event("captain.message", (e) => e.captainId === "board");
		assert.equal(msg.source, "user");
		assert.equal(msg.messageId, "first-1");
		assert.equal(msg.text, "Start with the flaky e2e test.");
		const reply = await h.event("captain.reply", (e) => e.captainId === "board");
		assert.equal(reply.inReplyToUser, true);
		assert.equal(reply.inReplyTo, "first-1");
		const [delivered] = userTexts(h, "board");
		assert.ok(delivered?.startsWith('[helm] You are the new captain "Board"'));
		assert.match(delivered ?? "", /Get set up: write your rules/);
		assert.ok(delivered?.endsWith("The user's first message:\n\nStart with the flaky e2e test."));
		// The id is taken: a retry of the same message is not delivered again.
		const retry = await h.client.request("captain.send", { captainId: "board", text: "x", messageId: "first-1" });
		assert.equal(retry.duplicate, true);

		// Without a firstMessage: only the setup note, as helm's own message; an id is generated otherwise.
		const plain = await h.client.request("captain.create", { name: "Warp", purpose: "q" });
		assert.equal(plain.messageId, undefined);
		const sys = await h.event("captain.message", (e) => e.captainId === "warp");
		assert.equal(sys.source, "system");
		assert.ok(sys.text.startsWith("[helm] "));
		assert.equal((await h.event("captain.reply", (e) => e.captainId === "warp")).inReplyToUser, false);
		const generated = await h.client.request("captain.create", { name: "Docs", purpose: "d", firstMessage: "hi" });
		assert.ok(generated.messageId);
	});

	it("routing.correct resends with the original mode, tells the old captain, and follows earlier corrections", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		for (const name of ["Board", "Warp", "Docs"]) await h.client.request("captain.create", { name, purpose: "p" });
		await waitFor(() => h?.eventsOf("captain.reply").length === 3);
		await h.client.request("routing.log", {
			record: { messageId: "u1", text: "fix the flaky test", step: "classifier", target: "board", mode: "steer" },
		});
		await h.client.request("captain.send", { captainId: "board", text: "fix the flaky test", messageId: "u1" });
		await h.event("captain.reply", (e) => e.captainId === "board" && e.inReplyTo === "u1");

		const moved = await h.client.request("routing.correct", { messageId: "u1", toCaptainId: "warp" });
		assert.equal(moved.record.fromCaptainId, "board");
		assert.equal(moved.mode, "steer");
		assert.equal(moved.send?.messageId, "u1");
		assert.equal(moved.send?.duplicate, undefined);
		assert.equal(moved.fromNotified, true);
		const toWarp = await h.event("captain.message", (e) => e.captainId === "warp" && e.messageId === "u1");
		assert.equal(toWarp.mode, "steer");
		assert.equal(toWarp.source, "user");
		const isMovedNote = (e: { source: string; text: string }) =>
			e.source === "system" && e.text.startsWith("[helm] The user moved");
		const note = await h.event("captain.message", (e) => e.captainId === "board" && isMovedNote(e));
		assert.equal(note.mode, "steer");
		assert.equal(
			note.text,
			'[helm] The user moved their message "fix the flaky test" to captain Warp. It was not for you: stop any work you started for it (stop or archive crew threads you started for it) and do not reply about it.',
		);
		const noteReply = await h.event("captain.reply", (e) => e.captainId === "board" && e.text.includes("moved"));
		assert.equal(noteReply.inReplyToUser, false);

		// A second /reroute of the same message moves it from where it is now.
		const again = await h.client.request("routing.correct", { messageId: "u1", toCaptainId: "docs" });
		assert.equal(again.record.fromCaptainId, "warp");
		await h.event("captain.message", (e) => e.captainId === "warp" && isMovedNote(e));
		assert.equal(h.eventsOf("captain.message").filter((e) => e.captainId === "board" && isMovedNote(e)).length, 1);

		// Moving it to where it already is delivers nothing and tells no one.
		const same = await h.client.request("routing.correct", { messageId: "u1", toCaptainId: "docs" });
		assert.equal(same.send?.duplicate, true);
		assert.equal(same.fromNotified, undefined);
		assert.equal(h.eventsOf("captain.message").filter((e) => e.captainId === "docs" && e.messageId === "u1").length, 1);

		// A resend that fails writes no correction.
		await h.client.request("captain.create", { name: "Old", purpose: "o" });
		await h.client.request("captain.archive", { captainId: "old" });
		await assert.rejects(
			h.client.request("routing.correct", { messageId: "u1", toCaptainId: "old" }),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
		const corrections = await h.client.request("routing.recent", { kind: "correction" });
		assert.deepEqual(
			corrections.records.map((r) => (r.kind === "correction" ? [r.fromCaptainId, r.toCaptainId] : [])),
			[
				["board", "warp"],
				["warp", "docs"],
				["docs", "docs"],
			],
		);
	});

	it("routing.correct with part moves one part of a split message, framed again for its new captain", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		for (const name of ["Board", "Warp", "Docs"]) await h.client.request("captain.create", { name, purpose: "p" });
		await waitFor(() => h?.eventsOf("captain.reply").length === 3);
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
			await h.client.request("captain.send", { captainId: p.target, text: `framed ${i + 1}`, messageId: "s1" });
		}
		await h.event("captain.reply", (e) => e.captainId === "warp" && e.inReplyTo === "s1");

		await assert.rejects(
			h.client.request("routing.correct", { messageId: "s1", toCaptainId: "docs", part: 3 }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
		const moved = await h.client.request("routing.correct", { messageId: "s1", toCaptainId: "docs", part: 2 });
		assert.equal(moved.record.fromCaptainId, "warp");
		assert.equal(moved.record.part, 2);
		assert.equal(moved.record.text, "bump the deps.");
		const toDocs = await h.event("captain.message", (e) => e.captainId === "docs" && e.messageId === "s1");
		assert.equal(
			toDocs.text,
			`You were addressed in a message that also went to Board. Do only your part; that captain handles the rest.\n\nYour part:\nbump the deps.\n\nFull message, for context:\n${message}`,
		);
		const note = await h.event(
			"captain.message",
			(e) => e.captainId === "warp" && e.source === "system" && e.text.startsWith("[helm] The user moved"),
		);
		assert.match(note.text, /moved one part of their split message, "bump the deps\.", to captain Docs/u);
		assert.equal(
			h.eventsOf("captain.message").some((e) => e.captainId === "board" && e.text.startsWith("[helm] The user moved")),
			false,
		);

		// Part 1 to the captain that now holds part 2: a new delivery under the same id, naming no one else.
		const merged = await h.client.request("routing.correct", { messageId: "s1", toCaptainId: "docs", part: 1 });
		assert.equal(merged.record.fromCaptainId, "board");
		assert.equal(merged.send?.duplicate, undefined);
		const second = await h.event(
			"captain.message",
			(e) => e.captainId === "docs" && e.messageId === "s1" && e.text.includes("Your part:\nfix the modal wrap"),
		);
		assert.match(second.text, /^You were addressed in a message that had parts for several captains/u);
	});
});
