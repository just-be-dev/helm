/**
 * Recent work: the work log (extraction from events, bounds, torn lines), the summary reply
 * (sources derived by helmd, caps, order), the trigger (after an agent's turn, at most once per
 * interval, on demand), `work.recent` / `work.summarize` roles and ownership, RECENT.md, and the
 * backfill from events.jsonl.
 */

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { type RecentWork, workPlugin } from "../../src/daemon/work/index.ts";
import { commitsIn, excerpt, machineTag, WorkLog, WorkLogExtractor } from "../../src/daemon/work/log.ts";
import { checkStatus } from "../../src/daemon/work/status.ts";
import {
	applyReply,
	batches,
	buildPrompt,
	entryCommits,
	type ModelCall,
	type ModelRunner,
	piModelRunner,
	SUMMARY_SYSTEM_PROMPT,
	withModelHint,
} from "../../src/daemon/work/summarize.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	ErrorCode,
	formatWorkSummary,
	type HelmError,
	type HelmEvent,
	METHOD_ROLES,
	resolveConfig,
	type Thread,
	type ThreadState,
	WORK_LOG_MAX_DAYS,
	type WorkEntry,
	type WorkLogEntry,
	type WorkSummary,
} from "../../src/protocol/index.ts";
import { agentPaths, helmPaths } from "../../src/store/paths.ts";
import { emptyUsage } from "../../src/store/store.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const isCode = (code: number) => (e: HelmError) => e.code === code;
const T = "2026-11-25T10:00:00.000Z";

function workThread(id: string, task: string): Thread {
	return {
		id,
		agentId: "board",
		role: "thread",
		name: `Thread ${id}`,
		task,
		cwd: "/tmp",
		model: { provider: "anthropic", id: "claude-sonnet-5-5" },
		state: "running",
		usage: emptyUsage(),
		createdAt: T,
		updatedAt: T,
	} as Thread;
}

function ev(seq: number, event: Record<string, unknown>): HelmEvent {
	// SAFETY: test events carry the fields the extractor reads for their type.
	return { seq, time: T, ...event } as unknown as HelmEvent;
}

function entry(seq: number, kind: WorkLogEntry["kind"], text: string, extra: Partial<WorkLogEntry> = {}): WorkLogEntry {
	return { id: `e${seq}`, seq, time: new Date(Date.parse(T) + seq * 60_000).toISOString(), kind, text, ...extra };
}

