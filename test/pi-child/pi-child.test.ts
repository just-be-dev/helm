import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { type PiChildEvent, piArgs, RpcPiChild, readTranscript, type SettledRun } from "../../src/pi-child/index.ts";
import { helmLogLine } from "../../src/pi-child/rpc-child.ts";
import { tempHome } from "../helpers.ts";

const fakePi = fileURLToPath(new URL("../fixtures/fake-pi.ts", import.meta.url));

describe("piArgs", () => {
	it("builds the pi command line", () => {
		assert.deepEqual(
			piArgs({
				sessionFile: "/s.jsonl",
				cwd: "/",
				model: { provider: "anthropic", id: "claude-haiku-4-5" },
				thinking: "low",
				appendSystemPrompt: ["extra"],
				extensions: ["/ext.ts"],
				extraArgs: ["--offline"],
			}),
			[
				"--mode",
				"rpc",
				"--session",
				"/s.jsonl",
				"--model",
				"anthropic/claude-haiku-4-5",
				"--thinking",
				"low",
				"--append-system-prompt",
				"extra",
				"-e",
				"/ext.ts",
				"--offline",
			],
		);
	});
});

describe("RpcPiChild (against a protocol-faithful fake pi process)", () => {
	let home: string;
	let cleanup: () => void;
	// Every child a test makes is stopped after it, also when the test fails: a fake pi left
	// running keeps this test file's process alive forever.
	const made: RpcPiChild[] = [];
	before(() => {
		({ home, cleanup } = tempHome());
		chmodSync(fakePi, 0o755);
	});
	afterEach(async () => {
		await Promise.all(made.splice(0).map((c) => c.stop({ timeoutMs: 2000 })));
	});
	after(() => cleanup());

	const make = (dialog?: boolean): RpcPiChild => {
		const child = new RpcPiChild({
			sessionFile: join(home, "s", "t.jsonl"),
			cwd: home,
			command: fakePi,
			...(dialog ? { dialogHandler: () => ({ confirmed: true }) } : {}),
		});
		made.push(child);
		return child;
	};

	/**
	 * The next settled run. Listen before prompting: the fake answers an instant prompt with the
	 * response and the whole run in one write, so the run can settle before `prompt()` resolves.
	 */
	const nextSettled = (child: RpcPiChild): Promise<SettledRun> =>
		new Promise((resolve) => {
			const off = child.on((e) => {
				if (e.type !== "settled") return;
				off();
				resolve(e.run);
			});
		});

	it("starts, prompts, settles with the final text and summed usage, and stops cleanly", async () => {
		const child = make();
		const events: PiChildEvent[] = [];
		child.on((e) => events.push(e));
		const info = await child.start();
		assert.equal(info.sessionFile, join(home, "s", "t.jsonl"));
		assert.equal(child.status, "ready");
		assert.ok(child.pid);

		const settled = nextSettled(child);
		const prompted = child.prompt("hello");
		assert.equal(child.busy, true, "busy from the moment a prompt is sent");
		assert.equal(await prompted, "started");
		const run = await settled;
		assert.equal(run.text, "echo: hello");
		assert.equal(run.aborted, false);
		assert.equal(run.assistantMessages, 2);
		assert.deepEqual(run.usage, {
			inputTokens: 20,
			outputTokens: 10,
			cacheReadTokens: 2,
			cacheWriteTokens: 4,
			costUsd: 0.002,
		});
		assert.equal(child.busy, false);
		assert.ok(events.some((x) => x.type === "run_start"));
		assert.ok(events.some((x) => x.type === "pi_event" && x.event.type === "agent_settled"));

		await child.stop();
		assert.equal(child.status, "exited");
		const exit = events.find((x) => x.type === "exit");
		assert.ok(exit && exit.type === "exit" && exit.expected && exit.code === 0);
		assert.match(exit.type === "exit" ? exit.stderrTail : "", /stdin closed/);
		const logs = events.flatMap((x) => (x.type === "log" ? [x.message] : []));
		assert.deepEqual(logs, ["compaction: fake log line"], "only `[helm]` stderr lines, joined across writes");
	});

	it("reads Helm's log lines from stderr", () => {
		assert.equal(helmLogLine("[helm] compaction: GUARD: x\r"), "compaction: GUARD: x");
		assert.equal(helmLogLine("fake-pi started"), undefined);
	});

	it("says when an answer ended and a queued message follows, not for one steered in between tool calls", async () => {
		const child = make();
		const ends: PiChildEvent[] = [];
		child.on((e) => e.type === "answer_end" && ends.push(e));
		await child.start();
		const settled = nextSettled(child);
		await child.prompt("tool");
		assert.equal(await child.prompt("steered", "steer"), "queued");
		assert.equal(await child.prompt(" a note\n", "followUp"), "queued");
		const run = await settled;
		assert.deepEqual(ends, [{ type: "answer_end", text: "tool done", next: " a note\n" }]);
		assert.equal(run.text, "echo:  a note");
		assert.equal(run.tailText, "echo:  a note");

		const single = nextSettled(child);
		await child.prompt("hello");
		assert.equal((await single).tailText, undefined);
		assert.equal(ends.length, 1);
		await child.stop();
	});

	it("rejects a prompt during a run without a behavior, and aborts", async () => {
		const child = make();
		await child.start();
		const settled = nextSettled(child);
		await child.prompt("slow");
		await assert.rejects(child.prompt("again"), /already processing/);
		await child.abort();
		assert.equal((await settled).aborted, true);
		await child.stop();
	});

	it("sends a prompt again while Pi is compacting (an idle compaction raced it)", async () => {
		const child = make();
		await child.start();
		const first = nextSettled(child);
		await child.prompt("compact");
		await first;
		// Pi now rejects prompts for 600 ms; the child retries until it is accepted.
		const started = Date.now();
		const second = nextSettled(child);
		assert.equal(await child.prompt("after"), "started");
		assert.ok(Date.now() - started >= 300, "waited for the compaction");
		assert.equal((await second).text, "echo: after");
		await child.stop();
	});

	it("answers dialogs with the handler (default: cancel) and reports model errors", async () => {
		const cancelled = make();
		const dialogs: PiChildEvent[] = [];
		cancelled.on((e) => e.type === "dialog" && dialogs.push(e));
		await cancelled.start();
		let settled = nextSettled(cancelled);
		await cancelled.prompt("ask");
		assert.match((await settled).text, /"cancelled":true/);
		assert.equal(dialogs.length, 1);
		await cancelled.stop();

		const confirming = make(true);
		await confirming.start();
		settled = nextSettled(confirming);
		await confirming.prompt("ask");
		assert.match((await settled).text, /"confirmed":true/);
		const errors: PiChildEvent[] = [];
		confirming.on((e) => e.type === "error" && errors.push(e));
		settled = nextSettled(confirming);
		await confirming.prompt("fail");
		const failed = await settled;
		assert.equal(failed.stopReason, "error");
		assert.equal(failed.errorMessage, "overloaded");
		assert.equal(errors.length, 1);
		await confirming.stop();
	});

	it("fails start() with a clear error when the command does not exist", async () => {
		const child = new RpcPiChild({ sessionFile: join(home, "x.jsonl"), cwd: home, command: join(home, "no-such-pi") });
		made.push(child);
		// It never ran: the error names the spawn failure, not "pi exited (code=null signal=null)".
		await assert.rejects(child.start(), (error: Error) => {
			assert.match(error.message, /^failed to run ".*no-such-pi": spawn .*ENOENT/);
			assert.doesNotMatch(error.message, /code=null/);
			return true;
		});
		assert.equal(child.status, "exited");
	});
});

