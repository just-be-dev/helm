import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

describe("supervisor: agents, threads, reports", () => {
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

	it("creates an agent with a Drive and its own thread, and sends the first message", async () => {
		h = await boot(home);
		const { agent, thread } = await h.client.request("agent.create", {
			name: "Board",
			purpose: "Run the board app.",
			alias: "bd",
		});
		assert.equal(agent.id, "board");
		assert.equal(thread.id, "board-agent");
		assert.equal(thread.role, "agent");
		const drive = join(home, "agents", "board", "drive");
		for (const file of ["AGENTS.md", "THREADS.md", "NOTES.md", "digest.json", "DIGEST.md"]) {
			assert.ok(existsSync(join(drive, file)), file);
		}
		assert.equal(thread.cwd, drive);
		const msg = await h.event("agent.message", (e) => e.agentId === "board");
		assert.equal(msg.source, "system");
		assert.equal(msg.delivery, "started");
		const reply = await h.event("agent.reply");
		assert.equal(reply.inReplyToUser, false);
		assert.match(reply.text, /^ok: \[helm\] You are the new agent "Board"/);
		const child = h.world.children[0];
		assert.ok(child);
		assert.equal(child.options.env?.HELM_ROLE, "agent");
		assert.equal(child.options.env?.HELM_THREAD_ID, "board-agent");
		assert.equal(child.options.env?.HELM_AGENT_ID, "board");
		assert.equal(child.options.env?.HELM_CAPTAIN_ID, "board", "the old name, for one release");
		assert.equal(child.options.env?.HELM_HOME, home);
		assert.ok(child.options.env?.HELM_TOKEN);
		assert.equal(child.options.sessionFile, join(home, "agents", "board", "sessions", "board-agent.jsonl"));
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const got = await h.client.request("thread.get", { threadId: "board-agent" });
		assert.equal(got.thread.usage.turns, 1);
		assert.ok(got.thread.lastReply?.startsWith("ok:"));

		await rejects(h.client.request("agent.create", { name: "Other", purpose: "x", alias: "bd" }), ErrorCode.Conflict);
		await rejects(h.client.request("agent.create", { name: "Board", purpose: "x", id: "board" }), ErrorCode.Conflict);
		// A name that is another agent's name, alias or id (any case) would make `@board` ambiguous.
		for (const name of ["Board", "board", "BD"])
			await rejects(h.client.request("agent.create", { name, purpose: "x" }), ErrorCode.Conflict);
		// A new name whose slug is taken gets the next free id.
		const second = await h.client.request("agent.create", { name: "Board!", purpose: "Another." });
		assert.equal(second.agent.id, "board-2");
		// Names are stored as rename stores them: trimmed, single-spaced, at most 64 characters.
		const spaced = await h.client.request("agent.create", { name: "  Pin   board ", purpose: "p" });
		assert.equal(spaced.agent.name, "Pin board");
		await rejects(h.client.request("agent.create", { name: "x".repeat(65), purpose: "p" }), ErrorCode.InvalidParams);
	});

	it("thread.read cuts long messages at maxItemChars and says how long they are", async () => {
		h = await boot(home);
		const { thread } = await h.client.request("agent.create", { name: "Board", purpose: "p" });
		const report = `| A | B |\n| --- | --- |\n${"| Paths | `Issue \\| Pointer` |\n".repeat(300)}End.`;
		const entry = { type: "message", id: "r", timestamp: "t", message: { role: "assistant", content: report } };
		mkdirSync(dirname(thread.sessionFile), { recursive: true });
		writeFileSync(thread.sessionFile, `${JSON.stringify(entry)}\n`);
		const read = async (params: { maxItemChars?: number }) =>
			(await h?.client.request("thread.read", { threadId: thread.id, transcript: true, ...params }))?.transcript
				?.items[0];
		const cut = await read({});
		assert.equal(cut?.text.length, 4000);
		assert.equal(cut?.textChars, report.length);
		const whole = await read({ maxItemChars: 100_000 });
		assert.equal(whole?.text, report);
		assert.equal(whole?.textChars, undefined);
	});

	it("answers user messages with agent.reply, each with its own answer when they were queued into one run", async () => {
		// "one" is held until "two" is queued behind it, so sharing a run does not depend on timing.
		const hold = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "one") await hold.promise;
				return `ok: ${text}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hello" });
		await h.event("agent.reply");
		const first = await h.client.request("agent.send", { agentId: "board", text: "one", messageId: "m1" });
		assert.equal(first.delivery, "started");
		const second = await h.client.request("agent.send", { agentId: "board", text: "two", messageId: "m2" });
		assert.equal(second.delivery, "queued");
		hold.resolve();
		const reply = await h.event("agent.reply", (e) => e.inReplyTo === "m2");
		assert.equal(reply.inReplyToAll, undefined);
		assert.equal(reply.text, "ok: two");
		assert.deepEqual(
			h.eventsOf("agent.reply").map((e) => [e.inReplyToUser, e.text.split("\n").at(-1)]),
			[
				[true, "hello"],
				[true, "ok: one"],
				[true, "ok: two"],
			],
		);
		const messages = h.eventsOf("agent.message").filter((e) => e.source === "user" && e.text !== "hello");
		assert.deepEqual(
			messages.map((m) => [m.messageId, m.delivery]),
			[
				["m1", "started"],
				["m2", "queued"],
			],
		);
	});

	it("starts threads, and a thread turn's end reaches its agent as a report", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "thread" ? `thread did: ${text}` : `agent read: ${text.slice(0, 40)}`,
		});
		h = await boot(home);
		h.world.respond = world.respond;
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.event("agent.reply");
		const agent = await h.child("agent", "board-agent");
		const self = agent.hello.self;
		assert.equal(self?.agent.id, "board");

		const started = await agent.request("thread.start", {
			name: "Fix e2e",
			task: "fix the flaky test",
			kind: "trivial",
		});
		assert.equal(started.thread.id, "board-1");
		assert.equal(started.thread.role, "thread");
		assert.equal(started.thread.thinking, "off");
		assert.equal(started.thread.model.id, "claude-haiku-5-5");
		assert.equal(started.delivery, "started");
		const threadChild = h.world.children.find((c) => c.options.env?.HELM_THREAD_ID === "board-1");
		assert.equal(threadChild?.options.env?.HELM_ROLE, "thread");

		const report = await h.event("agent.message", (e) => e.source === "report");
		assert.match(report.text, /Fix e2e \(`board-1`\) finished its turn/);
		assert.match(report.text, /thread did: fix the flaky test/);
		await waitFor(() =>
			h?.world
				.history(join(home, "agents", "board", "sessions", "board-agent.jsonl"))
				.some((m) => m.text.includes("thread did: fix the flaky test")),
		);
		const replies = h.eventsOf("thread.reply").filter((e) => e.threadId === "board-1");
		assert.equal(replies.length, 1);
		assert.equal(h.supervisor.thread("board-1").state, "idle");

		// Agents may read other agents but not touch their threads.
		await h.client.request("agent.create", { name: "Warp", purpose: "q", firstMessage: "hi" });
		const warpThread = await h.client.request("thread.start", { agentId: "warp", name: "w", task: "t" });
		await rejects(agent.request("thread.send", { threadId: warpThread.thread.id, text: "x" }), ErrorCode.Forbidden);
		await rejects(agent.request("thread.read", { threadId: warpThread.thread.id }), ErrorCode.Forbidden);
		await rejects(agent.request("thread.start", { agentId: "warp", name: "n", task: "t" }), ErrorCode.Forbidden);
		await rejects(agent.request("digest.set", { agentId: "warp", digest: { headline: "x" } }), ErrorCode.Forbidden);
		await rejects(agent.request("thread.stop", { threadId: "board-agent" }), ErrorCode.Forbidden);
		const warp = await agent.request("agent.get", { agentId: "warp" });
		assert.equal(warp.agent.id, "warp");
		assert.equal(
			(await agent.request("thread.list", {})).threads.every((t) => t.agentId === "board"),
			true,
		);

		// A thread connection only sees its own thread.
		const workThread = await h.child("thread", "board-1");
		assert.equal((await workThread.request("thread.get", {})).thread.id, "board-1");
		await rejects(workThread.request("thread.get", { threadId: "board-agent" }), ErrorCode.Forbidden);
		await rejects(
			workThread.request("thread.ask", { threadId: warpThread.thread.id, question: "?" }),
			ErrorCode.Forbidden,
		);
		await rejects(workThread.request("digest.get", { agentId: "warp" }), ErrorCode.Forbidden);
	});

	it("batches reports that arrive while the agent is busy into one message", async () => {
		let releaseAgent: (() => void) | undefined;
		const world = new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) === "thread") return { text: `done ${text}`, delayMs: 5 };
				if (text.startsWith("hold")) await new Promise<void>((r) => (releaseAgent = r));
				return `agent: ${text.slice(0, 30)}`;
			},
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.event("agent.reply");
		await h.client.request("agent.send", { agentId: "board", text: "hold on" });
		await waitFor(() => releaseAgent);
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "task a" });
		await h.client.request("thread.start", { agentId: "board", name: "B", task: "task b" });
		await waitFor(() => h?.supervisor.pendingFor("board-agent").reports.length === 2);
		assert.equal(h.eventsOf("agent.message").filter((e) => e.source === "report").length, 0);
		releaseAgent?.();
		const report = await h.event("agent.message", (e) => e.source === "report");
		assert.match(report.text, /Thread reports \(2, batched/);
		assert.match(report.text, /done task a/);
		assert.match(report.text, /done task b/);
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		assert.equal(h.eventsOf("agent.message").filter((e) => e.source === "report").length, 1);
	});

	it("enforces maxThreadsPerAgent and records usage in status", async () => {
		const world = new FakePiWorld({
			respond: () => ({ text: "x", usage: { costUsd: 0.5, inputTokens: 10, outputTokens: 2 } }),
		});
		h = await boot(home, { world, config: { limits: { maxThreadsPerAgent: 1 } } });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await rejects(h.client.request("thread.start", { agentId: "board", name: "B", task: "b" }), ErrorCode.LimitReached);
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		await waitFor(
			() => h?.supervisor.thread("board-agent").state === "idle" && h.supervisor.thread("board-agent").usage.turns >= 2,
		);
		const status = await h.client.request("status", {});
		assert.ok(status.usage.costUsd >= 1.5, `cost ${status.usage.costUsd}`);
		assert.equal(status.usage.inputTokens, status.usage.turns * 10);
		await h.client.request("thread.archive", { threadId: "board-1" });
		const again = await h.client.request("thread.start", { agentId: "board", name: "B", task: "b" });
		assert.equal(again.thread.id, "board-2");
	});

	it("counts the part of a thread's cost a subscription login covers", async () => {
		const world = new FakePiWorld({ respond: () => ({ text: "x", usage: { costUsd: 0.5 } }) });
		h = await boot(home, {
			world,
			plugin: { billing: (t) => (t.role === "thread" ? "subscription" : "api") },
		});
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		assert.equal(h.supervisor.thread("board-1").usage.subscriptionUsd, 0.5);
		assert.equal(h.supervisor.thread("board-agent").usage.subscriptionUsd, undefined, "an API key: real spend");
		const status = await h.client.request("status", {});
		assert.equal(status.usage.subscriptionUsd, 0.5);
		assert.ok(status.usage.costUsd >= 1);
	});

	it("thread.ask sets needs_input and the agent gets the question", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		let workThread: Awaited<ReturnType<Harness["child"]>> | undefined;
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread" && text === "ask") {
				await workThread?.request("thread.ask", { question: "Which DB?" });
				return "I asked my agent.";
			}
			return `ok: ${text.slice(0, 20)}`;
		};
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "warm up" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		workThread = await h.child("thread", "board-1");
		const report = await workThread.request("thread.report", { title: "Findings", body: "All good." });
		assert.ok(existsSync(report.path));
		assert.ok(readdirSync(join(home, "agents", "board", "drive", "reports")).length === 1);
		await h.client.request("thread.send", { threadId: "board-1", text: "ask" });
		const state = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "needs_input");
		assert.equal(state.needs, "Which DB?");
		const msg = await h.event("agent.message", (e) => e.source === "report" && e.text.includes("Which DB?"));
		assert.match(msg.text, /needs input/);
		// An answer starts a run and clears the question.
		await h.client.request("thread.send", { threadId: "board-1", text: "Postgres" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		assert.equal(h.supervisor.thread("board-1").needs, undefined);
	});

	it("archives, unarchives, and deletes agents without deleting thread files", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "a" });
		await waitFor(() => h?.supervisor.thread("board-1").state === "idle");
		const archived = await h.client.request("agent.archive", { agentId: "board" });
		assert.equal(archived.agent.state, "archived");
		await rejects(h.client.request("agent.send", { agentId: "board", text: "x" }), ErrorCode.InvalidState);
		assert.equal((await h.client.request("agent.list", {})).agents.length, 0);
		assert.equal((await h.client.request("agent.list", { includeArchived: true })).agents.length, 1);
		await h.client.request("agent.unarchive", { agentId: "board" });
		const sent = await h.client.request("agent.send", { agentId: "board", text: "back" });
		assert.equal(sent.delivery, "started");
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");

		await h.client.request("agent.delete", { agentId: "board" });
		assert.equal(existsSync(join(home, "agents", "board")), false);
		const deleted = readdirSync(join(home, "deleted"));
		assert.equal(deleted.length, 1);
		const threadJson = JSON.parse(
			readFileSync(join(home, "deleted", deleted[0] as string, "threads", "board-1.json"), "utf8"),
		);
		assert.equal(threadJson.state, "archived");
		assert.ok(h.eventsOf("thread.archived").some((e) => e.threadId === "board-1"));
		assert.equal(h.supervisor.stats().processes, 0);
		const created = await h.client.request("agent.create", { name: "Board", purpose: "again", firstMessage: "hi" });
		// The deleted agent's thread directory (worktrees/board/a-1) remains, so its id is not
		// reused: a new "board" would share worktree paths and helm/board/* branch names with it.
		assert.equal(created.agent.id, "board-2");
	});
});