describe("work log: extraction", () => {
	it("cuts text at a word with an ellipsis and finds commit hashes, not needs-you ids", () => {
		assert.equal(excerpt("one two three", 100), "one two three");
		assert.ok(excerpt("word ".repeat(100), 30).endsWith("…"));
		assert.ok(excerpt("word ".repeat(100), 30).length <= 30);
		assert.deepEqual(commitsIn("merged 9a134ec and 5f6d7a4; item ⚑ 4288179b; not deadbeef or 1234567"), [
			"9a134ec",
			"5f6d7a4",
		]);
	});

	it("turns user messages, replies, thread starts, reports, errors and digest changes into entries", () => {
		const threads = new Map([["board-3", workThread("board-3", "Goal: fix the flaky checkout test.")]]);
		const x = new WorkLogExtractor((id) => threads.get(id));
		const all: WorkLogEntry[] = [];
		const feed = (seq: number, event: Record<string, unknown>) => {
			const got = x.extract(ev(seq, event));
			if (got) {
				assert.equal(got.agentId, "board");
				all.push(...got.entries);
			}
		};
		feed(1, {
			type: "agent.message",
			agentId: "board",
			messageId: "m1",
			source: "user",
			text: "the e2e test fails",
		});
		feed(2, { type: "thread.created", agentId: "board", threadId: "board-3", thread: threads.get("board-3") });
		feed(3, {
			type: "thread.reply",
			agentId: "board",
			threadId: "board-3",
			role: "thread",
			text: "Fixed, committed 5be21f0.",
			aborted: false,
			usage: { ...emptyUsage(), costUsd: 0.9 },
		});
		feed(4, {
			type: "thread.reply",
			agentId: "board",
			threadId: "board-agent",
			role: "agent",
			text: "not logged: the agent's reply comes as agent.reply",
			aborted: false,
			usage: emptyUsage(),
		});
		feed(5, {
			type: "digest.changed",
			agentId: "board",
			digest: {
				headline: "h",
				needsYou: [{ id: "n1", text: "Merge 5be21f0?", threadId: "board-3" }],
				inProgress: [],
				done: [{ id: "d1", text: "Fixed flaky test (5be21f0)" }],
				updatedAt: T,
			},
		});
		feed(6, {
			type: "agent.message",
			agentId: "board",
			messageId: "a-1",
			source: "user",
			text: 'Answer to ⚑ n1 "Merge 5be21f0?": yes',
		});
		feed(7, {
			type: "digest.changed",
			agentId: "board",
			digest: {
				headline: "h",
				needsYou: [],
				inProgress: [],
				done: [{ id: "d1", text: "Fixed flaky test (5be21f0)" }],
				updatedAt: T,
			},
			resolved: [{ itemId: "n1", text: "Merge 5be21f0?", outcome: "resolved", answer: { text: "yes" } }],
		});
		feed(8, {
			type: "agent.reply",
			agentId: "board",
			threadId: "board-agent",
			text: "Merged as 77aa001.",
			inReplyTo: "a-1",
		});
		feed(9, { type: "thread.state", agentId: "board", threadId: "board-3", state: "error", prev: "running" });
		feed(10, { type: "thread.archived", agentId: "board", threadId: "board-3", thread: threads.get("board-3") });
		feed(11, { type: "dev.reload", phase: "done" });

		assert.deepEqual(
			all.map((e) => `${e.id} ${e.kind}`),
			[
				"e1 ask",
				"e2 thread_start",
				"e3 thread_report",
				"e5 needs_you",
				"e5.1 done",
				"e6 answer",
				"e7 resolved",
				"e8 reply",
				"e9 thread_end",
				"e10 thread_end",
			],
		);
		const byId = new Map(all.map((e) => [e.id, e]));
		assert.equal(byId.get("e2")?.text, "Goal: fix the flaky checkout test.");
		assert.equal(byId.get("e2")?.threadName, "Thread board-3");
		assert.equal(byId.get("e3")?.costUsd, 0.9);
		assert.deepEqual(byId.get("e3")?.commits, ["5be21f0"]);
		assert.equal(byId.get("e5")?.itemId, "n1");
		assert.equal(byId.get("e7")?.answer, "yes");
		assert.equal(byId.get("e7")?.outcome, "resolved");
		assert.equal(byId.get("e8")?.messageId, "a-1");
		assert.equal(byId.get("e9")?.outcome, "error");
		assert.equal(byId.get("e10")?.outcome, "archived");
	});

	it("does not log an unchanged digest again, also when the agent rewrote it without ids", () => {
		const x = new WorkLogExtractor(() => undefined);
		const digest = (ids: string) => ({
			headline: "h",
			needsYou: [{ id: `n${ids}`, text: "Merge it?" }],
			inProgress: [],
			done: [{ id: `d${ids}`, text: "Did it" }],
			updatedAt: T,
		});
		x.seedDigest("board", digest("1"));
		assert.equal(x.extract(ev(1, { type: "digest.changed", agentId: "board", digest: digest("2") })), undefined);
	});

	it("logs a done task's outcome once, as a done entry; not seeded ones or unfinished tasks", () => {
		const x = new WorkLogExtractor(() => undefined);
		const task = (id: string, status: string, outcome?: string) => ({
			id,
			agentId: "board",
			title: `Task ${id}`,
			brief: "b",
			status,
			blockedBy: [],
			createdBy: "agent",
			createdAt: T,
			updatedAt: T,
			startedAt: T,
			...(outcome ? { outcome } : {}),
		});
		// SAFETY: the extractor reads id, status, title, outcome and startedAt.
		x.seedTasks([task("board-1", "done", "Old outcome")] as never);
		const changed = (seq: number, tasks: unknown[]) => ev(seq, { type: "task.changed", agentId: "board", tasks });
		assert.equal(x.extract(changed(1, [task("board-1", "done", "Old outcome")])), undefined, "seeded");
		assert.equal(x.extract(changed(2, [task("board-2", "active")])), undefined, "not done");
		assert.equal(x.extract(changed(3, [task("board-2", "done")])), undefined, "no outcome yet");
		const got = x.extract(changed(4, [task("board-2", "done", "Flake fixed (merged a1b2c3d)")]));
		assert.equal(got?.entries.length, 1);
		assert.equal(got?.entries[0]?.kind, "done");
		assert.equal(got?.entries[0]?.text, "Task board-2: Flake fixed (merged a1b2c3d)");
		assert.equal(got?.entries[0]?.threadId, "board-2");
		assert.deepEqual(got?.entries[0]?.commits, ["a1b2c3d"]);
		assert.equal(x.extract(changed(5, [task("board-2", "done", "Flake fixed (merged a1b2c3d)")])), undefined, "once");
	});
});

