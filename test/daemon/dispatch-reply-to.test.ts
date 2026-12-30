import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkReplyTo, resolveReplyTo } from "../../src/daemon/dispatch-host/reply-to.ts";
import type { DispatchItem } from "../../src/protocol/dispatch.ts";
import { joinReplyMarker, replyContext, splitReplyMarker } from "../../src/protocol/reply-to.ts";

const at = (h: number, m: number) => new Date(2026, 10, 24, h, m).toISOString();
const item = (entryId: string, customType: string, timestamp: string, details: object): DispatchItem => ({
	entryId,
	role: "helm",
	timestamp,
	text: "",
	customType,
	details,
});

const answer = `Here are a few name ideas: Tally, ${"x".repeat(400)}`;
const items = [
	item("r1", "helm-routed", at(16, 50), {
		messageId: "m-1",
		text: "we need a better name for the app. Ideas?",
		agentId: "podcast",
	}),
	item("e1", "helm-reply", at(16, 53), { agentId: "podcast", threadId: "podcast", text: answer, inReplyTo: "m-1" }),
];

describe("dispatch.send replyTo", () => {
	it("quotes the question and the start of the answer, with refs", () => {
		const m = resolveReplyTo(items, { agentId: "podcast", replyId: "e1" });
		assert.equal(m.messageId, "m-1");
		assert.ok(
			m.context.startsWith(
				'[Replying to your answer at 4:53 PM to "we need a better name for the app. Ideas?": "Here are a few name ideas: Tally, xxx',
			),
			m.context,
		);
		assert.ok(m.context.endsWith('…" (thread podcast, message m-1)]'), m.context);
		assert.ok(m.context.length < 520);
		assert.ok(m.quote.startsWith("Here are a few name ideas") && m.quote.length <= 80);
	});

	it("finds the answer from the message id, and the question alone when no answer came", () => {
		assert.equal(resolveReplyTo(items, { agentId: "podcast", messageId: "m-1" }).replyId, undefined);
		assert.ok(resolveReplyTo(items, { agentId: "podcast", messageId: "m-1" }).context.includes("Here are"));
		const q = resolveReplyTo(items.slice(0, 1), { agentId: "podcast", messageId: "m-1" });
		assert.equal(
			q.context,
			'[Replying to the user\'s earlier message at 4:50 PM: "we need a better name for the app. Ideas?" (message m-1)]',
		);
		assert.equal(replyContext({}), "[Replying to an earlier exchange with you]");
	});

	it("round-trips the marker and checks params", () => {
		const m = resolveReplyTo(items, { agentId: "podcast", replyId: "e1" });
		assert.deepEqual(splitReplyMarker(joinReplyMarker(m, "a\nb")), { marker: m, body: "a\nb" });
		assert.equal(splitReplyMarker("hello"), undefined);
		assert.equal(splitReplyMarker("[helm:reply-to] {bad\nx"), undefined);
		assert.throws(() => checkReplyTo({}));
		assert.deepEqual(checkReplyTo({ agentId: "a", messageId: "m" }), { agentId: "a", messageId: "m" });
	});
});