describe("FakePiChild", () => {
	it("runs turns, queues follow-ups inside the run, and remembers per session file", async () => {
		const world = new FakePiWorld({ respond: ({ text, history }) => `${text} (${history.length} before)` });
		const a = world.spawn({ sessionFile: "/s1", cwd: "/" });
		await a.start();
		assert.equal(await a.prompt("one"), "started");
		await assert.rejects(a.prompt("x"), /streamingBehavior/);
		assert.equal(await a.followUp("two"), "queued");
		const run = await a.waitForSettled(1000);
		assert.equal(run?.text, "two (2 before)");
		assert.equal(run?.assistantMessages, 2);
		await a.stop();

		const b = world.spawn({ sessionFile: "/s1", cwd: "/" });
		await b.start();
		await b.prompt("three");
		assert.equal((await b.waitForSettled(1000))?.text, "three (4 before)");
		assert.deepEqual(
			world.history("/s1").map((m) => m.role),
			["user", "assistant", "user", "assistant", "user", "assistant"],
		);
		assert.equal(world.children.length, 2);
		b.crash();
		assert.equal(b.status, "exited");
		const exit = b.events.find((e) => e.type === "exit");
		assert.ok(exit && exit.type === "exit" && !exit.expected);
	});

	it("supports abort, errors, dialogs, and start failures", async () => {
		const world = new FakePiWorld({
			delayMs: 50,
			respond: ({ text }) =>
				text === "boom"
					? { text: "", error: "rate limited", delayMs: 0 }
					: text === "ask"
						? {
								text: "asked",
								delayMs: 0,
								dialog: { type: "extension_ui_request", id: "1", method: "confirm", title: "t", message: "m" },
							}
						: text,
			failStart: (o) => (o.cwd === "/bad" ? "no pi" : undefined),
		});
		const c = world.spawn({ sessionFile: "/s2", cwd: "/" });
		await c.start();
		await c.prompt("slow");
		await c.abort();
		assert.equal(c.busy, false);
		assert.equal((c.events.find((e) => e.type === "settled") as { run: { aborted: boolean } }).run.aborted, true);
		await c.prompt("boom");
		assert.equal((await c.waitForSettled(1000))?.errorMessage, "rate limited");
		await c.prompt("ask");
		await c.waitForSettled(1000);
		const dialog = c.events.find((e) => e.type === "dialog");
		assert.deepEqual(dialog?.type === "dialog" ? dialog.answer : undefined, { cancelled: true });
		await assert.rejects(world.spawn({ sessionFile: "/s3", cwd: "/bad" }).start(), /no pi/);
	});
});

