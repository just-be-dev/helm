import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

async function rejects(promise: Promise<unknown>, code: number): Promise<void> {
	await assert.rejects(promise, (error: HelmError) => {
		assert.equal(error.code, code, error.message);
		return true;
	});
}

describe("supervisor: captains, threads, reports", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-sup-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("creates a captain with a Drive and its own thread, and sends the first message", async () => {
		h = await boot(home);
		const { captain, thread } = await h.client.request("captain.create", {
			name: "Board",
			purpose: "Run the board app.",
			alias: "bd",
		});
		assert.equal(captain.id, "board");
		assert.equal(thread.id, "board-captain");
		assert.equal(thread.role, "captain");
		const drive = join(home, "captains", "board", "drive");
		for (const file of ["AGENTS.md", "CREW.md", "NOTES.md", "digest.json", "DIGEST.md"]) {
			assert.ok(existsSync(join(drive, file)), file);
		}
		assert.equal(thread.cwd, drive);
		const msg = await h.event("captain.message", (e) => e.captainId === "board");
		assert.equal(msg.source, "system");
		assert.equal(msg.delivery, "started");
		const reply = await h.event("captain.reply");
		assert.equal(reply.inReplyToUser, false);
		assert.match(reply.text, /^ok: \[helm\] You are the new captain "Board"/);
		const child = h.world.children[0];
		assert.ok(child);
		assert.equal(child.options.env?.HELM_ROLE, "captain");
		assert.equal(child.options.env?.HELM_THREAD_ID, "board-captain");
		assert.equal(child.options.env?.HELM_CAPTAIN_ID, "board");
		assert.equal(child.options.env?.HELM_HOME, home);
		assert.ok(child.options.env?.HELM_TOKEN);
		assert.equal(child.options.sessionFile, join(home, "captains", "board", "sessions", "board-captain.jsonl"));
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const got = await h.client.request("thread.get", { threadId: "board-captain" });
		assert.equal(got.thread.usage.turns, 1);
		assert.ok(got.thread.lastReply?.startsWith("ok:"));

		await rejects(h.client.request("captain.create", { name: "Other", purpose: "x", alias: "bd" }), ErrorCode.Conflict);
		await rejects(h.client.request("captain.create", { name: "Board", purpose: "x", id: "board" }), ErrorCode.Conflict);
		// A name that is another captain's name, alias or id (any case) would make `@board` ambiguous.
		for (const name of ["Board", "board", "BD"])
			await rejects(h.client.request("captain.create", { name, purpose: "x" }), ErrorCode.Conflict);
		// A new name whose slug is taken gets the next free id.
		const second = await h.client.request("captain.create", { name: "Board!", purpose: "Another." });
		assert.equal(second.captain.id, "board-2");
		// Names are stored as rename stores them: trimmed, single-spaced, at most 64 characters.
		const spaced = await h.client.request("captain.create", { name: "  Pin   board ", purpose: "p" });
		assert.equal(spaced.captain.name, "Pin board");
		await rejects(h.client.request("captain.create", { name: "x".repeat(65), purpose: "p" }), ErrorCode.InvalidParams);
	});

	it("answers user messages with captain.reply, batching queued ones into one run", async () => {
		// "one" is held until "two" is queued behind it, so the batching does not depend on timing.
		const hold = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "one") await hold.promise;
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("captain.reply");
		const first = await h.client.request("captain.send", { captainId: "board", text: "one", messageId: "m1" });
		assert.equal(first.delivery, "started");
		const second = await h.client.request("captain.send", { captainId: "board", text: "two", messageId: "m2" });
		assert.equal(second.delivery, "queued");
		hold.resolve();
		const reply = await h.event("captain.reply", (e) => e.inReplyTo === "m2");
		assert.deepEqual(reply.inReplyToAll, ["m1", "m2"]);
		assert.equal(reply.text, "ok: two");
		// One reply to the first message ("hello", a user message) and one to m1 + m2.
		assert.equal(h.eventsOf("captain.reply").filter((e) => e.inReplyToUser).length, 2);
		const messages = h.eventsOf("captain.message").filter((e) => e.source === "user" && e.text !== "hello");
		assert.deepEqual(
			messages.map((m) => [m.messageId, m.delivery]),
			[
				["m1", "started"],
				["m2", "queued"],
			],
		);
	});

	it("starts crew threads, and a crew turn's end reaches its captain as a report", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "crew" ? `crew did: ${text}` : `captain read: ${text.slice(0, 40)}`,
		});
		h = await boot(home);
		h.world.respond = world.respond;
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.event("captain.reply");
		const captain = await h.child("captain", "board-captain");
		const self = captain.hello.self;
		assert.equal(self?.captain.id, "board");

		const started = await captain.request("thread.start", {
			name: "Fix e2e",
			task: "fix the flaky test",
			kind: "trivial",
		});
		assert.equal(started.thread.id, "board-1");
		assert.equal(started.thread.role, "crew");
		assert.equal(started.thread.thinking, "off");
		assert.equal(started.thread.model.id, "claude-haiku-5-5");
		assert.equal(started.delivery, "started");
		const crewChild = h.world.children.find((c) => c.options.env?.HELM_THREAD_ID === "board-1");
		assert.equal(crewChild?.options.env?.HELM_ROLE, "crew");

		const report = await h.event("captain.message", (e) => e.source === "report");
		assert.match(report.text, /Fix e2e \(`board-1`\) finished its turn/);
		assert.match(report.text, /crew did: fix the flaky test/);
		await waitFor(() =>
			h?.world
				.history(join(home, "captains", "board", "sessions", "board-captain.jsonl"))
				.some((m) => m.text.includes("crew did: fix the flaky test")),
		);
		const replies = h.eventsOf("thread.reply").filter((e) => e.threadId === "board-1");
		assert.equal(replies.length, 1);
		assert.equal(h.supervisor.thread("board-1").state, "idle");

		// Captains may read other captains but not touch their crew.
		await h.client.request("captain.create", { name: "Warp", purpose: "q", firstMessage: "hi" });
		const warpThread = await h.client.request("thread.start", { captainId: "warp", name: "w", task: "t" });
		await rejects(captain.request("thread.send", { threadId: warpThread.thread.id, text: "x" }), ErrorCode.Forbidden);
		await rejects(captain.request("thread.read", { threadId: warpThread.thread.id }), ErrorCode.Forbidden);
		await rejects(captain.request("thread.start", { captainId: "warp", name: "n", task: "t" }), ErrorCode.Forbidden);
		await rejects(captain.request("digest.set", { captainId: "warp", digest: { headline: "x" } }), ErrorCode.Forbidden);
		await rejects(captain.request("thread.stop", { threadId: "board-captain" }), ErrorCode.Forbidden);
		const warp = await captain.request("captain.get", { captainId: "warp" });
		assert.equal(warp.captain.id, "warp");
		assert.equal(
			(await captain.request("thread.list", {})).threads.every((t) => t.captainId === "board"),
			true,
		);

		// A crew connection only sees its own thread.
		const crew = await h.child("crew", "board-1");
		assert.equal((await crew.request("thread.get", {})).thread.id, "board-1");
		await rejects(crew.request("thread.get", { threadId: "board-captain" }), ErrorCode.Forbidden);
		await rejects(crew.request("crew.ask", { threadId: warpThread.thread.id, question: "?" }), ErrorCode.Forbidden);
		await rejects(crew.request("digest.get", { captainId: "warp" }), ErrorCode.Forbidden);
	});

	it("batches reports that arrive while the captain is busy into one message", async () => {
		let releaseCaptain: (() => void) | undefined;
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) === "crew") return { text: `done ${text}`, delayMs: 5 };
				if (text.startsWith("hold")) await new Promise<void>((r) => (releaseCaptain = r));
				return `captain: ${text.slice(0, 30)}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.event("captain.reply");
		await h.client.request("captain.send", { captainId: "board", text: "hold on" });
		await waitFor(() => releaseCaptain);
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "task a" });
		await h.client.request("thread.start", { captainId: "board", name: "B", task: "task b" });
		await waitFor(() => h?.supervisor.pendingFor("board-captain").reports.length === 2);
		assert.equal(h.eventsOf("captain.message").filter((e) => e.source === "report").length, 0);
		releaseCaptain?.();
		const report = await h.event("captain.message", (e) => e.source === "report");
		assert.match(report.text, /Crew reports \(2, batched/);
		assert.match(report.text, /done task a/);
		assert.match(report.text, /done task b/);
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		assert.equal(h.eventsOf("captain.message").filter((e) => e.source === "report").length, 1);
	});

	it("enforces maxCrewPerCaptain and records usage in status", async () => {
		const world = new FakePiWorld({
			respond: () => ({ text: "x", usage: { costUsd: 0.5, inputTokens: 10, outputTokens: 2 } }),
		});
		h = await boot(home, { world, config: { limits: { maxCrewPerCaptain: 1 } } });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "a" });
		await rejects(
			h.client.request("thread.start", { captainId: "board", name: "B", task: "b" }),
			ErrorCode.LimitReached,
		);
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		await waitFor(
			() =>
				h?.supervisor.thread("board-captain").state === "idle" && h.supervisor.thread("board-captain").usage.turns >= 2,
		);
		const status = await h.client.request("status", {});
		assert.ok(status.usage.costUsd >= 1.5, `cost ${status.usage.costUsd}`);
		assert.equal(status.usage.inputTokens, status.usage.turns * 10);
		await h.client.request("thread.archive", { threadId: "board-1" });
		const again = await h.client.request("thread.start", { captainId: "board", name: "B", task: "b" });
		assert.equal(again.thread.id, "board-2");
	});

	it("counts the part of a thread's cost a subscription login covers", async () => {
		const world = new FakePiWorld({ respond: () => ({ text: "x", usage: { costUsd: 0.5 } }) });
		h = await boot(home, {
			world,
			plugin: { billing: (t) => (t.role === "crew" ? "subscription" : "api") },
		});
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "a" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		assert.equal(h.supervisor.thread("board-1").usage.subscriptionUsd, 0.5);
		assert.equal(h.supervisor.thread("board-captain").usage.subscriptionUsd, undefined, "an API key: real spend");
		const status = await h.client.request("status", {});
		assert.equal(status.usage.subscriptionUsd, 0.5);
		assert.ok(status.usage.costUsd >= 1);
	});

	it("crew.ask sets needs_input and the captain gets the question", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		let crew: Awaited<ReturnType<Harness["child"]>> | undefined;
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "crew" && text === "ask") {
				await crew?.request("crew.ask", { question: "Which DB?" });
				return "I asked my captain.";
			}
			return `ok: ${text.slice(0, 20)}`;
		};
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "warm up" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		crew = await h.child("crew", "board-1");
		const report = await crew.request("crew.report", { title: "Findings", body: "All good." });
		assert.ok(existsSync(report.path));
		assert.ok(readdirSync(join(home, "captains", "board", "drive", "reports")).length === 1);
		await h.client.request("thread.send", { threadId: "board-1", text: "ask" });
		const state = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "needs_input");
		assert.equal(state.needs, "Which DB?");
		const msg = await h.event("captain.message", (e) => e.source === "report" && e.text.includes("Which DB?"));
		assert.match(msg.text, /needs input/);
		// An answer starts a run and clears the question.
		await h.client.request("thread.send", { threadId: "board-1", text: "Postgres" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		assert.equal(h.supervisor.thread("board-1").needs, undefined);
	});

	it("archives, unarchives, and deletes captains without deleting thread files", async () => {
		h = await boot(home);
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "a" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		const archived = await h.client.request("captain.archive", { captainId: "board" });
		assert.equal(archived.captain.state, "archived");
		await rejects(h.client.request("captain.send", { captainId: "board", text: "x" }), ErrorCode.InvalidState);
		assert.equal((await h.client.request("captain.list", {})).captains.length, 0);
		assert.equal((await h.client.request("captain.list", { includeArchived: true })).captains.length, 1);
		await h.client.request("captain.unarchive", { captainId: "board" });
		const sent = await h.client.request("captain.send", { captainId: "board", text: "back" });
		assert.equal(sent.delivery, "started");
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");

		await h.client.request("captain.delete", { captainId: "board" });
		assert.equal(existsSync(join(home, "captains", "board")), false);
		const deleted = readdirSync(join(home, "deleted"));
		assert.equal(deleted.length, 1);
		const threadJson = JSON.parse(
			readFileSync(join(home, "deleted", deleted[0] as string, "threads", "board-1.json"), "utf8"),
		);
		assert.equal(threadJson.state, "archived");
		assert.ok(h.eventsOf("thread.archived").some((e) => e.threadId === "board-1"));
		assert.equal(h.supervisor.stats().processes, 0);
		const created = await h.client.request("captain.create", { name: "Board", purpose: "again", firstMessage: "hi" });
		// The deleted captain's crew directory (worktrees/board/a-1) remains, so its id is not
		// reused: a new "board" would share worktree paths and helm/board/* branch names with it.
		assert.equal(created.captain.id, "board-2");
	});
});
