/**
 * Independent review (cost area): agents waking each other, runs that never end, retries,
 * restart recovery, schedules, idle stop, and slots.
 *
 * Regression tests for the review findings (each failed before its fix) and one cheap check
 * (SOUND) that passed as built.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { PiChild, PiChildEvent, PiChildFactory, PiChildListener } from "../../src/pi-child/types.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { sleep, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "../supervisor/harness.ts";

const FAST = { commandTimeoutMs: 200, stopTimeoutMs: 100, killWaitMs: 200 };

/**
 * Wrap the fake world's children so that thread runs look like real Pi runs that made tool calls:
 * `assistantMessages` = 3 (one with a tool call, one after the tool result, ...) and the run's
 * text is the last non-empty text (a real Pi run that errors after a tool call keeps the text
 * written before the tool call, e.g. "Let me look at the build log.").
 */
function workingThreadFactory(world: FakePiWorld, threadText: () => string): PiChildFactory {
	return (options) => {
		const child = world.spawn(options);
		if (options.env?.HELM_ROLE !== "thread") return child;
		const on = child.on.bind(child);
		const wrapped: PiChild = Object.create(child);
		wrapped.on = (listener: PiChildListener) =>
			on((event: PiChildEvent) => {
				if (event.type === "settled" && !event.run.aborted) {
					listener({ ...event, run: { ...event.run, assistantMessages: 3, text: threadText() } });
					return;
				}
				listener(event);
			});
		return wrapped;
	};
}