describe("readTranscript details", () => {
	it("carries tool calls, results, thinking, usage and pages back with beforeEntryId", () => {
		const { home, cleanup } = tempHome();
		try {
			const file = join(home, "d.jsonl");
			const lines = [
				{ type: "message", id: "a1", timestamp: "t1", message: { role: "user", content: "go" } },
				{
					type: "message",
					id: "a2",
					timestamp: "t2",
					message: {
						role: "assistant",
						model: "claude-x",
						durationMs: 2100,
						stopReason: "toolUse",
						usage: { input: 10, output: 20, cacheRead: 5, cacheWrite: 1, cost: { total: 0.01 } },
						content: [
							{ type: "thinking", thinking: "plan it" },
							{
								type: "toolCall",
								id: "c1",
								name: "edit",
								arguments: { path: "a.ts", oldText: "x".repeat(5000), newText: "y" },
							},
						],
					},
				},
				{
					type: "message",
					id: "a3",
					timestamp: "t3",
					message: {
						role: "toolResult",
						toolName: "edit",
						toolCallId: "c1",
						durationMs: 7,
						content: [{ type: "text", text: "ok" }],
						details: { diff: "numbered", patch: "@@ -1 +1 @@\n-x\n+y\n" },
					},
				},
				{ type: "compaction", id: "a4", timestamp: "t4", summary: "sum", tokensBefore: 9000 },
				{
					type: "message",
					id: "a5",
					timestamp: "t5",
					message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" },
				},
			];
			writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
			const all = readTranscript(file);
			const [, asst, tool, summary, err] = all.items;
			assert.equal(asst?.thinking, "plan it");
			assert.equal(asst?.toolCalls?.[0]?.id, "c1");
			assert.equal(String(asst?.toolCalls?.[0]?.args.oldText).length, 4000);
			assert.deepEqual(asst?.usage, { input: 10, output: 20, cacheRead: 5, cacheWrite: 1, costUsd: 0.01 });
			assert.equal(asst?.durationMs, 2100);
			assert.equal(tool?.toolCallId, "c1");
			assert.equal(tool?.durationMs, 7);
			assert.equal(tool?.diff, "@@ -1 +1 @@\n-x\n+y\n");
			assert.equal(summary?.tokensBefore, 9000);
			assert.equal(err?.errorMessage, "boom");
			const older = readTranscript(file, { beforeEntryId: "a4", limit: 2 });
			assert.deepEqual(
				older.items.map((i) => i.entryId),
				["a2", "a3"],
			);
			assert.equal(older.truncated, true);
		} finally {
			cleanup();
		}
	});

	it("marks a cut message with its full length, and keeps it whole under a larger maxItemChars", () => {
		const { home, cleanup } = tempHome();
		try {
			// A report whose table crosses the 4000-character default (plato-32 was cut at "`Iss").
			const row = "| Paths | `Issue \\| Pointer` tree with `path` | Keep. Use a `DecodeError(path, cause)`. |\n";
			const report = `| Concern | Effect | Telos fit |\n| --- | --- | --- |\n${row.repeat(60)}\nThe end.`;
			const file = join(home, "r.jsonl");
			const lines = [
				{ type: "message", id: "u", timestamp: "t", message: { role: "user", content: "short" } },
				{
					type: "message",
					id: "r",
					timestamp: "t",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }] },
				},
			];
			writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
			assert.ok(report.length > 4000);
			const [user, cut] = readTranscript(file).items;
			assert.equal(user?.textChars, undefined);
			assert.equal(cut?.text.length, 4000);
			assert.ok(cut?.text.endsWith("…"));
			assert.equal(cut?.textChars, report.length);
			const [, whole] = readTranscript(file, { maxItemChars: 100_000 }).items;
			assert.equal(whole?.text, report);
			assert.equal(whole?.textChars, undefined);
		} finally {
			cleanup();
		}
	});
});