describe("work log: storage and bounds", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-work-"));
	});
	afterEach(() => cleanup());

	it("appends, ignores entries it already has, skips a torn line, keeps the newest max and the last 30 days", () => {
		const paths = helmPaths(home);
		const log = new WorkLog(paths, "board", { max: 5 });
		assert.equal(log.exists(), false);
		const now = Date.now();
		const fresh = (seq: number) => ({
			...entry(seq, "ask", `m${seq}`),
			time: new Date(now - (20 - seq) * 1000).toISOString(),
		});
		log.append([fresh(1), fresh(2)]);
		log.append([fresh(2)]);
		assert.deepEqual(
			log.all().map((e) => e.seq),
			[1, 2],
		);
		appendFileSync(agentPaths(paths, "board").workLog, '{"id":"e3","seq":3,"ti');
		const reread = new WorkLog(paths, "board", { max: 5 });
		assert.deepEqual(
			reread.all().map((e) => e.seq),
			[1, 2],
		);
		reread.replace([
			{ ...entry(1, "ask", "old"), time: new Date(now - (WORK_LOG_MAX_DAYS + 1) * 86_400_000).toISOString() },
			...[2, 3, 4, 5, 6, 7, 8].map(fresh),
		]);
		assert.deepEqual(
			new WorkLog(paths, "board", { max: 5 }).all().map((e) => e.seq),
			[4, 5, 6, 7, 8],
		);
		assert.deepEqual(
			reread.since(6).map((e) => e.seq),
			[7, 8],
		);
	});

	it("tags ids with the machine and keeps seqs increasing after the agent moved machines", () => {
		const paths = helmPaths(home);
		const alpha = new WorkLog(paths, "board", { machineId: "alpha" });
		alpha.append([entry(600, "ask", "on alpha"), { ...entry(600, "done", "same event"), id: "e600.1" }]);
		const a = machineTag("alpha");
		assert.match(a, /^-[0-9a-z]{4}$/);
		assert.notEqual(a, machineTag("beta"));
		assert.deepEqual(
			alpha.all().map((e) => e.id),
			[`e600${a}`, `e600.1${a}`],
		);
		// The log came to beta, whose event seqs are lower: logged after alpha's, with beta's tag.
		const beta = new WorkLog(paths, "board", { machineId: "beta" });
		beta.append([entry(12, "ask", "on beta"), entry(13, "reply", "answered")]);
		beta.append([entry(13, "reply", "answered")]);
		const b = machineTag("beta");
		assert.deepEqual(
			beta.all().map((e) => [e.id, e.seq, e.text]),
			[
				[`e600${a}`, 600, "on alpha"],
				[`e600.1${a}`, 600, "same event"],
				[`e601${b}`, 601, "on beta"],
				[`e602${b}`, 602, "answered"],
			],
		);
		assert.deepEqual(
			beta.since(600).map((e) => e.text),
			["on beta", "answered"],
		);
	});

	it("reads the kinds from before the agents rename (crew_*) as thread_*", () => {
		const paths = helmPaths(home);
		const time = new Date().toISOString();
		const lines = ["crew_start", "crew_report", "crew_end", "ask"].map((kind, i) =>
			JSON.stringify({ id: `e${i + 1}`, seq: i + 1, time, kind, text: kind }),
		);
		mkdirSync(dirname(agentPaths(paths, "board").workLog), { recursive: true });
		writeFileSync(agentPaths(paths, "board").workLog, `${lines.join("\n")}\n`);
		assert.deepEqual(
			new WorkLog(paths, "board").all().map((e) => e.kind),
			["thread_start", "thread_report", "thread_end", "ask"],
		);
	});
});

