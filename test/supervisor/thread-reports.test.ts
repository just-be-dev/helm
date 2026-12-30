/**
 * An agent gets its thread's real report whatever Pi takes up behind it in the same run: every answer
 * the thread finished since its last report is in the next one, and a cut never drops a whole answer.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { reportMessage } from "../../src/daemon/supervisor/messages.ts";
import { formatThreadRead } from "../../src/extension/agent/format.ts";
import { FakePiWorld, type FakeReply } from "../../src/pi-child/fake.ts";
import { deferred, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const REPORT = "Done: the parser is fixed.";
const REMARK = "Noted, nothing to rebase.";
const NOTICE = "[helm] main moved";
const ID = "board-1";

describe("supervisor: a thread's report survives what arrives behind it", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	/** The thread reports the agent's Pi got. */
	let reports: string[];
	/** Lets the thread finish its report. */
	let hold: ReturnType<typeof deferred<void>>;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-reports-"));
		reports = [];
		hold = deferred();
	});
	afterEach(async () => {
		await h.close();
		cleanup();
	});

	type Turn = (text: string) => FakeReply | Promise<FakeReply>;
	const world = (turn: Turn) =>
		new FakePiWorld({
			respond: async ({ text, child }) => {
				if (roleOf(child) === "thread") return turn(text);
				if (text.startsWith("[helm] Thread report")) reports.push(text);
				return "ok";
			},
		});
	/** A thread that writes `report` once `hold` opens, and `behind` for anything after its task. */
	const start = async (options: { report?: string; behind?: Turn } = {}) => {
		const behind = options.behind ?? (() => REMARK);
		h = await boot(home, {
			world: world(async (text) => {
				if (!text.includes("fix it")) return behind(text);
				await hold.promise;
				return options.report ?? REPORT;
			}),
		});
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h.supervisor.thread("board-agent").state === "idle");
		const agent = await h.child("agent", "board-agent");
		await agent.request("thread.start", { name: "Fix", task: "fix it", worktree: false });
		await waitFor(() => h.world.children.some((c) => roleOf(c) === "thread" && c.busy));
		return agent;
	};
	const notice = (text = NOTICE) => h.supervisor.deliver(ID, { text, source: "system" });
	/** The thread has finished its report and works on what came behind it. */
	const reportWritten = () => waitFor(() => h.supervisor.pendingFor(ID).answers?.length === 1);
	const inOrder = (text: string | undefined, ...parts: string[]) => {
		const at = parts.map((p) => text?.indexOf(p) ?? -1);
		assert.ok(!at.includes(-1), `${JSON.stringify(parts)} in ${text}`);
		assert.deepEqual(
			at,
			[...at].sort((a, b) => a - b),
		);
	};

	it("a notice taken up behind the report does not replace it", async () => {
		const agent = await start();
		await notice();
		hold.resolve();
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], "finished 2 answers", REPORT, "Later answer (2 of 2)", REMARK);
		// What the app and thread_read show agrees with it.
		const read = await agent.request("thread.read", { threadId: ID, fullReply: true });
		assert.ok(read.thread.lastReply?.startsWith(REPORT));
		inOrder(read.lastReplyFull, REPORT, REMARK);
		assert.equal((await h.event("thread.reply", (e) => e.threadId === ID)).text, read.thread.lastReply);

		// The next report holds only what is new.
		await agent.request("thread.send", { threadId: ID, text: "and now?" });
		await waitFor(() => reports.length === 2);
		assert.ok(!reports[1]?.includes(REPORT) && !reports[1]?.includes("Later answer"));
		assert.equal((await agent.request("thread.read", { threadId: ID, fullReply: true })).thread.lastReply, REMARK);
	});

	it("the cut leaves a short remark whole, takes it from the long report, says so, and thread_read has it all", async () => {
		const long = `${REPORT} ${"x".repeat(6000)} THE END`;
		const agent = await start({ report: long });
		await notice();
		hold.resolve();
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], REPORT, "x".repeat(1900), REMARK, `answer 1 of 2 has ${long.length} characters`, "thread_read");
		assert.ok(!reports[0]?.includes("THE END"));
		assert.ok((reports[0]?.length ?? 0) < 2600);
		const read = await agent.request("thread.read", { threadId: ID, fullReply: true });
		assert.ok((read.thread.lastReply?.length ?? 0) <= 4000);
		inOrder(read.thread.lastReply, REPORT, REMARK);
		inOrder(formatThreadRead(read), "THE END", REMARK);
	});

	it("a question asked with the report keeps both", async () => {
		await start();
		const thread = await h.child("thread", ID);
		await thread.request("thread.ask", { question: "Merge it?" });
		await notice();
		hold.resolve();
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], "needs input", "Question: Merge it?", REPORT, REMARK);
	});

	it("a run that fails behind the report still reports it", async () => {
		await start({ behind: () => ({ text: "", error: "model broke" }) });
		await notice();
		hold.resolve();
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], "failed", "Error: model broke", REPORT);
	});

	const slow = { behind: () => ({ text: REMARK, delayMs: 60_000 }) };

	it("a Pi that dies behind the report still reports it", async () => {
		await start(slow);
		await notice();
		hold.resolve();
		await reportWritten();
		h.world.children.find((c) => roleOf(c) === "thread")?.crash();
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], "failed", REPORT);
		assert.equal(h.supervisor.pendingFor(ID).answers, undefined);
	});

	it("the user's stop behind the report still reports it", async () => {
		await start(slow);
		await notice();
		hold.resolve();
		await reportWritten();
		await h.client.request("thread.stop", { threadId: ID });
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], "The user stopped this thread.", REPORT);
	});

	it("the agent's interrupt keeps the report for the next one", async () => {
		const agent = await start({
			behind: (text) => (text === NOTICE ? { text: REMARK, delayMs: 60_000 } : "Second part done."),
		});
		await notice();
		hold.resolve();
		await reportWritten();
		await agent.request("thread.send", { threadId: ID, text: "do part two", mode: "interrupt" });
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], REPORT, "Second part done.");
	});

	it("a restart behind the report still reports it", async () => {
		await start(slow);
		await notice();
		hold.resolve();
		await reportWritten();
		await h.close();
		h = await boot(home, { world: world(() => "Back.") });
		await waitFor(() => reports.length > 0);
		inOrder(reports.join("\n"), REPORT);
		assert.equal(reports.join("\n").split(REPORT).length, 2, "once");
	});

	it("a report finished in a run that ends waiting on a background command goes with the next one", async () => {
		await start({ behind: (text) => (text === NOTICE ? REMARK : "CI is green.") });
		h.supervisor.updateThread(ID, {
			background: [{ id: "bg-1", command: "ci", waitingOn: "CI", startedAt: new Date().toISOString() }] as never,
		});
		await notice();
		hold.resolve();
		await waitFor(() => h.supervisor.thread(ID).state === "idle");
		assert.deepEqual(reports, [], "held");
		h.supervisor.updateThread(ID, { background: undefined });
		await notice("[helm] CI ended");
		await waitFor(() => reports.length === 1);
		inOrder(reports[0], REPORT, "CI is green.");
	});

	it("batched reports each keep their own answers and their own cut", async () => {
		await start();
		hold.resolve();
		const item = { name: "T", state: "idle" as const, time: "" };
		const text = reportMessage([
			{ ...item, threadId: "t-1", earlier: ["a".repeat(3000), "b".repeat(3000)], text: "short" },
			{ ...item, threadId: "t-2", text: "c".repeat(3000) },
		]);
		inOrder(text, "batched", "t-1", "a".repeat(900), "b".repeat(900), "short", "t-2", "c".repeat(1999));
		assert.match(text, /answer 1 of 3 has 3000 characters, answer 2 of 3 has 3000 characters/);
		assert.match(text, /\(Truncated: 3000 characters\. Use thread_read on t-2 for the rest\.\)/);
	});
});
