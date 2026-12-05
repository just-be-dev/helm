/**
 * Live decisions over the socket (DESIGN.md "Artifacts", Decisions), end to end against a temp
 * helmd: a crew thread publishes a doc with two `::decision` blocks, the user picks one and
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
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Doc", task: "write" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const crew = await h.child("crew", thread.id);
		return { h, world, crewId: thread.id, crew };
	}

	const item = async (hh: Harness): Promise<DigestItem | undefined> => {
		const { captains } = await hh.client.request("digest.get", { captainId: "board" });
		return captains[0]?.digest.needsYou.find((i) => i.id === decisionItemId("guest-booking"));
	};

	it("publish, pick one and comment, send: one message, then 1 of 2 open, then closed when settled", async () => {
		const { h, world, crewId, crew } = await setup();
		const pub = await crew.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		assert.deepEqual(pub.decisions, { total: 2, open: 2, settled: 0, warnings: [] });
		assert.equal(pub.version.decisions?.length, 2);
		assert.equal((await item(h))?.text, "Guest booking: 2 of 2 decisions open");
		assert.equal((await item(h))?.link, "helm://artifact/board/guest-booking");

		const base = { captainId: "board", id: "guest-booking" };
		const listed = await crew.request("artifact.decisions", { id: "guest-booking" });
		assert.deepEqual(listed.open, ["booking-link", "retention"]);

		await assert.rejects(
			crew.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["b"] }),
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
		assert.equal(sent.to.threadId, crewId);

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
		const v2 = await crew.request("artifact.publish", {
			id: "guest-booking",
			title: "Guest booking",
			kind: "markdown",
			body: doc(true),
		});
		assert.deepEqual(v2.decisions, { total: 2, open: 0, settled: 1, warnings: [] });
		assert.equal(await item(h), undefined);
		const history = await h.client.request("needsYou.history", { captainId: "board" });
		const record = history.records.find((r: NeedsYouRecord) => r.itemId === decisionItemId("guest-booking"));
		assert.equal(record?.outcome, "resolved");
	});

	it("cancel the plan: drafts discarded, item dropped, publisher told once; reopen; a new version opens a fresh item", async () => {
		const { h, world, crewId, crew } = await setup();
		await crew.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		const base = { captainId: "board", id: "guest-booking" };
		await h.client.request("artifact.decide", { ...base, version: 1, blockId: "booking-link", picks: ["a"] });
		assert.ok(await item(h));

		await assert.rejects(
			crew.request("artifact.cancelDecisions", { ...base, version: 1 }),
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
		assert.equal(cancel.to.threadId, crewId);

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
		const history = await h.client.request("needsYou.history", { captainId: "board" });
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
		await crew.request("artifact.publish", {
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
		const { h, crew } = await setup();
		await crew.request("artifact.publish", { title: "Guest booking", kind: "markdown", body: doc() });
		const base = { captainId: "board", id: "guest-booking" };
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

	it("decisionsNeedYou: false adds no item", async () => {
		const { h, crew } = await setup();
		await crew.request("artifact.publish", {
			title: "Guest booking",
			kind: "markdown",
			body: doc(),
			decisionsNeedYou: false,
		});
		assert.equal(await item(h), undefined);
	});

	it("a malformed block fails the publish with its line", async () => {
		const { crew } = await setup();
		await assert.rejects(
			crew.request("artifact.publish", {
				title: "Bad",
				kind: "markdown",
				body: doc().replace("type: choose", "type: pick-one"),
			}),
			(e) => code(e) === ErrorCode.InvalidParams && /line 9: type must be/.test((e as Error).message),
		);
	});
});