describe("work summary: commits and statuses from facts", () => {
	const log = new Map(
		[
			entry(1, "ask", "wrap long lines", { messageId: "m1" }),
			entry(2, "thread_start", "Goal: wrap", { threadId: "helm-23" }),
			entry(3, "thread_report", "Done on top of main 7771685; commits 69c97f9 and fc24a7d.", {
				threadId: "helm-23",
				commits: ["7771685", "69c97f9", "fc24a7d"],
			}),
			entry(4, "reply", "Merged helm-23 as 9a134ec, and helm-26 as 7771685. Profiles went in as 08862f8.", {
				commits: ["9a134ec", "7771685", "08862f8"],
			}),
			entry(5, "reply", "Merged it: 1a2b3c4d.", { threadId: "helm-23", commits: ["1a2b3c4d"] }),
			entry(7, "thread_report", "Rebased onto main (9b9b9b9), committed in 2 commits, not merged.", {
				threadId: "helm-23",
				commits: ["9b9b9b9"],
			}),
			entry(6, "needs_you", "Merge helm-23?", { itemId: "n1", threadId: "helm-23" }),
		].map((e) => [e.id, e]),
	);
	const sources = {
		logIds: ["e1", "e2", "e3", "e4", "e5", "e6", "e7"],
		messageIds: ["m1"],
		threadIds: ["helm-23"],
		needsYouIds: ["n1"],
		commits: [],
	};

	it("keeps only merges tied to the entry's threads and commits the model names that the cited log has", () => {
		// Not 7771685 (main, and helm-26's merge), not 08862f8 (other work), not the base of a rebase
		// (9b9b9b9), not the branch commits unasked.
		assert.deepEqual(entryCommits(sources, [], log), ["9a134ec", "1a2b3c4d"]);
		// The model may add the branch commits; hashes the log does not have are dropped; a prefix matches.
		assert.deepEqual(entryCommits(sources, ["69c97f9", "fc24a7d0", "abcdef12"], log), [
			"69c97f9",
			"fc24a7d",
			"9a134ec",
			"1a2b3c4d",
		]);
		// Not even when the model names them: a base, or a merge the log gives to another thread.
		assert.deepEqual(entryCommits(sources, ["9b9b9b9", "7771685", "08862f8"], log), ["9a134ec", "08862f8", "1a2b3c4d"]);
		// A merge in a log entry of another thread does not count for this one.
		assert.deepEqual(entryCommits({ ...sources, threadIds: ["helm-99"] }, [], log), []);
	});

	const workEntry = (status: WorkEntry["status"], extra: Partial<WorkEntry["sources"]> = {}): WorkEntry => ({
		id: "w-1",
		title: "Wrapping",
		summary: "s",
		status,
		outcome: "thread running",
		updatedAt: "2026-11-26T00:00:00.000Z",
		sources: { ...sources, commits: ["9a134ec"], ...extra },
	});
	const facts = (state: ThreadState | undefined, open: Array<{ id: string; text: string }> = [], queued = false) => ({
		thread: (id: string) => (id === "helm-23" && state ? { state, queued } : undefined),
		openNeedsYou: open,
	});

	it("derives the status from threads and needs-you items, not the model's words", () => {
		const check = (e: WorkEntry, f: ReturnType<typeof facts>) => {
			const got = checkStatus(e, log, f);
			return [got.status, got.outcome];
		};
		assert.deepEqual(check(workEntry("in_progress"), facts("archived")), ["done", "merged 9a134ec"]);
		assert.deepEqual(check(workEntry("in_progress", { commits: [] }), facts(undefined)), ["done", "threads closed"]);
		assert.deepEqual(check(workEntry("abandoned"), facts("archived")), ["abandoned", "thread running"]);
		assert.deepEqual(check(workEntry("done"), facts("running")), ["in_progress", "thread running"]);
		assert.deepEqual(check(workEntry("done"), facts("idle", [], true)), ["in_progress", "thread running"]);
		// An open needs-you item wins, matched by id or (ids change on a digest rewrite) by text.
		assert.deepEqual(check(workEntry("in_progress"), facts("running", [{ id: "n1", text: "x" }])), [
			"waiting",
			"needs your answer",
		]);
		assert.deepEqual(check(workEntry("done"), facts("archived", [{ id: "zz", text: "Merge helm-23?" }])), [
			"waiting",
			"needs your answer",
		]);
		assert.deepEqual(check(workEntry("in_progress"), facts("idle")), ["waiting", "thread idle"]);
		assert.deepEqual(check(workEntry("in_progress"), facts("error")), ["waiting", "thread stopped with an error"]);
		// Only needs-you items, all answered: decided.
		assert.deepEqual(check(workEntry("waiting", { threadIds: [] }), facts(undefined)), ["done", "decided"]);
		// No facts: the model's word stands.
		assert.deepEqual(check(workEntry("in_progress", { threadIds: [], needsYouIds: [] }), facts(undefined)), [
			"in_progress",
			"thread running",
		]);
	});
});

