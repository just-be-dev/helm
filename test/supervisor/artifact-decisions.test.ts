/**
 * Live decisions over the socket (DESIGN.md "Artifacts", Decisions), end to end against a temp
 * helmd: a thread publishes a doc with two `::decision` blocks, the user picks one and
 * comments, sends; the publisher gets one message, and the doc's needs-you item says "1 of 2
 * open" until the last block is settled.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { decisionItemId } from "../../src/daemon/supervisor/decision-digest.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { type DigestItem, ErrorCode, type HelmError, type NeedsYouRecord } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;
const F = "```";

const doc = (settleRetention = false): string => `# Guest booking

## Links

::decision{#booking-link}
Which booking link model for v1?

${F}yaml [props]
type: choose
options:
  - key: a
    label: One reusable link per show
    recommended: true
  - key: b
    label: One link per invited guest
${F}
::

## Retention

::decision{#retention}
How long do we keep guest data?

${F}yaml [props]
type: text
default: 90 days${settleRetention ? '\nsettled: "90 days"' : ""}
${F}
::
`;

describe("supervisor: artifact decisions", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-decisions-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup() {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Doc", task: "write" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const workThread = await h.child("thread", thread.id);
		return { h, world, threadId: thread.id, workThread };
	}

	const item = async (hh: Harness): Promise<DigestItem | undefined> => {
		const { agents } = await hh.client.request("digest.get", { agentId: "board" });
		return agents[0]?.digest.needsYou.find((i) => i.id === decisionItemId("guest-booking"));
	};

	it("publish, pick one and comment, send: one message, then 1 of 2 open, then closed when settled", async () => {
		const { h, world, threadId: workThreadId, workThread } = await setup();
		const pub = await workThread.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		assert.deepEqual(pub.decisions, { total: 2, open: 2, settled: 0, warnings: [] });
		assert.equal(pub.version.decisions?.length, 2);
		assert.equal((await item(h))?.text, "Guest booking: 2 of 2 decisions open");
		assert.equal((await item(h))?.link, "helm://artifact/board/guest-booking");

		const base = { agentId: "board", id: "guest-booking" };
		const listed = await workThread.request("artifact.decisions", { id: "guest-booking" });
		assert.deepEqual(listed.open, ["booking-link", "retention"]);

		await assert.rejects(
			workThread.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["b"] }),
			(e) => code(e) === ErrorCode.Forbidden,
			"only the user decides",
		);
		const decided = await h.client.request("artifact.decide", {
			...base,
			version: 1,
			blockId: "booking-link",
			picks: ["b"],
			text: "Guests need their own slots.",
		});
		assert.equal(decided.answer?.state, "draft");
		assert.equal((await item(h))?.text, "Guest booking: 2 of 2 decisions open", "a draft is not sent yet");

		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, text: "Add a diagram." },
		});
		const sent = await h.client.request("artifact.sendComments", base);
		assert.deepEqual(
			sent.sent.map((c) => c.id),
			["c1"],
		);
		assert.equal(sent.decisions?.[0]?.state, "sent");
		assert.equal(sent.to.threadId, workThreadId);

		const msgs = await waitFor(() => {
			const got = world.children
				.flatMap((c) => c.received)
				.filter((m) => m.text.includes("guest-booking") && m.text.startsWith("[helm] The user"));
			return got.length > 0 ? got : undefined;
		});
		assert.equal(msgs.length, 1, "decisions and comments arrive in one message");
		const text = msgs[0]?.text ?? "";
		assert.match(text, /^\[helm\] The user decided in "Guest booking" \(artifact `guest-booking`, v1/);
		assert.match(text, /booking-link .*→ b\. One link per invited guest {3}\(differs from your recommendation a\)/);
		assert.match(text, /note: "Guests need their own slots\."/);
		assert.match(text, /Still open: retention \(1 of 2\)/);
		assert.match(text, /Add a diagram\./);

		assert.equal((await item(h))?.text, "Guest booking: 1 of 2 decisions open");
		const { answers, open } = await h.client.request("artifact.decisions", base);
		assert.deepEqual(open, ["retention"]);
		assert.equal(answers[0]?.state, "sent");

		// The agent settles the other block: nothing open, the item closes as answered.
		const v2 = await workThread.request("artifact.publish", {
			id: "guest-booking",
			title: "Guest booking",
			kind: "markdown",
			body: doc(true),
		});
		assert.deepEqual(v2.decisions, { total: 2, open: 0, settled: 1, warnings: [] });
		assert.equal(await item(h), undefined);
		const history = await h.client.request("needsYou.history", { agentId: "board" });
		const record = history.records.find((r: NeedsYouRecord) => r.itemId === decisionItemId("guest-booking"));
		assert.equal(record?.outcome, "resolved");
	});

	it("the doc's task is marked covered by needs-you once the item exists, and stays marked", async () => {
		const { h, workThread, threadId } = await setup();
		assert.equal((await h.client.request("task.get", { taskId: threadId })).task.task.coveredByNeedsYou, undefined);
		await workThread.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		assert.equal((await h.client.request("task.get", { taskId: threadId })).task.task.coveredByNeedsYou, true);
		await h.client.request("artifact.cancelDecisions", { agentId: "board", id: "guest-booking" });
		assert.equal(await item(h), undefined, "the item is gone");
		assert.equal((await h.client.request("task.get", { taskId: threadId })).task.task.coveredByNeedsYou, true);
	});

	it("cancel the plan: drafts discarded, item dropped, publisher told once; reopen; a new version opens a fresh item", async () => {
		const { h, world, threadId: workThreadId, workThread } = await setup();
		await workThread.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		const base = { agentId: "board", id: "guest-booking" };
		await h.client.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["a"] });
		assert.ok(await item(h));

		await assert.rejects(
			workThread.request("artifact.cancelDecisions", { ...base, version: 1 }),
			(e) => code(e) === ErrorCode.Forbidden,
			"only the user cancels",
		);
		await assert.rejects(
			h.client.request("artifact.cancelDecisions", { ...base, version: 2 }),
			(e) => code(e) === ErrorCode.InvalidState,
		);
		const cancel = await h.client.request("artifact.cancelDecisions", {
			...base,
			version: 1,
			reason: "We went with the agency instead.",
		});
		assert.deepEqual(cancel.cancelled.blockIds, ["booking-link", "retention"]);
		assert.equal(cancel.cancelled.reason, "We went with the agency instead.");
		assert.deepEqual(cancel.discarded, ["booking-link"]);
		assert.equal(cancel.to.threadId, workThreadId);

		// The draft is gone, nothing is open, the cards read as cancelled (the app keys on `cancelled`).
		const after = await h.client.request("artifact.decisions", base);
		assert.deepEqual(after.answers, []);
		assert.deepEqual(after.open, []);
		assert.equal(after.cancelled?.version, 1);
		await assert.rejects(
			h.client.request("artifact.decide", { ...base, version: 1, blockId: "retention", picks: [], text: "30d" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"a cancelled plan takes no answers",
		);
		await assert.rejects(
			h.client.request("artifact.cancelDecisions", { ...base, version: 1 }),
			(e) => code(e) === ErrorCode.InvalidState,
			"cancelling twice",
		);

		// The item is dropped, not resolved.
		assert.equal(await item(h), undefined);
		const history = await h.client.request("needsYou.history", { agentId: "board" });
		const record = history.records.find((r: NeedsYouRecord) => r.itemId === decisionItemId("guest-booking"));
		assert.equal(record?.outcome, "dropped");

		// The publisher got exactly one message.
		const cancelMsgs = () =>
			world.children.flatMap((c) => c.received).filter((m) => m.text.startsWith("[helm] The user cancelled the plan"));
		const msgs = await waitFor(() => (cancelMsgs().length > 0 ? cancelMsgs() : undefined));
		assert.equal(msgs.length, 1);
		const text = msgs[0]?.text ?? "";
		assert.match(text, /"Guest booking" \(artifact `guest-booking`, v1/);
		assert.match(text, /Their reason: "We went with the agency instead\."/);
		assert.match(text, /- retention "How long do we keep guest data\?"/);
		assert.match(text, /Do not act on these decisions/);

		// Reopen: the item is back, answers are taken again, the publisher is told.
		const reopened = await h.client.request("artifact.reopenDecisions", base);
		assert.deepEqual(reopened.open, ["booking-link", "retention"]);
		assert.equal((await item(h))?.text, "Guest booking: 2 of 2 decisions open");
		assert.equal((await h.client.request("artifact.decisions", base)).cancelled, undefined);
		await waitFor(() =>
			world.children.flatMap((c) => c.received).some((m) => m.text.startsWith("[helm] The user reopened the plan")),
		);
		await assert.rejects(h.client.request("artifact.reopenDecisions", base), (e) => code(e) === ErrorCode.InvalidState);

		// Cancel again, then the agent publishes a new version with open decisions: a fresh item.
		await h.client.request("artifact.cancelDecisions", { ...base, version: 1 });
		assert.equal(await item(h), undefined);
		await workThread.request("artifact.publish", {
			id: "guest-booking",
			title: "Guest booking",
			kind: "markdown",
			body: doc(),
		});
		assert.equal((await item(h))?.text, "Guest booking: 2 of 2 decisions open");
		const v2 = await h.client.request("artifact.decisions", base);
		assert.equal(v2.cancelled, undefined);
		assert.deepEqual(v2.open, ["booking-link", "retention"]);
		assert.equal(cancelMsgs().length, 2, "one message per cancel");
	});

	it("cancelling keeps a changed sent answer as it was sent", async () => {
		const { h, workThread } = await setup();
		await workThread.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		const base = { agentId: "board", id: "guest-booking" };
		await h.client.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["a"] });
		await h.client.request("artifact.sendComments", base);
		await h.client.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["b"] });
		const cancel = await h.client.request("artifact.cancelDecisions", { ...base, version: 1 });
		assert.deepEqual(cancel.cancelled.blockIds, ["retention"]);
		assert.deepEqual(cancel.discarded, ["booking-link"]);
		const { answers } = await h.client.request("artifact.decisions", base);
		assert.equal(answers[0]?.state, "sent");
		assert.deepEqual(answers[0]?.picks, ["a"]);
		assert.equal(answers[0]?.previous, undefined);
	});

	it("a question on a decision goes alone, names the decision and its options, and answers nothing", async () => {
		const { h, world, workThread } = await setup();
		await workThread.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		const base = { agentId: "board", id: "guest-booking" };
		await h.client.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["b"] });
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, text: "Add a diagram." },
		});
		const ask = (id: string, text: string, decision = "booking-link") =>
			h.client.request("artifact.saveComment", {
				...base,
				comment: { id, version: 1, text, kind: "question", decision },
			});
		await assert.rejects(ask("q0", "?", "nope"), (e) => code(e) === ErrorCode.InvalidParams);
		assert.equal((await ask("q1", "Can we switch later?")).comment.decision, "booking-link");
		const received = (what: string) =>
			waitFor(() => world.children.flatMap((c) => c.received).find((m) => m.text.includes(what))?.text);

		const sent = await h.client.request("artifact.sendComments", { ...base, commentIds: ["q1"] });
		assert.deepEqual(
			sent.sent.map((c) => c.id),
			["q1"],
		);
		const text = await received("Can we switch later?");
		assert.match(text, /Question `q1`, on decision `booking-link` in v1:/);
		assert.match(text, /Decision \(pick one\): Which booking link model for v1\?/);
		assert.match(text, /- `a` One reusable link per show \(you recommend it\)\n {3}- `b` One link per invited guest/);
		assert.match(text, /Decision `booking-link` is still open: this question is not an answer to it\./);
		assert.doesNotMatch(text, /Add a diagram|The user decided/);
		const { answers, open } = await h.client.request("artifact.decisions", base);
		assert.equal(answers[0]?.state, "draft", "the pick stays a draft");
		assert.deepEqual(open, ["booking-link", "retention"]);
		assert.equal((await item(h))?.text, "Guest booking: 2 of 2 decisions open");

		await workThread.request("artifact.reply", { id: "guest-booking", commentId: "q1", text: "Yes, in a week." });
		await h.client.request("artifact.followUp", { ...base, commentId: "q1", text: "At what cost?" });
		const followUp = await received("At what cost?");
		assert.match(followUp, /Decision `booking-link` is still open/);

		// Once answered, a question says so and changes nothing.
		await h.client.request("artifact.sendComments", base);
		await ask("q2", "Is b still right?");
		await h.client.request("artifact.sendComments", { ...base, commentIds: ["q2"] });
		assert.match(
			await received("Is b still right?"),
			/The user already answered decision `booking-link` \(b\. One link/,
		);
	});

	it("decisionsNeedYou: false adds no item", async () => {
		const { h, workThread } = await setup();
		await workThread.request("artifact.publish", {
			title: "Guest booking",
			kind: "markdown",
			body: doc(),
			decisionsNeedYou: false,
		});
		assert.equal(await item(h), undefined);
	});

	it("a malformed block fails the publish with its line", async () => {
		const { workThread } = await setup();
		await assert.rejects(
			workThread.request("artifact.publish", {
				title: "Bad",
				kind: "markdown",
				body: doc().replace("type: choose", "type: pick-one"),
			}),
			(e) => code(e) === ErrorCode.InvalidParams && /line 9: type must be/.test((e as Error).message),
		);
	});
});
