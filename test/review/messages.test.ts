/**
 * Independent review (WP8): losing or duplicating what the user said, and stuck states.
 *
 * Regression tests for the review findings that were fixed, plus SOUND checks of things that held
 * up. Each regression test names the finding it guards.
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { EventLog } from "../../src/store/event-log.ts";
import { RoutingLog } from "../../src/store/routing-log.ts";
import { classifierLabels, decideRoute, type RouteCaptain } from "../../src/extension/bridge/router.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const userTexts = (h: Harness, captainId: string): string[] =>
	h.world
		.history(h.ctx.store.sessionFileFor(captainId, `${captainId}-captain`))
		.filter((item) => item.role === "user")
		.map((item) => item.text);

describe("review: messages and state", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rv-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	// Review finding 1: /reroute back to the captain the message came from (A → B → A) delivered
	// nothing (helmd answered `duplicate` for (A, id)), but A had been told to drop the message.
	it("routing.correct back to a captain that was told to drop the message delivers it again", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		for (const name of ["Board", "Warp"]) await h.client.request("captain.create", { name, purpose: "p" });
		await waitFor(() => h?.eventsOf("captain.reply").length === 2);
		await h.client.request("routing.log", {
			record: { messageId: "u1", text: "fix the flaky test", step: "classifier", target: "board", mode: "queue" },
		});
		await h.client.request("captain.send", { captainId: "board", text: "fix the flaky test", messageId: "u1" });
		await h.event("captain.reply", (e) => e.captainId === "board" && e.inReplyTo === "u1");

		await h.client.request("routing.correct", { messageId: "u1", toCaptainId: "warp" });
		await h.event("captain.reply", (e) => e.captainId === "warp" && e.inReplyTo === "u1");
		await waitFor(() => userTexts(h as Harness, "board").some((t) => t.startsWith("[helm] The user moved")));
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");

		// The user changes their mind: back to Board.
		const back = await h.client.request("routing.correct", { messageId: "u1", toCaptainId: "board" });
		// Board was told "It was not for you ... do not reply about it"; it must get the message again.
		assert.notEqual(back.send?.duplicate, true, "helmd treated the move back as a duplicate and delivered nothing");
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const texts = userTexts(h, "board");
		const lastMoved = texts.findLastIndex((t) => t.startsWith("[helm] The user moved"));
		const lastOriginal = texts.findLastIndex((t) => t.includes("fix the flaky test") && !t.startsWith("[helm]"));
		assert.ok(lastOriginal > lastMoved, `Board's last word on the message is "drop it": ${JSON.stringify(texts)}`);
	});

	// Review finding 2: a captain turn cut short by a helmd restart was resumed with a [helm] note
	// whose reply carried no inReplyTo, so the bridge (events.ts shows a reply only when
	// inReplyToUser or needsYouChanged) never showed the answer to the user's message.
	it("the reply after a restart-interrupted captain turn still answers the user's message", async () => {
		const world1 = new FakePiWorld();
		const h1 = await boot(home, { world: world1, plugin: { stopTimeoutMs: 100, killWaitMs: 200 } });
		h = h1;
		await h1.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h1.eventsOf("captain.reply").length === 1);
		await waitFor(() => h1.supervisor.thread("board-captain").state === "idle");
		world1.respond = ({ text }) => ({ text: `answer: ${text}`, delayMs: 10_000 });
		const sent = await h1.client.request("captain.send", {
			captainId: "board",
			text: "what is the status of the e2e suite?",
			messageId: "q1",
		});
		assert.equal(sent.delivery, "started");
		await h1.daemon.shutdown("helm daemon stop while the captain answers");
		for (const c of h1.clients) await c.close().catch(() => undefined);
		h = undefined;

		const world2 = new FakePiWorld({ respond: ({ text }) => `resumed: ${text.slice(0, 40)}` });
		const h2 = await boot(home, { world: world2 });
		h = h2;
		const started = await h2.event("daemon.started", (e) => e.interrupted.includes("board-captain"), 5000);
		const reply = await h2.event("captain.reply", (e) => e.captainId === "board" && e.seq > started.seq, 5000);
		assert.equal(
			reply.inReplyToUser,
			true,
			"the resumed turn answers q1 but the bridge will not show it (inReplyToUser false, no needs-you change)",
		);
		assert.equal(reply.inReplyTo, "q1");
	});

	// Review finding 5: a send that failed with PiError was remembered only in memory (no
	// captain.message event), so after a helmd restart a retry with the same id was delivered again
	// on top of the copy helmd kept in pending/.
	it("a PiError-kept message is still a duplicate after a restart", async () => {
		const world = new FakePiWorld({ failStart: () => "no pi" });
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await assert.rejects(h.client.request("captain.send", { captainId: "board", text: "hi there", messageId: "k1" }));
		await h.close();
		h = undefined;

		const world2 = new FakePiWorld();
		const h2 = await boot(home, { world: world2 });
		h = h2;
		const retry = await h2.client.request("captain.send", { captainId: "board", text: "hi there", messageId: "k1" });
		assert.equal(retry.duplicate, true);
		assert.equal(retry.delivery, "waiting");
		// The kept copy goes with the next message, once.
		await h2.client.request("captain.send", { captainId: "board", text: "next one", messageId: "k2" });
		await h2.event("captain.reply", (e) => e.inReplyTo === "k2", 5000);
		const copies = userTexts(h2, "board").join("\n\n").split("hi there").length - 1;
		assert.equal(copies, 1, `the captain got the message ${copies} times (duplicate=${retry.duplicate})`);
	});

	// Review finding 6: routing.jsonl had no torn-line repair, so after a crash mid-append the next
	// record was glued to the torn line and lost (/reroute of it failed, corrections vanished).
	it("routing.jsonl: a torn last line does not swallow the next record", () => {
		const path = join(home, "routing.jsonl");
		writeFileSync(path, '{"kind":"decision","time":"t","messageId":"a","text":"x","step":"address","target":"bo');
		const log = new RoutingLog(path);
		log.append({ kind: "decision", time: "t", messageId: "b", text: "y", step: "address", target: "board" });
		assert.deepEqual(
			log.recent(10).map((r) => r.messageId),
			["b"],
		);
	});

	// Review finding 3: a thread held by `thread.release` stayed held forever (also across helmd
	// restarts) when its holder died without `thread.reclaim`; every message to it waited.
	it("a hold from before a helmd restart is taken back once the session file is free", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, plugin: { sessionInUse: async () => false } });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		// helmd stops while `helm open` holds the thread; the CLI never reclaims it.
		h.ctx.store.updateThread("board-captain", { heldBy: "helm open (pid 99999)" });
		await h.close();
		h = undefined;

		const h2 = await boot(home, { world: new FakePiWorld(), plugin: { sessionInUse: async () => false } });
		h = h2;
		const sent = await h2.client.request("captain.send", {
			captainId: "board",
			text: "anyone there?",
			messageId: "h1",
		});
		const reply = await h2.event("captain.reply", (e) => e.inReplyTo === "h1", 3000).catch(() => undefined);
		assert.ok(
			reply,
			`message stuck: delivery=${sent.delivery}, heldBy=${h2.supervisor.thread("board-captain").heldBy}`,
		);
		assert.equal(h2.supervisor.thread("board-captain").heldBy, undefined);
	});

	it("a hold whose holder connection closed is taken back only after the session file is free", async () => {
		let inUse = true;
		const checked: string[] = [];
		h = await boot(home, {
			plugin: {
				sessionInUse: async (file) => {
					checked.push(file);
					return inUse;
				},
			},
		});
		const hh = h;
		await hh.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => hh.supervisor.thread("board-captain").state === "idle");
		const holder = await HelmClient.connect({
			socketPath: hh.daemon.paths.socket,
			hello: { role: "cli" },
			reconnect: false,
		});
		hh.clients.push(holder);
		const released = await holder.request("thread.release", { threadId: "board-captain", heldBy: "helm open (pid 1)" });
		assert.equal(
			(await hh.client.request("captain.send", { captainId: "board", text: "hi", messageId: "w1" })).delivery,
			"waiting",
		);
		// While the holder is connected, nothing is checked or taken back.
		await new Promise((r) => setTimeout(r, 50));
		assert.deepEqual(checked, []);

		// The CLI dies, but its interactive Pi still has the session file: the thread stays held.
		await holder.close();
		await waitFor(() => checked.length >= 1);
		assert.deepEqual(checked, [released.sessionFile]);
		assert.equal(hh.supervisor.thread("board-captain").heldBy, "helm open (pid 1)");
		assert.equal(hh.eventsOf("captain.reply").filter((e) => e.inReplyTo === "w1").length, 0);

		// Pi exits: the next check takes the thread back and the waiting message runs.
		inUse = false;
		await hh.event("captain.reply", (e) => e.inReplyTo === "w1", 5000);
		assert.equal(hh.supervisor.thread("board-captain").heldBy, undefined);
	});

	it("a holder that reclaims normally is not checked after it disconnects", async () => {
		const checked: string[] = [];
		const sessionInUse = async (file: string): Promise<boolean> => {
			checked.push(file);
			return false;
		};
		h = await boot(home, { plugin: { sessionInUse } });
		const hh = h;
		await hh.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => hh.supervisor.thread("board-captain").state === "idle");
		const holder = await HelmClient.connect({
			socketPath: hh.daemon.paths.socket,
			hello: { role: "cli" },
			reconnect: false,
		});
		hh.clients.push(holder);
		await holder.request("thread.release", { threadId: "board-captain", heldBy: "helm open (pid 2)" });
		await holder.request("thread.reclaim", { threadId: "board-captain" });
		await holder.close();
		await new Promise((r) => setTimeout(r, 50));
		assert.deepEqual(checked, []);
	});

	// SOUND: the event log skips a torn last line, keeps seq monotonic, and starts a fresh line.
	it("SOUND events.jsonl with a torn last line: next start continues at the right seq", () => {
		const path = join(home, "events.jsonl");
		const a = new EventLog(path);
		a.append({ type: "daemon.stopping", reason: "x" });
		a.append({ type: "daemon.stopping", reason: "y" });
		writeFileSync(path, `${readFileSync(path, "utf8")}{"type":"daemon.stopping","seq":3,"rea`);
		const b = new EventLog(path);
		assert.equal(b.headSeq, 2);
		const e = b.append({ type: "daemon.stopping", reason: "z" });
		assert.equal(e.seq, 3);
		const c = new EventLog(path);
		assert.equal(c.headSeq, 3);
		assert.deepEqual(
			c.readSince(0).map((x) => x.seq),
			[1, 2, 3],
		);
	});

	// Review finding 7: an `@token` that ran into `/` (a package path) was taken as an address when
	// it was a prefix of a captain's name; the message was routed by address and sent mangled.
	it("@types/node is not an address even when a captain's name starts with 'types'", () => {
		const captains: RouteCaptain[] = [
			{ id: "typescript", name: "TypeScript migration", purpose: "Move to TS", needsYou: [] },
			{ id: "board", name: "Board", purpose: "Board app", needsYou: [] },
		];
		const decision = decideRoute({
			text: "@types/node is outdated in the board app, bump it",
			captains,
			scores: undefined,
			config: { minConfidence: 0.7, minMargin: 0.2 },
		});
		assert.notEqual(
			decision.action === "route" ? decision.step : undefined,
			"address",
			`routed by address: ${JSON.stringify(decision)}`,
		);
	});

	it("@-addresses still work before whitespace, punctuation, or the end, but not before an apostrophe", () => {
		const captains: RouteCaptain[] = [{ id: "board", name: "Board", purpose: "Board app", needsYou: [] }];
		const config = { minConfidence: 0.7, minMargin: 0.2 };
		for (const text of ["@board fix it", "@board, fix it", "@board: fix it", "@bo! fix it"]) {
			const d = decideRoute({ text, captains, scores: undefined, config });
			assert.equal(d.action === "route" && d.step === "address" && d.captainId, "board", text);
		}
		const d = decideRoute({ text: "@board's last PR broke CI", captains, scores: undefined, config });
		assert.notEqual(d.action === "route" ? d.step : undefined, "address");
	});

	// Review (low): a captain with the reserved id `helm` got the label `captain-helm`, which is the
	// id (and label) of a captain named "Captain Helm": one of them vanished from the classifier.
	it("classifier labels stay unique when a captain's id is `captain-helm`", () => {
		const captains: RouteCaptain[] = [
			{ id: "helm", name: "Helm", purpose: "p", needsYou: [] },
			{ id: "captain-helm", name: "Captain Helm", purpose: "q", needsYou: [] },
		];
		const labels = classifierLabels(captains);
		assert.equal(labels.size, 2);
		assert.deepEqual([...labels.values()].sort(), ["captain-helm", "helm"]);
		assert.equal(labels.get("captain-helm"), "captain-helm");
	});
});
