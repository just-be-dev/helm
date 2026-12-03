/**
 * Answerable needs-you items: options on `digest.needsYou`, `needsYou.answer` (delivery to the
 * captain, roles, validation), and the open → answered → resolved transitions.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { checkNeedsYouAnswer } from "../../src/daemon/supervisor/handlers.ts";
import { needsYouAnswerMessage } from "../../src/daemon/supervisor/messages.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	ErrorCode,
	type HelmError,
	indexRecords,
	NEEDS_YOU_CONTEXT_MAX,
	type NeedsYouRecord,
	needsYouItemState,
} from "../../src/protocol/index.ts";
import { answerSummary, normalizeDigest } from "../../src/store/digest.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const isCode = (code: number) => (e: HelmError) => e.code === code;

describe("needs-you answers: pure parts", () => {
	const item = {
		id: "db",
		options: [{ label: "Blue/green" }, { label: "In place", description: "faster, 5 min downtime" }],
	};

	it("matches options case-insensitively and returns the item's label", () => {
		assert.deepEqual(checkNeedsYouAnswer(item, "blue/GREEN", undefined), { option: "Blue/green" });
		assert.deepEqual(checkNeedsYouAnswer(item, "In place", "  tonight  "), { option: "In place", text: "tonight" });
		assert.deepEqual(checkNeedsYouAnswer(item, undefined, "neither, wait"), { text: "neither, wait" });
	});

	it("refuses unknown options, options on items without any, text when allowText is false, and empty answers", () => {
		assert.throws(() => checkNeedsYouAnswer(item, "Rolling", undefined), /not one of/);
		assert.throws(() => checkNeedsYouAnswer({ id: "x" }, "Yes", undefined), /has no options/);
		assert.throws(() => checkNeedsYouAnswer({ ...item, allowText: false }, undefined, "hm"), /not free text/);
		assert.throws(() => checkNeedsYouAnswer(item, undefined, "   "), /pass option/);
		assert.throws(() => checkNeedsYouAnswer({ id: "x" }, undefined, undefined), /text is required/);
	});

	it("writes a [helm] message that quotes the item, the answer and the id, and says to resolve", () => {
		const text = needsYouAnswerMessage(
			{ id: "db", text: "Which migration?" },
			{ option: "Blue/green", text: "do it tonight" },
		);
		assert.match(text, /^\[helm\] The user answered your needs-you item `db`: "Which migration\?"/);
		assert.match(text, /They picked: \*\*Blue\/green\*\*/);
		assert.match(text, /> do it tonight/);
		assert.match(text, /resolve the item \(needs_you resolve, itemId `db`\)/);
		assert.equal(answerSummary({ option: "Blue/green", text: "do it\ntonight" }), "Blue/green — do it tonight");
	});

	it("keeps askedAt, options and the answer across a captain's digest replacement; rewording drops the answer", () => {
		const prev = normalizeDigest({
			headline: "h",
			needsYou: [
				{
					id: "db",
					text: "Which migration?",
					options: [{ label: "A" }, { label: "B" }],
					allowText: false,
					askedAt: "2026-01-01T00:00:00Z",
					answer: { option: "A", answeredAt: "2026-01-01T00:01:00Z", messageId: "m1" },
				} as never,
				{ id: "ok", text: "Approve?", askedAt: "2026-01-01T00:00:00Z" } as never,
			],
		});
		assert.equal(prev.needsYou[0]?.answer?.option, "A", "a stored digest keeps helmd's fields");
		// The captain's input (digest_set) without options, and with a forged answer.
		const next = normalizeDigest(
			{
				headline: "h2",
				needsYou: [
					{ id: "db", text: "Which migration?" },
					{ id: "ok", text: "Approve the plan?", answer: { text: "forged" } } as never,
					{ id: "new", text: "New one" },
				],
			},
			"2026-01-02T00:00:00Z",
			prev,
		);
		const [db, ok, fresh] = next.needsYou;
		assert.equal(db?.askedAt, "2026-01-01T00:00:00Z");
		assert.deepEqual(db?.options, [{ label: "A" }, { label: "B" }]);
		assert.equal(db?.allowText, false);
		assert.equal(db?.answer?.option, "A");
		assert.equal(ok?.answer, undefined, "reworded: a new question; input answers are ignored");
		assert.equal(ok?.askedAt, "2026-01-01T00:00:00Z");
		assert.equal(fresh?.askedAt, "2026-01-02T00:00:00Z");
	});

	it("keeps context and source across a digest replacement; new and reworded items get the new source", () => {
		const first = { threadId: "board-captain", entryId: "e1" };
		const prev = normalizeDigest(
			{
				headline: "h",
				needsYou: [
					{ id: "db", text: "Which migration?", context: "Why it matters.", source: first } as never,
					{ id: "ok", text: "Approve?", source: first } as never,
				],
			},
			"2026-01-01T00:00:00Z",
		);
		assert.deepEqual(prev.needsYou[0]?.source, first, "a stored digest keeps the source");
		assert.equal(prev.needsYou[0]?.context, "Why it matters.");
		const later = { threadId: "board-captain", entryId: "e9" };
		const next = normalizeDigest(
			{
				headline: "h",
				needsYou: [
					{ id: "db", text: "Which migration?", source: { threadId: "forged" } } as never,
					{ id: "ok", text: "Approve the plan?", context: "New context." },
					{ id: "new", text: "New one" },
				],
			},
			"2026-01-02T00:00:00Z",
			prev,
			later,
		);
		const [db, ok, fresh] = next.needsYou;
		assert.deepEqual(db?.source, first, "unchanged: where it was first asked; input sources are ignored");
		assert.equal(db?.context, "Why it matters.", "context kept when the input leaves it out");
		assert.deepEqual(ok?.source, later, "reworded: asked again");
		assert.equal(ok?.context, "New context.");
		assert.deepEqual(fresh?.source, later);
		assert.equal(fresh?.context, undefined);
	});
});

