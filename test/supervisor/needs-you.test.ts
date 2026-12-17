/**
 * Answerable needs-you items: options on `digest.needsYou`, `needsYou.answer` (delivery to the
 * agent, roles, validation), and the open → answered → resolved transitions.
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
import { answerSummary, normalizeDigest, renderGlobalDigest } from "../../src/store/digest.ts";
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

	it("keeps askedAt, options and the answer across an agent's digest replacement; rewording drops the answer", () => {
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
		// The agent's input (digest_set) without options, and with a forged answer.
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
		const first = { threadId: "board-agent", entryId: "e1" };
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
		const later = { threadId: "board-agent", entryId: "e9" };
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
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		return { h, agent: await h.child("agent", "board-agent") };
	}

	it("adds an item with options, delivers the answer to the agent, marks it answered, then resolves", async () => {
		const world = new FakePiWorld();
		const { h, agent } = await bootBoard(world);

		const added = await agent.request("digest.needsYou", {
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
		assert.equal(answered.agentId, "board");
		assert.equal(answered.item.answer?.option, "Blue/green");
		assert.equal(answered.item.answer?.text, "go ahead tonight");
		assert.equal(answered.item.answer?.messageId, answered.send.messageId);
		assert.equal(answered.digest.needsYou.length, 1, "answered items stay open until resolved");

		// Delivered to the agent as the user's message, tied to the item.
		const message = await h.event("agent.message", (e) => e.messageId === answered.send.messageId);
		assert.equal(message.source, "user");
		assert.match(message.text, /Answer to ⚑ db "Which migration strategy\?": Blue\/green — go ahead tonight/);
		const child = world.live().find((c) => c.received.some((r) => r.text.includes("needs-you item `db`")));
		assert.ok(child, "the agent's Pi received the [helm] answer");
		const delivered = child.received.find((r) => r.text.includes("needs-you item `db`"))?.text ?? "";
		assert.match(delivered, /^\[helm\] The user answered/);
		assert.match(delivered, /They picked: \*\*Blue\/green\*\*/);
		// The agent's reply counts as an answer to the user (shown in Dispatch).
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === answered.send.messageId);
		assert.equal(reply.inReplyToUser, true);

		const changed = await h.event("digest.changed", (e) => e.digest.needsYou[0]?.answer !== undefined);
		assert.equal(changed.needsYouChanged, false, "an answer is not a new question");

		// digest_set from the agent keeps the answer.
		const kept = await agent.request("digest.set", {
			digest: { headline: "Migrating", needsYou: [{ id: "db", text: "Which migration strategy?" }] },
		});
		assert.equal(kept.digest.needsYou[0]?.answer?.option, "Blue/green");
		assert.equal(kept.digest.needsYou[0]?.options?.length, 2);

		// Resolved: gone from needsYou, and not into done (done holds outcomes).
		const resolved = await agent.request("digest.needsYou", { resolve: "db" });
		assert.equal(resolved.digest.needsYou.length, 0);
		assert.equal(resolved.digest.done.length, 0);
		await assert.rejects(
			h.client.request("needsYou.answer", { itemId: "db", text: "again" }),
			isCode(ErrorCode.NotFound),
		);
	});

	it("stores context and a recommended option, and records the thread and entry that added the item", async () => {
		const world = new FakePiWorld();
		const { h, agent } = await bootBoard(world);
		const sessionFile = h.supervisor.thread("board-agent").sessionFile;
		mkdirSync(dirname(sessionFile), { recursive: true });
		const entries = [
			{ type: "session", id: "s0" },
			{ type: "message", id: "u1", message: { role: "user", content: "what about Done?" } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "Options…" }] } },
			{ type: "thinking_level_change", id: "t1" },
		];
		writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);

		const context = "The Done section repeats Tasks.\n\nI recommend **Outcomes only**.";
		const added = await agent.request("digest.needsYou", {
			add: {
				id: "done",
				text: "Agent view's Done section: keep or collapse?",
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
		assert.deepEqual(item?.source, { threadId: "board-agent", entryId: "a1" }, "the newest message entry");

		// A whole digest from the agent records it for its new items too.
		const set = await agent.request("digest.set", {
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
		assert.deepEqual(set.digest.needsYou[1]?.source, { threadId: "board-agent", entryId: "a1" });

		// The user's own connection (CLI, app) has no thread: no source.
		const cli = await h.client.request("digest.needsYou", {
			agentId: "board",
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
			await assert.rejects(agent.request("digest.needsYou", { add: add as never }), (e: HelmError) => {
				assert.equal(e.code, ErrorCode.InvalidParams);
				assert.match(e.message, pattern);
				return true;
			});
		}
	});

	it("stamps the feed reply of the turn that asked on the item (replySeq), and only on that turn's items", async () => {
		let agent: Awaited<ReturnType<Harness["child"]>> | undefined;
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text.includes("merge?")) {
					await agent?.request("digest.needsYou", { add: { id: "merge", text: "Merge board-3?" } });
					return "CI is green. Merge it?";
				}
				return "ok";
			},
		});
		const booted = await bootBoard(world);
		agent = booted.agent;
		const early = await agent.request("digest.needsYou", { add: { id: "early", text: "Asked outside a turn" } });
		assert.equal(early.digest.needsYou[0]?.source?.replySeq, undefined);

		const sent = await booted.h.client.request("agent.send", { agentId: "board", text: "merge?" });
		const reply = await booted.h.event("agent.reply", (e) => e.inReplyTo === sent.messageId);
		const changed = await booted.h.event("digest.changed", (e) =>
			e.digest.needsYou.some((i) => i.source?.replySeq !== undefined),
		);
		const merge = changed.digest.needsYou.find((i) => i.id === "merge");
		assert.equal(merge?.source?.threadId, "board-agent");
		assert.equal(merge?.source?.replySeq, reply.seq, "the seq of the reply that turn produced");
		assert.equal(changed.needsYouChanged, false, "a stamp is not a new question");
		assert.equal(
			changed.digest.needsYou.find((i) => i.id === "early")?.source?.replySeq,
			undefined,
			"items from before the turn keep no stamp",
		);

		// A later turn that adds nothing leaves the stamp alone.
		const again = await booted.h.client.request("agent.send", { agentId: "board", text: "thanks" });
		await booted.h.event("agent.reply", (e) => e.inReplyTo === again.messageId);
		const stored = await booted.h.client.request("digest.get", { agentId: "board" });
		const digest = stored.agents.find((a) => a.agentId === "board")?.digest;
		assert.equal(digest?.needsYou.find((i) => i.id === "merge")?.source?.replySeq, reply.seq);
	});

	it("validates options on add and answers against the item", async () => {
		const world = new FakePiWorld();
		const { h, agent } = await bootBoard(world);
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
				agent.request("digest.needsYou", { add: add as never }),
				isCode(ErrorCode.InvalidParams),
				JSON.stringify(add),
			);
		}
		await agent.request("digest.needsYou", {
			add: { id: "pick", text: "Ship which?", options: [{ label: "A" }, { label: "B" }], allowText: false },
		});
		await agent.request("digest.needsYou", { add: { id: "free", text: "Anything else?" } });
		await assert.rejects(
			h.client.request("needsYou.answer", { agentId: "board", itemId: "pick", text: "neither" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("needsYou.answer", { agentId: "board", itemId: "pick", option: "C" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("needsYou.answer", { agentId: "board", itemId: "free", option: "A" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("needsYou.answer", { itemId: "nope", text: "?" }),
			isCode(ErrorCode.NotFound),
		);
		const ok = await h.client.request("needsYou.answer", { agentId: "board", itemId: "free", text: "no" });
		assert.equal(ok.item.answer?.text, "no");
		// Answering again replaces the answer.
		const again = await h.client.request("needsYou.answer", { agentId: "board", itemId: "free", text: "yes, one" });
		assert.equal(again.item.answer?.text, "yes, one");
		assert.notEqual(again.send.messageId, ok.send.messageId);
	});

	it("only the user's connections may answer", async () => {
		const world = new FakePiWorld();
		const { h, agent } = await bootBoard(world);
		await agent.request("digest.needsYou", { add: { id: "q", text: "Approve?" } });
		await assert.rejects(agent.request("needsYou.answer", { itemId: "q", text: "yes" }), isCode(ErrorCode.Forbidden));
		await h.client.request("thread.start", { agentId: "board", name: "w", task: "t", worktree: false });
		await waitFor(() => h.supervisor.thread("board-1").state !== "running");
		const workThread = await h.child("thread", "board-1");
		await assert.rejects(
			workThread.request("needsYou.answer", { itemId: "q", text: "yes" }),
			isCode(ErrorCode.Forbidden),
		);
	});
	it("records resolved and dropped items, pushes them on digest.changed, serves needsYou.history, and keeps them across restarts", async () => {
		const world = new FakePiWorld();
		const { h, agent } = await bootBoard(world);
		await agent.request("digest.needsYou", {
			add: { id: "merge", text: "Merge #41?", options: [{ label: "Merge" }, { label: "Wait" }] },
		});
		await agent.request("digest.needsYou", { add: { id: "moot", text: "Rename the repo?" } });
		await agent.request("digest.needsYou", { add: { id: "chat", text: "Which day works?" } });
		await agent.request("digest.needsYou", { add: { id: "set", text: "Approve the outline?" } });
		await agent.request("digest.needsYou", { add: { id: "gone", text: "Still want docs?" } });
		await h.client.request("needsYou.answer", { agentId: "board", itemId: "merge", option: "Merge" });
		await h.client.request("needsYou.answer", { agentId: "board", itemId: "set", text: "yes" });

		// Resolved after an answer: the record keeps it.
		await agent.request("digest.needsYou", { resolve: "merge" });
		const merged = await h.event("digest.changed", (e) => e.resolved?.some((r) => r.itemId === "merge") === true);
		assert.equal(merged.resolved?.length, 1, "only the item that left");
		const m = merged.resolved?.[0];
		assert.equal(m?.outcome, "resolved");
		assert.equal(m?.via, "needsYou");
		assert.equal(m?.text, "Merge #41?");
		assert.equal(m?.answer?.option, "Merge");
		assert.ok(m?.askedAt && m.resolvedAt);
		// Dropped, and resolved without an answer (answered in chat).
		await agent.request("digest.needsYou", { resolve: "moot", drop: true });
		await agent.request("digest.needsYou", { resolve: "chat" });
		// A digest_set that leaves items out: answered → resolved, unanswered and not done → dropped.
		await agent.request("digest.set", { digest: { headline: "h", needsYou: [] } });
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
		assert.deepEqual(summary((await h.client.request("needsYou.history", { agentId: "board" })).records), expected);
		assert.deepEqual(summary((await agent.request("needsYou.history", {})).records), expected, "an agent: its own");
		await assert.rejects(h.client.request("needsYou.history", { agentId: "nope" }), isCode(ErrorCode.NotFound));

		// The item state a card looks up, for each outcome.
		const digest = (await h.client.request("digest.get", { agentId: "board" })).agents[0]?.digest;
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

	it("parks and unparks an item: persisted, no message to the agent, kept on updates, still answerable", async () => {
		const world = new FakePiWorld();
		const { h, agent } = await bootBoard(world);
		await agent.request("digest.needsYou", { add: { id: "m", text: "Merge it?", options: [{ label: "Approve" }] } });
		const received = () => world.live().reduce((n, c) => n + c.received.length, 0);
		const before = received();

		const parked = await h.client.request("needsYou.park", { itemId: "m" });
		assert.ok(parked.item.parkedAt);
		assert.equal(parked.digest.needsYou.length, 1, "parked items stay open");
		const twice = await h.client.request("needsYou.park", { agentId: "board", itemId: "m" });
		assert.equal(twice.item.parkedAt, parked.item.parkedAt, "parking twice changes nothing");
		await assert.rejects(h.client.request("needsYou.park", { itemId: "nope" }), isCode(ErrorCode.NotFound));
		await assert.rejects(agent.request("needsYou.park", { itemId: "m" }), isCode(ErrorCode.Forbidden));
		assert.equal(received(), before, "parking does not message the agent");

		// The agent updating or re-adding the item keeps it parked.
		const updated = await agent.request("digest.needsYou", { add: { id: "m", text: "Merge it, really?" } });
		assert.equal(updated.digest.needsYou[0]?.parkedAt, parked.item.parkedAt);
		const set = await agent.request("digest.set", {
			digest: { headline: "h", needsYou: [{ text: "Merge it, really?" }] },
		});
		assert.equal(set.digest.needsYou[0]?.parkedAt, parked.item.parkedAt, "same text, new id: still parked");
		assert.match(
			await h.client.request("digest.get", { agentId: "board" }).then((r) => r.markdown),
			/parked by the user/,
		);
		const global = renderGlobalDigest((await h.client.request("digest.get", {})).agents);
		assert.match(global, /0 need you/);

		// Persisted across a reload.
		await h.close();
		const world2 = new FakePiWorld();
		const again2 = await boot(home, { world: world2 });
		try {
			const stored = (await again2.client.request("digest.get", { agentId: "board" })).agents[0]?.digest.needsYou[0];
			assert.equal(stored?.parkedAt, parked.item.parkedAt);

			// Unparked, then parked again; the item is the same.
			const id = stored?.id ?? "";
			const back = await again2.client.request("needsYou.unpark", { itemId: id });
			assert.equal(back.item.parkedAt, undefined);
			assert.ok((await again2.client.request("needsYou.park", { itemId: id })).item.parkedAt);

			// Answering a parked item works as before and reaches the agent.
			const answered = await again2.client.request("needsYou.answer", { itemId: id, text: "Approve" });
			assert.equal(answered.item.answer?.text, "Approve");
			assert.equal(answered.item.parkedAt, undefined, "answering unparks: it shows as answered");
			await waitFor(() =>
				world2.live().some((c) => c.received.some((r) => r.text.includes("The user answered your needs-you item"))),
			);
		} finally {
			await again2.close();
		}
	});
});