describe("work summary: the model's reply", () => {
	const log = new Map(
		[
			entry(1, "ask", "the e2e test fails", { messageId: "m1" }),
			entry(2, "thread_start", "Goal: fix it", { threadId: "board-3" }),
			entry(3, "thread_report", "Fixed in 5be21f0", { threadId: "board-3", commits: ["5be21f0"] }),
			entry(4, "needs_you", "Merge?", { itemId: "n1", threadId: "board-3" }),
			entry(5, "ask", "how does rounding work?", { messageId: "m2" }),
		].map((e) => [e.id, e]),
	);
	const options = { agentId: "board", maxEntries: 12, log, throughSeq: 5, now: "2026-11-26T00:00:00.000Z" };

	it("derives every source from the cited log ids, ignores unknown ids, caps text and orders newest first", () => {
		const reply = JSON.stringify({
			entries: [
				{
					id: "new",
					title: "Flaky checkout test",
					summary: "Fixed.",
					status: "waiting",
					outcome: "waiting for merge",
					logIds: ["e1", "e2", "e3", "e4", "e999"],
					commits: ["5be21f0abc", "deadbee1"],
				},
				{ id: "new", title: "Rounding question", summary: "x".repeat(2000), status: "bogus", logIds: ["e5"] },
			],
			earlier: "Before that, nothing.",
		});
		const s = applyReply(undefined, `Here you go:\n\`\`\`json\n${reply}\n\`\`\``, options);
		assert.deepEqual(
			s.entries.map((e) => [e.id, e.title, e.status]),
			[
				["w-2", "Rounding question", "done"],
				["w-1", "Flaky checkout test", "waiting"],
			],
		);
		const flaky = s.entries[1]!;
		assert.deepEqual(flaky.sources, {
			logIds: ["e1", "e2", "e3", "e4"],
			messageIds: ["m1"],
			threadIds: ["board-3"],
			needsYouIds: ["n1"],
			commits: ["5be21f0"],
		});
		assert.equal(flaky.startedAt, log.get("e1")?.time);
		assert.equal(flaky.updatedAt, log.get("e4")?.time);
		assert.ok(s.entries[0]!.summary.length <= 700);
		assert.equal(s.earlier, "Before that, nothing.");
		assert.equal(s.recap, undefined, "no recap in the reply, none before: none");
		assert.equal(s.throughSeq, 5);
		assert.equal(s.nextId, 3);
	});

	it("keeps entries the model names by id, merges new sources, never reuses an id, and bounds the list", () => {
		const first = applyReply(
			undefined,
			JSON.stringify({ entries: [{ id: "new", title: "A", summary: "a", status: "in_progress", logIds: ["e1"] }] }),
			options,
		);
		const second = applyReply(
			first,
			JSON.stringify({
				entries: [
					{ id: "w-1", title: "A", summary: "a, then b", status: "done", logIds: ["e2"] },
					{ id: "new", title: "B", summary: "b", status: "done", logIds: ["e5"] },
					{ id: "new", title: "C", summary: "c", status: "done", logIds: ["e3"] },
				],
			}),
			{ ...options, maxEntries: 2 },
		);
		assert.deepEqual(
			second.entries.map((e) => e.id),
			["w-2", "w-3"],
		);
		const kept = applyReply(
			first,
			JSON.stringify({ entries: [{ id: "w-1" }, { id: "w-1", title: "dup", summary: "dup" }] }),
			options,
		);
		assert.deepEqual(kept.entries, first.entries);
		const merged = applyReply(
			first,
			JSON.stringify({ entries: [{ id: "w-1", title: "A", summary: "a+", status: "done", logIds: ["e2"] }] }),
			options,
		);
		assert.deepEqual(merged.entries[0]?.sources.logIds, ["e1", "e2"]);
	});

	it("keeps the model's recap as one cut paragraph, and the previous one when the reply has none", () => {
		const reply = (recap?: unknown) =>
			JSON.stringify({
				...(recap === undefined ? {} : { recap }),
				entries: [{ id: "new", title: "A", summary: "a", status: "done", logIds: ["e1"] }],
			});
		const first = applyReply(undefined, reply("Fixed the flaky\n\ncheckout test."), options);
		assert.equal(first.recap, "Fixed the flaky checkout test.");
		assert.equal(applyReply(first, reply(), options).recap, first.recap);
		assert.equal(applyReply(first, reply(""), options).recap, first.recap);
		assert.ok((applyReply(first, reply("w ".repeat(1000)), options).recap?.length ?? 0) <= 600);
		const prompt = buildPrompt(first, [], 12);
		assert.match(prompt, /"recap": "Fixed the flaky checkout test\."/, "the model sees the current recap");
		assert.match(prompt, /\(none: keep the entries and write the recap\)/);
		assert.match(SUMMARY_SYSTEM_PROMPT, /under 80 words/);
	});

	it("refuses replies without JSON or without entries", () => {
		assert.throws(() => applyReply(undefined, "sorry", options), /no JSON/);
		assert.throws(() => applyReply(undefined, '{"earlier":"x"}', options), /no entries/);
	});

	it("puts the current summary and the new entries in the prompt, and splits a long backlog", () => {
		const prompt = buildPrompt(undefined, [...log.values()], 12);
		assert.match(prompt, /\[e1\] 2026-11-25 \d{1,2}:01 [AP]M ask: the e2e test fails/);
		assert.match(prompt, /\[e4\] .* needs_you \(board-3, item n1\): Merge\?/);
		const many = Array.from({ length: 100 }, (_, i) => entry(i + 1, "ask", "y".repeat(900)));
		const parts = batches(many, 10_000, 3);
		assert.equal(parts.length, 3);
		assert.equal(parts[2]?.at(-1)?.seq, 100, "the newest entries are kept when the backlog is cut");
	});

	it("formats a summary: the recap first, then the request and brief behind each entry", () => {
		const s = applyReply(
			undefined,
			JSON.stringify({
				recap: "The flaky test is fixed.",
				entries: [{ id: "new", title: "Flaky test", summary: "Fixed.", status: "done", logIds: ["e1", "e2"] }],
			}),
			options,
		);
		const entry0 = s.entries[0]!;
		entry0.context = { asks: [log.get("e1")!], briefs: [log.get("e2")!], decisions: [] };
		const text = formatWorkSummary(
			{ summary: s, pending: 0, running: false },
			{ title: "Recent work: Board", context: true },
		);
		assert.match(
			text,
			/^# Recent work: Board\n\nThe flaky test is fixed\.\n\n## Details\n\n### Flaky test \(done, 2026-11-25\)/,
		);
		assert.match(text, /> Asked \(2026-11-25\): the e2e test fails/);
		assert.match(text, /> Brief to board-3: Goal: fix it/);
		assert.match(formatWorkSummary({ pending: 3, running: false }), /No summary yet \(3 log entries waiting\)/);
	});

	it("config: recentWork defaults and maxEntries capped at 50", () => {
		const { config } = resolveConfig({ recentWork: { maxEntries: 400, minIntervalMinutes: 5 } });
		assert.equal(config.recentWork.maxEntries, 50);
		assert.equal(config.recentWork.minIntervalMinutes, 5);
		assert.equal(config.recentWork.enabled, true);
		assert.equal(config.recentWork.model, "");
	});
});

