/**
 * What an interrupted run hands to its replacement, and what a failed run tells Dispatch.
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

	it("an interrupted thread run's report files are listed in the next report", async () => {
		let workThread: HelmClient | undefined;
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) !== "thread") return "noted";
				if (text === "dig") {
					await workThread?.request("thread.report", { title: "Findings", body: "long notes" });
					return { text: "still digging", delayMs: 60_000 }; // runs until the interrupt
				}
				return `done: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Dig", task: "wait" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		workThread = await h.child("thread", thread.id);
		const reportsBefore = h.eventsOf("agent.message").filter((e) => e.source === "report").length;

		await h.client.request("thread.send", { threadId: thread.id, text: "dig" });
		const filed = await h.event("thread.report", (e) => e.threadId === thread.id);
		const sent = await h.client.request("thread.send", {
			threadId: thread.id,
			text: "stop digging",
			mode: "interrupt",
		});
		assert.equal(sent.delivery, "interrupted");
		await waitFor(() => h?.eventsOf("agent.message").filter((e) => e.source === "report").length === reportsBefore + 1);
		const report = h.eventsOf("agent.message").filter((e) => e.source === "report")[reportsBefore];
		assert.match(report?.text ?? "", /done: stop digging/);
		assert.match(report?.text ?? "", new RegExp(`Report files: ${filed.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	});

	it("the user's message to a worker thread is noted for its agent ", async () => {
		const agentSaw: string[] = [];
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) === "agent") agentSaw.push(text);
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Dig", task: "wait" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const sent = await h.client.request("thread.send", { threadId: thread.id, text: "also check X", mode: "steer" });
		assert.equal(sent.threadId, thread.id);
		// It rides along with the agent's next run (here: the thread's report).
		const note = `The user wrote to ${thread.id} directly: also check X`;
		await waitFor(() =>
			[...agentSaw, ...(h?.supervisor.pendingFor("board-agent").deferred.map((d) => d.text) ?? [])].some((t) =>
				t.includes(note),
			),
		);
	});

	it("needsYouChanged compares with the digest from before an interrupted agent run", async () => {
		let agent: HelmClient | undefined;
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "plan") {
					await agent?.request("digest.needsYou", { add: { text: "Approve the plan?", id: "approve" } });
					return { text: "planning", delayMs: 60_000 }; // runs until the interrupt
				}
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		agent = await h.child("agent", "board-agent");

		await h.client.request("agent.send", { agentId: "board", text: "plan", messageId: "p1" });
		await h.event("digest.changed", (e) => e.needsYouChanged);
		await h.client.request("agent.send", {
			agentId: "board",
			text: "actually",
			mode: "interrupt",
			messageId: "p2",
		});
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === "p2");
		assert.deepEqual(reply.inReplyToAll, ["p1", "p2"]);
		assert.equal(reply.needsYouChanged, true);
	});

	it("a thread already in error that fails to start again publishes thread.state", async () => {
		const world = new FakePiWorld({ failStart: () => "spawn pi ENOENT" });
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "error");
		const errorsOf = () =>
			h?.eventsOf("thread.state").filter((e) => e.threadId === "board-agent" && e.state === "error") ?? [];
		assert.equal(errorsOf().length, 1);
		await assert.rejects(
			h.client.request("agent.send", { agentId: "board", text: "hello?" }),
			(e: HelmError) => e.code === ErrorCode.PiError,
		);
		await waitFor(() => errorsOf().length === 2);
		const again = errorsOf()[1];
		assert.equal(again?.prev, "error");
		assert.match(again?.error ?? "", /ENOENT/);
	});

	it("takes the turn timeout and stall check from config limits", async () => {
		const world = new FakePiWorld({
			respond: ({ child }) => (roleOf(child) === "thread" ? { text: "never", delayMs: 60_000 } : "c"),
		});
		h = await boot(home, { world, config: { limits: { turnTimeoutMinutes: 0.02, stallMinutes: 0.5 } } });
		assert.equal(h.supervisor.options.turnTimeoutMs, 1200);
		assert.equal(h.supervisor.options.stallCheckMs, 30_000);
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Slow", task: "t" });
		const err = await h.event("thread.state", (e) => e.threadId === thread.id && e.state === "error", 5000);
		assert.match(err.error ?? "", /longer than/);
	});

	it("shutdown { force } gives children only a short deadline to exit", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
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

	it("agent.reply carries the error of a run that failed, and the answer before it stands", async () => {
		const hold = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "one") {
					await hold.promise;
					return "first answer";
				}
				if (text === "two") return { text: "", error: "overloaded" };
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		await h.client.request("agent.send", { agentId: "board", text: "one", messageId: "e1" });
		await h.client.request("agent.send", { agentId: "board", text: "two", messageId: "e2" });
		hold.resolve();
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === "e2");
		assert.equal(reply.text, "", "the failed turn does not claim the answer to the message before");
		const first = await h.event("agent.reply", (e) => e.inReplyTo === "e1");
		assert.equal(first.text, "first answer");
		assert.equal(first.error, undefined);
		assert.equal(reply.error, "overloaded");
		assert.equal(h.supervisor.thread("board-agent").state, "error");
		const ok = await h.client.request("agent.send", { agentId: "board", text: "three", messageId: "e3" });
		assert.equal(ok.delivery, "started");
		assert.equal((await h.event("agent.reply", (e) => e.inReplyTo === "e3")).error, undefined);
	});
});