describe("readTranscript", () => {
	it("reads messages after a cursor and skips system entries and torn lines", () => {
		const { home, cleanup } = tempHome();
		try {
			const file = join(home, "s.jsonl");
			const lines = [
				{ type: "session", version: 3, id: "sess", timestamp: "t0", cwd: "/" },
				{ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "system", content: "" } },
				{ type: "message", id: "e1", parentId: "e0", timestamp: "t1", message: { role: "user", content: "hi" } },
				{
					type: "message",
					id: "e2",
					parentId: "e1",
					timestamp: "t2",
					message: {
						role: "assistant",
						content: [
							{ type: "text", text: "hello" },
							{ type: "toolCall", name: "bash" },
						],
					},
				},
				{
					type: "message",
					id: "e3",
					parentId: "e2",
					timestamp: "t3",
					message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "nope" }] },
				},
			];
			writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"type":"mess`);
			const all = readTranscript(file);
			assert.deepEqual(
				all.items.map((i) => [i.entryId, i.role, i.text]),
				[
					["e1", "user", "hi"],
					["e2", "assistant", "hello\n[tool: bash]"],
					["e3", "tool", "nope"],
				],
			);
			assert.equal(all.lastEntryId, "e3");
			assert.equal(all.items[2]?.isError, true);
			assert.deepEqual(
				readTranscript(file, { sinceEntryId: "e2" }).items.map((i) => i.entryId),
				["e3"],
			);
			assert.deepEqual(readTranscript(join(home, "missing.jsonl")), { items: [] });
		} finally {
			cleanup();
		}
	});
});