describe("work.recent / work.summarize in helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let calls: ModelCall[];
	let work: RecentWork | undefined;
	let clock: number;

	/** A fake summary model: one entry per call, citing every log id it was shown. */
	const fakeRunner: ModelRunner = async (call) => {
		calls.push(call);
		const ids = [...call.prompt.matchAll(/^\[(e[\d.]+)\]/gm)].map((m) => m[1]);
		return {
			text: JSON.stringify({
				recap: `Shipped work ${calls.length}.`,
				entries: [{ id: "new", title: `Work ${calls.length}`, summary: "Did things.", status: "done", logIds: ids }],
				earlier: "",
			}),
			costUsd: 0.004,
		};
	};

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-work-d-"));
		calls = [];
		clock = Date.parse("2026-11-26T12:00:00.000Z");
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		work = undefined;
		cleanup();
	});

	async function bootBoard() {
		h = await boot(home, {
			config: { recentWork: { minIntervalMinutes: 30 }, compaction: { model: "anthropic/claude-haiku-5-5" } },
			plugins: [
				workPlugin({
					runner: fakeRunner,
					now: () => clock,
					onReady: (w) => {
						work = w;
					},
				}),
			],
		});
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "fix the e2e test" });
		await h.event("agent.reply");
		return h;
	}

	it("logs, summarises after the agent's turn, holds further runs for the interval, and forces on demand", async () => {
		const h = await bootBoard();
		await waitFor(() => calls.length === 1);
		await work!.idle("board");
		const changed = await h.event("work.changed");
		assert.equal(changed.agentId, "board");
		assert.equal(calls[0]?.model, "anthropic/claude-haiku-5-5", "recentWork.model defaults to compaction.model");
		assert.match(calls[0]?.prompt ?? "", /ask: fix the e2e test/);
		assert.ok(
			calls[0]?.sessionFile?.startsWith(agentPaths(h.ctx.paths, "board").workSessions),
			"the call's session is kept where the usage ledger reads it",
		);

		const recent = await h.client.request("work.recent", { agentId: "board", context: true });
		assert.equal(recent.pending, 0);
		assert.equal(recent.summary?.entries[0]?.title, "Work 1");
		assert.equal(recent.summary?.lastCostUsd, 0.004);
		assert.equal(recent.summary?.entries[0]?.context?.asks[0]?.text, "fix the e2e test");
		assert.ok(recent.summary?.entries[0]?.sources.messageIds.length);
		const md = readFileSync(agentPaths(h.daemon.paths, "board").recentMd, "utf8");
		assert.match(md, /^# Recent work: Board/);
		assert.match(md, /Shipped work 1\./);
		assert.match(md, /### Work 1/);

		// A second turn inside the interval: logged, not summarised yet.
		await h.client.request("agent.send", { agentId: "board", text: "and the cart test" });
		await waitFor(() => h.eventsOf("agent.reply").length === 2);
		const waiting = await h.client.request("work.recent", { agentId: "board" });
		assert.ok(waiting.pending > 0);
		assert.equal(calls.length, 1);
		await assert.rejects(h.client.request("work.summarize", {}), isCode(ErrorCode.InvalidParams));
		// On demand runs now.
		const forced = await h.client.request("work.summarize", { agentId: "board" });
		assert.equal(forced.started, true);
		await waitFor(() => calls.length === 2);
		await work!.idle("board");
		assert.match(calls[1]?.prompt ?? "", /"title": "Work 1"/, "the model sees the current summary");
		assert.doesNotMatch(calls[1]?.prompt ?? "", /ask: fix the e2e test/, "and only the new log entries");
		const nothing = await h.client.request("work.summarize", { agentId: "board" });
		assert.deepEqual(nothing, { started: false, reason: "nothing new since the last summary" });
		assert.ok(existsSync(agentPaths(h.daemon.paths, "board").workSummary));
	});

	it("offline: a summary that fails on the network leaves no error and runs again when the network is back", async () => {
		let up = false;
		const offlineRunner: ModelRunner = async (call, signal) => {
			if (!up) throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
			return fakeRunner(call, signal);
		};
		h = await boot(home, {
			config: { recentWork: { minIntervalMinutes: 30 }, compaction: { model: "anthropic/claude-haiku-5-5" } },
			plugins: [workPlugin({ runner: offlineRunner, now: () => clock, onReady: (w) => (work = w) })],
			network: {
				probe: async () => {
					if (!up) throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
				},
				backoffMs: [20],
			},
		});
		const board = h;
		await board.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "fix the e2e test" });
		await board.event("network.changed", (e) => e.network.state === "offline");
		await work!.idle("board");
		const failed = await board.client.request("work.recent", { agentId: "board" });
		assert.equal(failed.lastError, undefined, "no error for the app");
		assert.equal(calls.length, 0);
		up = true;
		await waitFor(() => calls.length === 1, 2000);
		await board.event("work.changed");
		const ok = await board.client.request("work.recent", { agentId: "board" });
		assert.equal(ok.summary?.entries[0]?.title, "Work 1");
	});

	it("lets the user's clients and the agent itself read, not other agents or thread", async () => {
		assert.deepEqual([...METHOD_ROLES["work.recent"]].sort(), ["agent", "cli", "dispatch"]);
		assert.deepEqual([...METHOD_ROLES["work.summarize"]].sort(), ["agent", "cli", "dispatch"]);
		const h = await bootBoard();
		await h.client.request("agent.create", { name: "Docs", purpose: "p" });
		const board = await h.child("agent", "board-agent");
		const mine = await board.request("work.recent", {});
		assert.equal(typeof mine.pending, "number");
		await assert.rejects(board.request("work.recent", { agentId: "docs" }), isCode(ErrorCode.Forbidden));
		await assert.rejects(board.request("work.summarize", { agentId: "docs" }), isCode(ErrorCode.Forbidden));
		const { thread } = await h.client.request("thread.start", {
			agentId: "board",
			name: "Dig",
			task: "dig",
			worktree: false,
		});
		const workThread = await h.child("thread", thread.id);
		await assert.rejects(workThread.request("work.recent", { agentId: "board" }), isCode(ErrorCode.Forbidden));
		await assert.rejects(h.client.request("work.recent", { agentId: "nope" }), isCode(ErrorCode.NotFound));
		await assert.rejects(h.client.request("work.recent", {}), isCode(ErrorCode.InvalidParams));
	});

	it("backfills an agent without a log from events.jsonl on start", async () => {
		let first = await bootBoard();
		await first.client.request("thread.start", {
			agentId: "board",
			name: "Dig",
			task: "Goal: dig into it",
			worktree: false,
		});
		await waitFor(() => first.eventsOf("thread.reply").some((e) => e.role === "thread"));
		await first.close();
		h = undefined;
		const paths = agentPaths(helmPaths(home), "board");
		writeFileSync(paths.workLog, "");
		const { rmSync } = await import("node:fs");
		rmSync(paths.workLog);
		rmSync(paths.workSummary, { force: true });

		first = await boot(home, {
			plugins: [workPlugin({ runner: fakeRunner, now: () => clock, onReady: (w) => (work = w) })],
		});
		h = first;
		const log = new WorkLog(helmPaths(home), "board").all();
		assert.deepEqual(
			[...new Set(log.map((e) => e.kind))].sort(),
			["ask", "thread_report", "thread_start", "reply"].sort(),
		);
		assert.equal(log.find((e) => e.kind === "thread_start")?.text, "Goal: dig into it");
		// Reading a backlog that was never summarised starts the first summary (unless a turn of the
		// restarted agent already did).
		const before = calls.length;
		const recent = await first.client.request("work.recent", { agentId: "board" });
		assert.ok(recent.running || recent.summary || recent.pending > 0, JSON.stringify(recent));
		await waitFor(() => calls.length > before || recent.summary);
		await work!.idle("board");
		const after = await first.client.request("work.recent", { agentId: "board" });
		assert.ok(after.summary);
		assert.match(calls.at(-1)?.prompt ?? "", /thread_start \(board-\d+ "Dig"\): Goal: dig into it/);
	});

	it("writes the recap of a summary from before recaps, with nothing new in the log", async () => {
		const first = await bootBoard();
		await waitFor(() => calls.length === 1);
		await work!.idle("board");
		await first.close();
		h = undefined;
		const paths = agentPaths(helmPaths(home), "board");
		const old = JSON.parse(readFileSync(paths.workSummary, "utf8")) as WorkSummary;
		delete old.recap;
		writeFileSync(paths.workSummary, JSON.stringify(old));

		clock += 60 * 60_000;
		h = await boot(home, {
			plugins: [workPlugin({ runner: fakeRunner, now: () => clock, onReady: (w) => (work = w) })],
		});
		// Reading it starts the run (outside the interval), with no new log entries.
		const read = await h.client.request("work.recent", { agentId: "board" });
		assert.equal(read.pending, 0);
		await waitFor(() => calls.length === 2);
		await work!.idle("board");
		assert.match(calls[1]?.prompt ?? "", /\(none: keep the entries and write the recap\)/);
		const after = await h.client.request("work.recent", { agentId: "board" });
		assert.equal(after.summary?.recap, "Shipped work 2.");
		assert.equal(after.summary?.throughSeq, old.throughSeq);
		const again = await h.client.request("work.summarize", { agentId: "board" });
		assert.deepEqual(again, { started: false, reason: "nothing new since the last summary" });
	});

	it("helm agent recent prints the summary with its context, and --update starts one", async () => {
		const h = await bootBoard();
		await waitFor(() => calls.length === 1);
		await work!.idle("board");
		const out: string[] = [];
		const io: CliIO = {
			env: testEnv(home),
			stdout: (t) => out.push(t),
			stderr: () => undefined,
			readStdin: async () => "",
		};
		assert.equal(await runCli(["agent", "recent", "board", "--context"], io), 0);
		const text = out.join("");
		assert.match(text, /^# Recent work: Board\n/);
		assert.match(text, /Shipped work 1\./);
		assert.match(text, /### Work 1 \(done, /);
		assert.match(text, /> Asked \([0-9-]+\): fix the e2e test/);
		out.length = 0;
		assert.equal(await runCli(["agent", "recent", "board", "--update", "--json"], io), 0);
		assert.equal(JSON.parse(out.join("")).summary.entries[0].title, "Work 1");
		await assert.rejects(runCli(["agent", "recent"], io), /usage: helm agent recent/);
		void h;
	});

	it("does nothing when recentWork.enabled is false", async () => {
		h = await boot(home, {
			config: { recentWork: { enabled: false } },
			plugins: [workPlugin({ runner: fakeRunner, onReady: (w) => (work = w) })],
		});
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await h.event("agent.reply");
		const r = await h.client.request("work.summarize", { agentId: "board" });
		assert.deepEqual(r, { started: false, reason: "recentWork.enabled is false" });
		assert.equal(calls.length, 0);
		const summary: WorkSummary | undefined = (await h.client.request("work.recent", { agentId: "board" })).summary;
		assert.equal(summary, undefined);
	});
});