describe("review: cost and runaway activity", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rc-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function agentWithThreads(world: FakePiWorld, plugin = {}, factory?: PiChildFactory): Promise<Harness> {
		if (factory) {
			// boot() passes world.factory to startDaemon; swap the world's factory for ours.
			// SAFETY: `factory` is a plain own property; readonly only in its type.
			// SAFETY: `factory` is a plain own property; readonly only in its type.
			(world as unknown as { factory: PiChildFactory }).factory = factory;
		}
		h = await boot(home, { world, plugin: { ...FAST, ...plugin } });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		return h;
	}

	// Finding #1 (fixed): DESIGN says "Any message from the user or a schedule ... resets the count", but
	// deliverLocked resets `talkStreak` only on the *recipient's* runner. Users and schedules
	// talk to the agent, whose own streak is unused, so a thread's streak is never reset
	// by them. After the guard has tripped once, the user asks the agent for the thread's status,
	// the agent asks the thread, the thread answers in one message: that answer is held "quiet" and
	// never reaches the agent (nor the user).
	it("a user message to the agent resets its threads' talk-only counts", async () => {
		const world = new FakePiWorld();
		const h = await agentWithThreads(world, { maxTalkOnlyReports: 2 });
		const agent = await h.child("agent", "board-agent");
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread") return "You're welcome!";
			if (text.includes("[helm] Thread report")) {
				await agent.request("thread.send", { threadId: "board-1", text: "Thanks!" });
				return "Thanked the thread.";
			}
			return "ok";
		};
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "say hi" });
		await waitFor(() => h.logs.some((l) => l.includes("report loop guard")), 5000);
		await sleep(150);

		// The user now asks the agent for the thread's status; the agent relays it.
		let threadAnswered = false;
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread") {
				threadAnswered = true;
				return "Status: all tests pass, nothing left to do.";
			}
			if (text.includes("USER-ASKS-STATUS")) {
				await agent.request("thread.send", { threadId: "board-1", text: "What is your status?" });
				return "Asked the thread.";
			}
			return "Noted.";
		};
		const seqBefore = h.events.at(-1)?.seq ?? 0;
		await h.client.request("agent.send", { agentId: "board", text: "USER-ASKS-STATUS" });
		await waitFor(() => threadAnswered, 3000);
		// Correct: the thread's answer wakes the agent (a report containing it is delivered).
		const woken = await waitFor(
			() =>
				h
					.eventsOf("agent.message")
					.find((e) => e.seq > seqBefore && e.source === "report" && e.text.includes("all tests pass")),
			2000,
		).catch(() => undefined);
		assert.ok(
			woken,
			`the thread's answer to the user's question was held quiet: ${JSON.stringify(h.supervisor.pendingFor("board-agent").reports.map((r) => ({ quiet: r.quiet, text: r.text })))}`,
		);
	});

	// Finding #2 (fixed): DESIGN counts "a failure (error, crash, start failure)" toward the loop guard. In
	// reportThreadRun a run that settled with an error counts only if it had <= 1 assistant message
	// or repeated its last report text. A thread run that makes a tool call and then fails (provider
	// overloaded after Pi's retries, context too long after reading a big file, ...) resets the
	// streak instead, so "agent: retry" / "thread: fails after one tool call" loops until the
	// hourly wake cap (60 agent runs + 60 thread runs an hour, every hour), each re-sending the
	// full (possibly near-limit) context.
	it("thread runs that fail after a tool call still count toward the loop guard", async () => {
		const world = new FakePiWorld();
		let n = 0;
		const factory = workingThreadFactory(world, () => `Let me look at the build log (attempt ${++n}).`);
		const h = await agentWithThreads(world, { maxTalkOnlyReports: 2, maxReportWakesPerHour: 1000 }, factory);
		const agent = await h.child("agent", "board-agent");
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread") return { text: "", error: "overloaded_error: Overloaded" };
			if (text.includes("[helm] Thread report")) {
				await agent.request("thread.send", { threadId: "board-1", text: "Please retry." });
				return "Asked it to retry.";
			}
			return "ok";
		};
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "fix the build" });
		const threadRuns = () => h.eventsOf("thread.reply").filter((e) => e.threadId === "board-1").length;
		await waitFor(() => h.logs.some((l) => l.includes("report loop guard")) || threadRuns() >= 15, 5000);
		await sleep(100);
		assert.ok(threadRuns() <= 5, `thread failed and was retried ${threadRuns()} times without the guard stepping in`);
	});

	// SOUND: the hourly cap on report wake-ups holds when the thread does real work every time.
	it("SOUND: report wake-ups of an agent are capped per hour even when the thread does work", async () => {
		const world = new FakePiWorld();
		let n = 0;
		const factory = workingThreadFactory(world, () => `Did step ${++n}.`);
		const h = await agentWithThreads(world, { maxReportWakesPerHour: 4 }, factory);
		const agent = await h.child("agent", "board-agent");
		world.respond = async ({ text, child }) => {
			if (roleOf(child) === "thread") return "did a step";
			if (text.includes("[helm] Thread report")) {
				await agent.request("thread.send", { threadId: "board-1", text: "Continue." });
				return "Told it to continue.";
			}
			return "ok";
		};
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "work" });
		await waitFor(() => h.logs.some((l) => l.includes("report wake-ups in the last hour")), 5000);
		await sleep(200);
		const reportRuns = h.eventsOf("agent.message").filter((e) => e.source === "report").length;
		assert.ok(reportRuns <= 4, `agent woken by reports ${reportRuns} times`);
	});

	// Finding #3 (fixed): after a start that failed because Pi did not accept the prompt in time,
	// the child stays alive and no idle timer is armed (startRunLocked cleared it, failStart does
	// not re-arm it), so the process lives until the next message, however long that is.
	it("a child whose prompt timed out is stopped after idleStopSeconds", async () => {
		const world = new FakePiWorld();
		const factory: PiChildFactory = (options) => {
			const child = world.spawn(options);
			if (options.env?.HELM_ROLE === "thread") child.prompt = () => new Promise(() => {}); // wedged
			return child;
		};
		// SAFETY: `factory` is a plain own property; readonly only in its type.
		(world as unknown as { factory: PiChildFactory }).factory = factory;
		h = await boot(home, { world, plugin: FAST, config: { limits: { idleStopSeconds: 0.3 } } });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		await h.client.request("thread.start", { agentId: "board", name: "A", task: "t" }).catch(() => undefined);
		await waitFor(() => h?.supervisor.thread("board-1").state === "error", 3000);
		const hh = h;
		const stopped = await waitFor(() => !hh.supervisor.hasProcess("board-1"), 2000).catch(() => false);
		assert.ok(stopped, "the thread's Pi process is still alive long after idleStopSeconds");
	});

	// Finding #4 (fixed): every helmd restart woke an interrupted agent again, without limit, so
	// a helmd that keeps dying during the restart-note run cost an agent run per restart.
	it("an interrupted agent is woken by at most two restarts in a row; then it waits, in error", async () => {
		const world = new FakePiWorld({
			respond: ({ text }) => (text.includes("USER-GO") ? "done" : { text: "working", delayMs: 60_000 }),
		});
		const prompts = () =>
			world.children.flatMap((c) => c.received.filter((r) => r.via === "prompt" && r.text.includes("helmd restarted")))
				.length;
		h = await boot(home, { world, plugin: FAST });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "running");
		for (let i = 1; i <= 2; i++) {
			await h.close();
			h = await boot(home, { world, plugin: FAST });
			await waitFor(() => h?.supervisor.thread("board-agent").state === "running", 3000);
			assert.equal(prompts(), i);
		}
		// The third restart in a row without a settled run: not woken, and the user can see why.
		for (let i = 0; i < 2; i++) {
			await h.close();
			h = await boot(home, { world, plugin: FAST });
			const hh = h;
			await waitFor(() => hh.supervisor.thread("board-agent").state === "error", 3000);
			await sleep(100);
			assert.equal(prompts(), 2);
			assert.equal(h.supervisor.hasProcess("board-agent"), false);
			assert.match(h.supervisor.thread("board-agent").error ?? "", /did not wake it again/);
		}
		// A message from the user still runs it; a settled run clears the limit.
		await h.client.request("agent.send", { agentId: "board", text: "USER-GO" });
		const hh = h;
		await waitFor(() => hh.supervisor.thread("board-agent").state === "idle", 3000);
		assert.equal(h.supervisor.pendingFor("board-agent").restartWakes, undefined);
	});

	// Finding #5 (fixed): an agent could schedule itself every minute, any number of times.
	it("schedules: everyMinutes of at least 10 and at most 20 enabled schedules per agent", async () => {
		const world = new FakePiWorld({ respond: () => "ok" });
		h = await boot(home, { world, plugin: FAST });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		const agent = await h.child("agent", "board-agent");
		await assert.rejects(
			agent.request("schedule.set", { task: "poll", spec: { kind: "interval", everyMinutes: 1 } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams && /at least 10/.test(e.message),
		);
		for (let i = 0; i < 20; i++)
			await agent.request("schedule.set", { task: `poll ${i}`, spec: { kind: "interval", everyMinutes: 10 } });
		await assert.rejects(
			agent.request("schedule.set", { task: "one more", spec: { kind: "interval", everyMinutes: 60 } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams && /at most 20 enabled/.test(e.message),
		);
		// A disabled one is fine, and editing an existing one is not counted twice.
		await agent.request("schedule.set", {
			task: "off",
			spec: { kind: "interval", everyMinutes: 60 },
			enabled: false,
		});
		const first = h.scheduler.list("board")[0];
		await agent.request("schedule.set", {
			scheduleId: first?.id,
			task: "poll 0, edited",
			spec: { kind: "interval", everyMinutes: 15 },
		});
	});

	// Finding #5b (fixed): a schedule fired again while its previous message still waited, piling up.
	it("a schedule does not fire again while its previous message still waits", async () => {
		let clock = Date.parse("2030-01-01T10:00:00Z");
		const world = new FakePiWorld({
			respond: ({ text }) => (text.includes("Scheduled task") ? { text: "busy", delayMs: 60_000 } : "ok"),
		});
		h = await boot(home, { world, plugin: { ...FAST, now: () => new Date(clock), schedulerTickMs: 3_600_000 } });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		await h.client.request("schedule.set", {
			agentId: "board",
			task: "check the deploy",
			spec: { kind: "interval", everyMinutes: 10 },
		});
		for (let i = 0; i < 4; i++) {
			clock += 10 * 60_000;
			await h.scheduler.tick();
		}
		// 1st fire starts a run, 2nd queues into it, 3rd and 4th are skipped while the 2nd waits.
		const hh = h;
		await waitFor(() => hh.eventsOf("schedule.fired").length >= 2);
		await sleep(100);
		assert.equal(h.eventsOf("schedule.fired").length, 2);
		const queued = h.supervisor.pendingFor("board-agent").inflight.filter((d) => d.source === "schedule");
		assert.equal(queued.length, 1);
	});
});
