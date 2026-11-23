/**
 * What an interrupted run hands to its replacement, and what a failed run tells the bridge.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { HelmClient } from "../../src/client/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

describe("supervisor: interrupted and failed runs", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-run-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("an interrupted crew run's report files are listed in the next report", async () => {
		let crew: HelmClient | undefined;
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) !== "crew") return "noted";
				if (text === "dig") {
					await crew?.request("crew.report", { title: "Findings", body: "long notes" });
					return { text: "still digging", delayMs: 60_000 }; // runs until the interrupt
				}
				return `done: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Dig", task: "wait" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		crew = await h.child("crew", thread.id);
		const reportsBefore = h.eventsOf("captain.message").filter((e) => e.source === "report").length;

		await h.client.request("thread.send", { threadId: thread.id, text: "dig" });
		const filed = await h.event("thread.report", (e) => e.threadId === thread.id);
		const sent = await h.client.request("thread.send", {
			threadId: thread.id,
			text: "stop digging",
			mode: "interrupt",
		});
		assert.equal(sent.delivery, "interrupted");
		await waitFor(
			() => h?.eventsOf("captain.message").filter((e) => e.source === "report").length === reportsBefore + 1,
		);
		const report = h.eventsOf("captain.message").filter((e) => e.source === "report")[reportsBefore];
		assert.match(report?.text ?? "", /done: stop digging/);
		assert.match(report?.text ?? "", new RegExp(`Report files: ${filed.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	});

	it("needsYouChanged compares with the digest from before an interrupted captain run", async () => {
		let captain: HelmClient | undefined;
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "plan") {
					await captain?.request("digest.needsYou", { add: { text: "Approve the plan?", id: "approve" } });
					return { text: "planning", delayMs: 60_000 }; // runs until the interrupt
				}
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		captain = await h.child("captain", "board-captain");

		await h.client.request("captain.send", { captainId: "board", text: "plan", messageId: "p1" });
		await h.event("digest.changed", (e) => e.needsYouChanged);
		await h.client.request("captain.send", {
			captainId: "board",
			text: "actually",
			mode: "interrupt",
			messageId: "p2",
		});
		const reply = await h.event("captain.reply", (e) => e.inReplyTo === "p2");
		assert.deepEqual(reply.inReplyToAll, ["p1", "p2"]);
		assert.equal(reply.needsYouChanged, true);
	});

	it("a thread already in error that fails to start again publishes thread.state", async () => {
		const world = new FakePiWorld({ failStart: () => "spawn pi ENOENT" });
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "error");
		const errorsOf = () =>
			h?.eventsOf("thread.state").filter((e) => e.threadId === "board-captain" && e.state === "error") ?? [];
		assert.equal(errorsOf().length, 1);
		await assert.rejects(
			h.client.request("captain.send", { captainId: "board", text: "hello?" }),
			(e: HelmError) => e.code === ErrorCode.PiError,
		);
		await waitFor(() => errorsOf().length === 2);
		const again = errorsOf()[1];
		assert.equal(again?.prev, "error");
		assert.match(again?.error ?? "", /ENOENT/);
	});

	it("takes the turn timeout and stall check from config limits", async () => {
		const world = new FakePiWorld({
			respond: ({ child }) => (roleOf(child) === "crew" ? { text: "never", delayMs: 60_000 } : "c"),
		});
		h = await boot(home, { world, config: { limits: { turnTimeoutMinutes: 0.02, stallMinutes: 0.5 } } });
		assert.equal(h.supervisor.options.turnTimeoutMs, 1200);
		assert.equal(h.supervisor.options.stallCheckMs, 30_000);
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Slow", task: "t" });
		const err = await h.event("thread.state", (e) => e.threadId === thread.id && e.state === "error", 5000);
		assert.match(err.error ?? "", /longer than/);
	});

	it("shutdown { force } gives children only a short deadline to exit", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const child = world.live()[0];
		assert.ok(child);
		child.stop = () => new Promise(() => {}); // never exits
		const started = Date.now();
		await h.daemon.shutdown("test", { force: true });
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 4000, `forced shutdown took ${elapsed} ms`);
		assert.ok(h.logs.some((l) => l.includes("did not exit during shutdown")));
		assert.ok(h.logs.some((l) => l.includes("shutting down (forced)")));
	});

	it("captain.reply carries the error of a run that failed after writing some text", async () => {
		const hold = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "one") {
					await hold.promise;
					return "partial answer";
				}
				if (text === "two") return { text: "", error: "overloaded" };
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		await h.client.request("captain.send", { captainId: "board", text: "one", messageId: "e1" });
		await h.client.request("captain.send", { captainId: "board", text: "two", messageId: "e2" });
		hold.resolve();
		const reply = await h.event("captain.reply", (e) => e.inReplyTo === "e2");
		assert.equal(reply.text, "partial answer");
		assert.equal(reply.error, "overloaded");
		assert.equal(h.supervisor.thread("board-captain").state, "error");
		const ok = await h.client.request("captain.send", { captainId: "board", text: "three", messageId: "e3" });
		assert.equal(ok.delivery, "started");
		assert.equal((await h.event("captain.reply", (e) => e.inReplyTo === "e3")).error, undefined);
	});
});