describe("work summary: the Pi child", () => {
	it("keeps extensions on, so extension-provided models resolve like in thread children", async () => {
		const world = new FakePiWorld({ respond: () => '{"entries":[]}' });
		const runner = piModelRunner(world.factory, { command: "pi", extraArgs: ["--no-mcp"] });
		const answer = await runner(
			{ system: "s", prompt: "p", model: "pi-sub-anthropic/claude-haiku-4-5" },
			new AbortController().signal,
		);
		assert.equal(answer.text, '{"entries":[]}');
		const options = world.children[0]?.options;
		assert.ok(options);
		assert.deepEqual(options.model, { provider: "pi-sub-anthropic", id: "claude-haiku-4-5" });
		assert.ok(!options.extraArgs?.includes("--no-extensions"), "--no-extensions hides extension providers");
		assert.ok(options.extraArgs?.includes("--no-tools"));
		assert.ok(options.extraArgs?.includes("--no-mcp"), "pi.extraArgs are passed on");
		assert.equal(options.env?.HELM_ROLE, "", "a global Helm install registers nothing");
	});

	it("names the setting when Pi does not know the model", () => {
		const pi = 'Error: Model "x/y" not found. Use --list-models to see available models.';
		const hinted = withModelHint(pi, "x/y", "compaction.model");
		assert.match(hinted, /compaction\.model/);
		assert.ok(hinted.startsWith(pi));
		assert.equal(withModelHint("timeout", "x/y", "compaction.model"), "timeout");
	});
});