describe("needs-you answers: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-ny-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function bootBoard(world: FakePiWorld) {
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		return { h, captain: await h.child("captain", "board-captain") };
	}

	it("adds an item with options, delivers the answer to the captain, marks it answered, then resolves", async () => {
		const world = new FakePiWorld();
		const { h, captain } = await bootBoard(world);

		const added = await captain.request("digest.needsYou", {
			add: {
				id: "db",
				text: "Which migration strategy?",
				options: [{ label: "Blue/green", description: "no downtime, 2x cost for an hour" }, { label: "In place" }],
			},
		});
		const open = added.digest.needsYou[0];
		assert.equal(open?.id, "db");
		assert.equal(open?.options?.length, 2);
		assert.equal(open?.answer, undefined);
		assert.ok(open?.askedAt, "helmd stamps when it was asked");

		const answered = await h.client.request("needsYou.answer", {
			itemId: "db",
			option: "blue/green",
			text: "go ahead tonight",
		});
		assert.equal(answered.captainId, "board");
		assert.equal(answered.item.answer?.option, "Blue/green");
		assert.equal(answered.item.answer?.text, "go ahead tonight");
		assert.equal(answered.item.answer?.messageId, answered.send.messageId);
		assert.equal(answered.digest.needsYou.length, 1, "answered items stay open until resolved");

		// Delivered to the captain as the user's message, tied to the item.
		const message = await h.event("captain.message", (e) => e.messageId === answered.send.messageId);
		assert.equal(message.source, "user");
		assert.match(message.text, /Answer to ⚑ db "Which migration strategy\?": Blue\/green — go ahead tonight/);
		const child = world.live().find((c) => c.received.some((r) => r.text.includes("needs-you item `db`")));
		assert.ok(child, "the captain's Pi received the [helm] answer");
		const delivered = child.received.find((r) => r.text.includes("needs-you item `db`"))?.text ?? "";
		assert.match(delivered, /^\[helm\] The user answered/);
		assert.match(delivered, /They picked: \*\*Blue\/green\*\*/);
		// The captain's reply counts as an answer to the user (shown in Dispatch).
		const reply = await h.event("captain.reply", (e) => e.inReplyTo === answered.send.messageId);
		assert.equal(reply.inReplyToUser, true);

		const changed = await h.event("digest.changed", (e) => e.digest.needsYou[0]?.answer !== undefined);
		assert.equal(changed.needsYouChanged, false, "an answer is not a new question");

		// digest_set from the captain keeps the answer.
		const kept = await captain.request("digest.set", {
			digest: { headline: "Migrating", needsYou: [{ id: "db", text: "Which migration strategy?" }] },
		});
		assert.equal(kept.digest.needsYou[0]?.answer?.option, "Blue/green");
		assert.equal(kept.digest.needsYou[0]?.options?.length, 2);

		// Resolved: gone from needsYou, and not into done (done holds outcomes).
		const resolved = await captain.request("digest.needsYou", { resolve: "db" });
		assert.equal(resolved.digest.needsYou.length, 0);
		assert.equal(resolved.digest.done.length, 0);
		await assert.rejects(
			h.client.request("needsYou.answer", { itemId: "db", text: "again" }),
			isCode(ErrorCode.NotFound),
		);
	});

	it("stores context and a recommended option, and records the thread and entry that added the item", async () => {
		const world = new FakePiWorld();
		const { h, captain } = await bootBoard(world);
		const sessionFile = h.supervisor.thread("board-captain").sessionFile;
		mkdirSync(dirname(sessionFile), { recursive: true });
		const entries = [
			{ type: "session", id: "s0" },
			{ type: "message", id: "u1", message: { role: "user", content: "what about Done?" } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Options…" }] } },
			{ type: "thinking_level_change", id: "t1" },
		];
		writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);

		const context = "The Done section repeats Tasks.\n\nI recommend **Outcomes only**.";
		const added = await captain.request("digest.needsYou", {
			add: {
				id: "done",
				text: "Captain view's Done section: keep or collapse?",
				context: `${context}\n\n`,
				options: [
					{ label: "Outcomes only", description: "Keep it, retitle it", recommended: true },
					{ label: "Collapse it", recommended: false },
				],
			},
		});
		const item = added.digest.needsYou.find((i) => i.id === "done");
		assert.equal(item?.context, context);
		assert.deepEqual(item?.options, [
			{ label: "Outcomes only", description: "Keep it, retitle it", recommended: true },
			{ label: "Collapse it" },
		]);
		assert.deepEqual(item?.source, { threadId: "board-captain", entryId: "a1" }, "the newest message entry");

		// A whole digest from the captain records it for its new items too.
		const set = await captain.request("digest.set", {
			digest: {
				headline: "h",
				needsYou: [
					{ id: "done", text: item?.text ?? "" },
					{ id: "x", text: "Other?" },
				],
			},
		});
		assert.deepEqual(set.digest.needsYou[0]?.source, item?.source);
		assert.equal(set.digest.needsYou[0]?.context, context, "kept when left out");
		assert.deepEqual(set.digest.needsYou[1]?.source, { threadId: "board-captain", entryId: "a1" });

		// The user's own connection (CLI, app) has no thread: no source.
		const cli = await h.client.request("digest.needsYou", {
			captainId: "board",
			add: { id: "cli", text: "From the CLI" },
		});
		assert.equal(cli.digest.needsYou.find((i) => i.id === "cli")?.source, undefined);

		for (const [add, pattern] of [
			[{ text: "x", context: 3 }, /context/],
			[{ text: "x", context: "y".repeat(NEEDS_YOU_CONTEXT_MAX + 1) }, /context is longer than/],
			[
				{
					text: "x",
					options: [
						{ label: "A", recommended: true },
						{ label: "B", recommended: true },
					],
				},
				/recommend at most one option/,
			],
			[{ text: "x", options: [{ label: "A", recommended: "yes" }] }, /recommended/],
		] as const) {
			await assert.rejects(captain.request("digest.needsYou", { add: add as never }), (e: HelmError) => {
				assert.equal(e.code, ErrorCode.InvalidParams);
				assert.match(e.message, pattern);
				return true;
			});
		}
	});

	it("validates options on add and answers against the item", async () => {
		const world = new FakePiWorld();
		const { h, captain } = await bootBoard(world);
		const bad = [
			{ text: "x", options: "yes,no" },
			{ text: "x", options: [{ label: "" }] },
			{ text: "x", options: [{ label: "Yes" }, { label: "yes" }] },
			{ text: "x", options: Array.from({ length: 7 }, (_, i) => ({ label: `o${i}` })) },
			{ text: "x", options: [{ label: "x".repeat(61) }] },
			{ text: "x", allowText: false },
		];
		for (const add of bad) {
			await assert.rejects(
				captain.request("digest.needsYou", { add: add as never }),
				isCode(ErrorCode.InvalidParams),
				JSON.stringify(add),
			);
		}
		await captain.request("digest.needsYou", {
			add: { id: "pick", text: "Ship which?", options: [{ label: "A" }, { label: "B" }], allowText: false },
		});
		await captain.request("digest.needsYou", { add: { id: "free", text: "Anything else?" } });
		await assert.rejects(
			h.client.request("needsYou.answer", { captainId: "board", itemId: "pick", text: "neither" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("needsYou.answer", { captainId: "board", itemId: "pick", option: "C" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("needsYou.answer", { captainId: "board", itemId: "free", option: "A" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("needsYou.answer", { itemId: "nope", text: "?" }),
			isCode(ErrorCode.NotFound),
		);
		const ok = await h.client.request("needsYou.answer", { captainId: "board", itemId: "free", text: "no" });
		assert.equal(ok.item.answer?.text, "no");
		// Answering again replaces the answer.
		const again = await h.client.request("needsYou.answer", { captainId: "board", itemId: "free", text: "yes, one" });
		assert.equal(again.item.answer?.text, "yes, one");
		assert.notEqual(again.send.messageId, ok.send.messageId);
	});

	it("only the user's connections may answer", async () => {
		const world = new FakePiWorld();
		const { h, captain } = await bootBoard(world);
		await captain.request("digest.needsYou", { add: { id: "q", text: "Approve?" } });
		await assert.rejects(captain.request("needsYou.answer", { itemId: "q", text: "yes" }), isCode(ErrorCode.Forbidden));
		await h.client.request("thread.start", { captainId: "board", name: "w", task: "t", worktree: false });
		await waitFor(() => h.supervisor.thread("board-1").state !== "running");
		const crew = await h.child("crew", "board-1");
		await assert.rejects(crew.request("needsYou.answer", { itemId: "q", text: "yes" }), isCode(ErrorCode.Forbidden));
	});
	it("records resolved and dropped items, pushes them on digest.changed, serves needsYou.history, and keeps them across restarts", async () => {
		const world = new FakePiWorld();
		const { h, captain } = await bootBoard(world);
		await captain.request("digest.needsYou", {
			add: { id: "merge", text: "Merge #41?", options: [{ label: "Merge" }, { label: "Wait" }] },
		});
		await captain.request("digest.needsYou", { add: { id: "moot", text: "Rename the repo?" } });
		await captain.request("digest.needsYou", { add: { id: "chat", text: "Which day works?" } });
		await captain.request("digest.needsYou", { add: { id: "set", text: "Approve the outline?" } });
		await captain.request("digest.needsYou", { add: { id: "gone", text: "Still want docs?" } });
		await h.client.request("needsYou.answer", { captainId: "board", itemId: "merge", option: "Merge" });
		await h.client.request("needsYou.answer", { captainId: "board", itemId: "set", text: "yes" });

		// Resolved after an answer: the record keeps it.
		await captain.request("digest.needsYou", { resolve: "merge" });
		const merged = await h.event("digest.changed", (e) => e.resolved?.some((r) => r.itemId === "merge") === true);
		assert.equal(merged.resolved?.length, 1, "only the item that left");
		const m = merged.resolved?.[0];
		assert.equal(m?.outcome, "resolved");
		assert.equal(m?.via, "needsYou");
		assert.equal(m?.text, "Merge #41?");
		assert.equal(m?.answer?.option, "Merge");
		assert.ok(m?.askedAt && m.resolvedAt);
		// Dropped, and resolved without an answer (answered in chat).
		await captain.request("digest.needsYou", { resolve: "moot", drop: true });
		await captain.request("digest.needsYou", { resolve: "chat" });
		// A digest_set that leaves items out: answered → resolved, unanswered and not done → dropped.
		await captain.request("digest.set", { digest: { headline: "h", needsYou: [] } });
		const set = await h.event("digest.changed", (e) => e.resolved?.some((r) => r.itemId === "set") === true);
		assert.deepEqual(
			set.resolved?.map((r) => [r.itemId, r.outcome, r.via]),
			[
				["set", "resolved", "digest"],
				["gone", "dropped", "digest"],
			],
		);
		// An answer alone and an add publish no `resolved`.
		const plain = h.eventsOf("digest.changed").filter((e) => e.resolved === undefined);
		assert.ok(plain.length >= 7);

		const expected = [
			["merge", "resolved", "Merge"],
			["moot", "dropped", undefined],
			["chat", "resolved", undefined],
			["set", "resolved", undefined],
			["gone", "dropped", undefined],
		];
		const summary = (records: NeedsYouRecord[]) => records.map((r) => [r.itemId, r.outcome, r.answer?.option]);
		assert.deepEqual(summary((await h.client.request("needsYou.history", {})).records), expected);
		assert.deepEqual(summary((await h.client.request("needsYou.history", { captainId: "board" })).records), expected);
		assert.deepEqual(summary((await captain.request("needsYou.history", {})).records), expected, "a captain: its own");
		await assert.rejects(h.client.request("needsYou.history", { captainId: "nope" }), isCode(ErrorCode.NotFound));

		// The item state a card looks up, for each outcome.
		const digest = (await h.client.request("digest.get", { captainId: "board" })).captains[0]?.digest;
		const index = indexRecords((await h.client.request("needsYou.history", {})).records);
		const state = (id: string) => needsYouItemState("board", id, digest, index);
		assert.equal(state("merge").state, "resolved");
		assert.equal(state("merge").answer?.option, "Merge");
		assert.equal(state("moot").state, "dropped");
		assert.equal(state("chat").state, "resolved");
		assert.equal(state("chat").answer, undefined);
		assert.equal(state("never").state, "closed");

		// Across a restart.
		await h.close();
		const again = await boot(home, { world: new FakePiWorld() });
		try {
			assert.deepEqual(summary((await again.client.request("needsYou.history", {})).records), expected);
		} finally {
			await again.close();
		}
	});
});
