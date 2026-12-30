import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	type Agent,
	ErrorCode,
	type HelmError,
	NEEDS_YOU_HISTORY_MAX,
	type NeedsYouRecord,
	type Task,
	type Thread,
} from "../../src/protocol/index.ts";
import { fnv1a64, MAX_SOCKET_PATH_BYTES, shortSocketDir, socketPath } from "../../src/store/paths.ts";
import {
	agentThreadId,
	EventLog,
	emptyUsage,
	HelmStore,
	helmPaths,
	loadConfig,
	normalizeDigest,
	RoutingLog,
	readJson,
	recentOutcomes,
	renderAgentDigest,
	renderGlobalDigest,
	resolveHelmHome,
	slugify,
	writeJsonAtomic,
} from "../../src/store/index.ts";
import { tempHome, testEnv } from "../helpers.ts";

const now = "2026-01-01T00:00:00.000Z";

function makeAgent(id: string, extra: Partial<Agent> = {}): Agent {
	const m = { provider: "anthropic", id: "claude-haiku-4-5" };
	return {
		id,
		name: id[0]!.toUpperCase() + id.slice(1),
		purpose: `Work on ${id}`,
		model: m,
		threadModels: { coding: m, simple: m, trivial: m },
		threadId: agentThreadId(id),
		state: "active",
		createdAt: now,
		updatedAt: now,
		...extra,
	};
}

function makeThread(store: HelmStore, agentId: string, id: string, extra: Partial<Thread> = {}): Thread {
	return {
		id,
		agentId,
		role: "thread",
		name: id,
		cwd: "/tmp",
		model: { provider: "anthropic", id: "claude-haiku-4-5" },
		thinking: "low",
		sessionFile: store.sessionFileFor(agentId, id),
		state: "idle",
		usage: emptyUsage(),
		createdAt: now,
		updatedAt: now,
		...extra,
	};
}

describe("paths", () => {
	it("honors HELM_HOME and HELM_SOCKET", () => {
		assert.equal(resolveHelmHome({ HELM_HOME: "/x/y" }), "/x/y");
		const paths = helmPaths("/x/y", { HELM_SOCKET: "/tmp/s.sock" });
		assert.equal(paths.socket, "/tmp/s.sock");
		assert.equal(helmPaths("/x/y", {}).socket, "/x/y/run/helm.sock");
		assert.equal(helmPaths("/x/y", {}).events, "/x/y/events.jsonl");
	});

	it("keeps helmd's socket path under the Unix limit for a long HELM_HOME", () => {
		const home = `/Users/someone/.helm/pi-dirs/467deb164048550f/agents/${"a".repeat(60)}/drive`;
		const socket = helmPaths(home, {}).socket;
		assert.ok(Buffer.byteLength(socket) <= MAX_SOCKET_PATH_BYTES, socket);
		assert.equal(dirname(socket), shortSocketDir());
		assert.equal(helmPaths(home, {}).socket, socket, "stable for the same home");
		assert.notEqual(helmPaths(`${home}2`, {}).socket, socket);
		// The app computes the same name (blood/unix_socket_tests.blood).
		assert.equal(fnv1a64("/a/run/helm.sock"), "da67313ed09f2e8e");
		assert.equal(socketPath("/short", "x.sock"), "/short/x.sock");
	});
});

describe("HelmStore", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("reserves ids before anything is saved, across a restart, and never goes back", () => {
		const paths = helmPaths(home, testEnv(home));
		const store = new HelmStore(paths);
		store.createAgent(makeAgent("board"));
		assert.deepEqual(store.allocateIds("board", 2), ["board-1", "board-2"]);
		assert.equal(store.allocateThreadId("board"), "board-3");
		assert.equal(new HelmStore(paths).allocateTaskId("board"), "board-4");
		store.reloadAgent("board");
		assert.equal(store.allocateTaskId("board"), "board-5");
		// A home from before ids.json, or one that lost it: the files count, also one that does not load.
		const cp = store.agentPaths("board");
		mkdirSync(cp.tasksDir, { recursive: true });
		writeFileSync(join(cp.tasksDir, "board-9.json"), "{ torn");
		writeFileSync(cp.idsJson, "{ torn");
		assert.equal(new HelmStore(paths).allocateTaskId("board"), "board-10");
	});

	it("refuses to save over a different record with the same id", () => {
		const paths = helmPaths(home, testEnv(home));
		const store = new HelmStore(paths);
		store.createAgent(makeAgent("board"));
		const taken = (e: HelmError) => e.code === ErrorCode.Conflict;
		const first = store.createThread(makeThread(store, "board", "board-1"));
		const other = { ...first, name: "other", createdAt: "2030-01-01T00:00:00.000Z" };
		assert.throws(() => store.createThread(first), taken);
		assert.throws(() => store.saveThread(other), taken);
		assert.equal(store.updateThread("board-1", { name: "renamed" }).name, "renamed");

		const time = "2026-12-29T21:51:11.891Z";
		const task: Task = {
			id: "board-2",
			agentId: "board",
			title: "First",
			brief: "b",
			status: "pending",
			blockedBy: [],
			createdBy: "agent",
			createdAt: time,
			updatedAt: time,
		};
		store.createTask(task);
		assert.throws(() => store.createTask({ ...task, title: "Second" }), taken);
		assert.throws(() => store.saveTask({ ...task, title: "Second", createdAt: "2026-12-29T21:51:12.006Z" }), taken);
		assert.equal(new HelmStore(paths).getTask("board-2")?.title, "First");
		// A file that does not load is not overwritten either.
		const torn = join(store.agentPaths("board").tasksDir, "board-3.json");
		writeFileSync(torn, "{ torn");
		assert.throws(() => new HelmStore(paths).createTask({ ...task, id: "board-3" }), taken);
		assert.equal(readFileSync(torn, "utf8"), "{ torn");
	});

	it("creates an agent with its Drive and template files, and reloads from disk", () => {
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		assert.equal(statSync(home).mode & 0o777, 0o700);
		const agent = store.createAgent(makeAgent("board", { alias: "b" }));
		const cp = store.agentPaths("board");
		for (const file of [cp.agentsMd, cp.threadsMd, cp.notesMd, cp.digestJson, cp.digestMd, cp.agentJson]) {
			assert.ok(existsSync(file), file);
		}
		for (const dir of [cp.skills, cp.reports, cp.handoffs, cp.threadsDir, cp.sessionsDir])
			assert.ok(existsSync(dir), dir);
		assert.match(readFileSync(cp.agentsMd, "utf8"), /Purpose: Work on board/);
		// Models are settings (agent.json), not a table in AGENTS.md that would go stale.
		assert.doesNotMatch(readFileSync(cp.agentsMd, "utf8"), /anthropic\/claude-haiku-4-5/);

		// Existing Drive files are not overwritten.
		writeFileSync(cp.notesMd, "mine");
		store.createAgent(agent);
		assert.equal(readFileSync(cp.notesMd, "utf8"), "mine");

		store.saveThread(makeThread(store, "board", "board-1"));
		store.saveThread(makeThread(store, "board", "board-2", { state: "running" }));
		const reloaded = new HelmStore(helmPaths(home, testEnv(home)));
		assert.equal(reloaded.getAgent("board")?.alias, "b");
		assert.equal(reloaded.findAgent("B")?.id, "board");
		assert.equal(reloaded.listThreads({ agentId: "board" }).length, 2);
		assert.equal(reloaded.allocateThreadId("board"), "board-3");
		assert.equal(reloaded.allocateAgentId("Board"), "board-2");
		assert.equal(reloaded.getThread("board-1")?.sessionFile, join(cp.sessionsDir, "board-1.jsonl"));
	});

	it("drops resolved needs-you items from an older digest.json's done list on load", () => {
		const paths = helmPaths(home, testEnv(home));
		const store = new HelmStore(paths);
		store.createAgent(makeAgent("board"));
		const digest = {
			headline: "h",
			needsYou: [],
			inProgress: [],
			done: [
				{ id: "q", text: "Merge it?", answer: { text: "yes", answeredAt: "t", messageId: "a-1" } },
				{ id: "o", text: "Deployed docs" },
			],
			updatedAt: "t",
		};
		writeJsonAtomic(store.agentPaths("board").digestJson, digest);
		const again = new HelmStore(paths);
		assert.deepEqual(
			again.getDigest("board").done.map((i) => i.id),
			["o"],
		);
	});

	it("marks running threads interrupted", () => {
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		store.createAgent(makeAgent("a"));
		store.saveThread(makeThread(store, "a", "a-1", { state: "running" }));
		store.saveThread(makeThread(store, "a", "a-2", { state: "idle" }));
		const changed = store.markInterrupted();
		assert.deepEqual(
			changed.map((t) => t.id),
			["a-1"],
		);
		assert.equal(readJson<Thread>(join(store.agentPaths("a").threadsDir, "a-1.json"))?.state, "interrupted");
	});

	it("filters archived threads unless asked", () => {
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		store.createAgent(makeAgent("a"));
		store.saveThread(makeThread(store, "a", "a-1", { state: "archived" }));
		store.saveThread(makeThread(store, "a", "a-2"));
		assert.equal(store.listThreads().length, 1);
		assert.equal(store.listThreads({ includeArchived: true }).length, 2);
		assert.equal(store.listThreads({ states: ["archived"] }).length, 1);
	});

	it("writes digests and the global roll-up, needs-you first", () => {
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		store.createAgent(makeAgent("alpha"));
		store.createAgent(makeAgent("zed"));
		store.setDigest("zed", { headline: "Waiting on you", needsYou: [{ text: "merge #41?" }] });
		const digest = store.setDigest("alpha", {
			headline: "x".repeat(150),
			done: Array.from({ length: 15 }, (_, i) => ({ text: `d${i}` })),
		});
		assert.equal(digest.headline.length, 100);
		assert.equal(digest.done.length, 10);
		assert.equal(digest.done[0]?.text, "d0", "done is newest first: the first 10 are kept");
		assert.equal(digest.done.at(-1)?.text, "d9");
		assert.match(readFileSync(store.agentPaths("zed").digestMd, "utf8"), /## Needs you\n\n- merge #41\?/);
		const md = store.writeGlobalDigest();
		assert.ok(md.indexOf("## Zed") < md.indexOf("## Alpha"), md);
		assert.match(md, /2 agents · 0 running · 1 needs you/);
		assert.equal(readFileSync(store.paths.globalDigest, "utf8"), md);
	});

	it("records how needs-you items ended, bounded, replacing a re-recorded id, and reloads them", () => {
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		store.createAgent(makeAgent("board"));
		store.createAgent(makeAgent("docs"));
		const rec = (itemId: string, outcome: "resolved" | "dropped" = "resolved"): NeedsYouRecord => ({
			agentId: "board",
			itemId,
			text: `item ${itemId}`,
			outcome,
			via: "needsYou",
			resolvedAt: now,
		});
		assert.deepEqual(store.needsYouHistory("board"), []);
		store.recordNeedsYou("board", [rec("a"), rec("b", "dropped")]);
		store.recordNeedsYou("board", [{ ...rec("a"), answer: { option: "Merge", answeredAt: now, messageId: "m" } }]);
		assert.deepEqual(
			store.needsYouHistory("board").map((r) => [r.itemId, r.outcome, r.answer?.option]),
			[
				["b", "dropped", undefined],
				["a", "resolved", "Merge"],
			],
			"a re-recorded id moves to the end with its new outcome",
		);
		assert.deepEqual(store.needsYouHistory("docs"), [], "per agent");
		assert.ok(existsSync(store.agentPaths("board").needsYouHistory));

		// Bounded: the newest NEEDS_YOU_HISTORY_MAX stay.
		store.recordNeedsYou(
			"board",
			Array.from({ length: NEEDS_YOU_HISTORY_MAX + 5 }, (_, i) => rec(`n${i}`)),
		);
		const kept = store.needsYouHistory("board");
		assert.equal(kept.length, NEEDS_YOU_HISTORY_MAX);
		assert.equal(kept[0]?.itemId, "n5");
		assert.equal(kept.at(-1)?.itemId, `n${NEEDS_YOU_HISTORY_MAX + 4}`);

		// It survives a restart (a new store reads the file).
		const reloaded = new HelmStore(helmPaths(home, testEnv(home)));
		assert.equal(reloaded.needsYouHistory("board").length, NEEDS_YOU_HISTORY_MAX);
		assert.equal(reloaded.needsYouHistory("board").at(-1)?.itemId, `n${NEEDS_YOU_HISTORY_MAX + 4}`);
		reloaded.deleteAgent("board");
		assert.deepEqual(reloaded.needsYouHistory("board"), []);
	});

	it("writes reports and schedules", () => {
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		store.createAgent(makeAgent("a"));
		const path = store.writeReport("a", "a-1", "Fixed the flake!", "Details.", new Date(now));
		assert.match(path, /reports\/2026-01-01T00-00-00-000Z-a-1-fixed-the-flake\.md$/);
		assert.match(readFileSync(path, "utf8"), /^# Fixed the flake!/);
		assert.deepEqual(store.getSchedules("a"), []);
		store.saveSchedules("a", [
			{
				id: "s1",
				agentId: "a",
				task: "t",
				spec: { kind: "interval", everyMinutes: 5 },
				enabled: true,
				createdAt: now,
				updatedAt: now,
			},
		]);
		assert.equal(store.getSchedules("a")[0]?.id, "s1");
	});

	it("records unreadable files as load issues instead of failing", () => {
		const paths = helmPaths(home, testEnv(home));
		const store = new HelmStore(paths);
		store.createAgent(makeAgent("a"));
		writeFileSync(join(store.agentPaths("a").threadsDir, "a-9.json"), "{not json");
		const reloaded = new HelmStore(paths);
		assert.equal(reloaded.loadIssues.length, 1);
		assert.equal(reloaded.getAgent("a")?.id, "a");
	});
});

describe("EventLog", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("assigns monotonic seq across reopen and replays from a seq", () => {
		const path = join(home, "events.jsonl");
		const log = new EventLog(path, { memoryEvents: 2 });
		for (let i = 0; i < 5; i++) log.append({ type: "daemon.stopping", reason: `r${i}` });
		assert.equal(log.headSeq, 5);
		assert.deepEqual(
			log.readSince(3).map((e) => e.seq),
			[4, 5],
		);
		// older than the memory window: read from the file
		assert.deepEqual(
			log.readSince(0, 2).map((e) => e.seq),
			[1, 2],
		);
		const reopened = new EventLog(path);
		assert.equal(reopened.headSeq, 5);
		assert.equal(reopened.append({ type: "daemon.stopping", reason: "x" }).seq, 6);
		assert.equal(reopened.readSince(6).length, 0);
	});

	it("skips a torn last line and keeps appending on a new line", () => {
		const path = join(home, "events.jsonl");
		const log = new EventLog(path);
		log.append({ type: "daemon.stopping", reason: "a" });
		appendFileSync(path, '{"type":"daemon.stopping","seq":2,"ti');
		const reopened = new EventLog(path);
		assert.equal(reopened.headSeq, 1);
		reopened.append({ type: "daemon.stopping", reason: "b" });
		const again = new EventLog(path);
		assert.deepEqual(
			again.readSince(0).map((e) => e.seq),
			[1, 2],
		);
	});
});

describe("RoutingLog and config", () => {
	it("appends and reads recent records by kind", () => {
		const { home, cleanup } = tempHome();
		try {
			const log = new RoutingLog(join(home, "routing.jsonl"));
			log.append({ kind: "decision", time: now, messageId: "m1", text: "hi", step: "classifier", target: "board" });
			log.append({ kind: "correction", time: now, messageId: "m1", text: "hi", toAgentId: "warp" });
			log.append({ kind: "decision", time: now, messageId: "m2", text: "yo", step: "escalation" });
			assert.equal(log.recent().length, 3);
			assert.deepEqual(
				log.recent(10, "decision").map((r) => (r.kind === "decision" ? r.messageId : "")),
				["m1", "m2"],
			);
			assert.equal(log.recent(1)[0]?.kind, "decision");
		} finally {
			cleanup();
		}
	});

	it("loads config with defaults and survives bad JSON", () => {
		const { home, cleanup } = tempHome();
		try {
			const path = join(home, "config.json");
			assert.equal(loadConfig(path).config.limits.idleStopSeconds, 300);
			writeJsonAtomic(path, { limits: { idleStopSeconds: 60 } });
			assert.equal(loadConfig(path).config.limits.idleStopSeconds, 60);
			writeFileSync(path, "{");
			const bad = loadConfig(path);
			assert.equal(bad.config.limits.idleStopSeconds, 300);
			assert.equal(bad.warnings.length, 1);
		} finally {
			cleanup();
		}
	});
});

describe("digest helpers", () => {
	it("normalizes items and renders an empty roll-up", () => {
		const d = normalizeDigest({ headline: " a\n b ", needsYou: [{ text: "  " }, { text: "x", id: "keep" }] });
		assert.equal(d.headline, "a b");
		assert.deepEqual(
			d.needsYou.map((i) => i.id),
			["keep"],
		);
		assert.match(renderGlobalDigest([]), /0 agents/);
		assert.equal(slugify("Warp Agent — Codemode!"), "warp-agent-codemode");
		assert.equal(slugify("!!!"), "x");
	});

	it("keeps resolved needs-you items and command cards out of done (older files had them)", () => {
		const answer = { option: "Yes", answeredAt: "t", messageId: "a-1", delivered: true };
		const d = normalizeDigest({
			headline: "h",
			done: [
				{ id: "q", text: "Merge it?", answer },
				{ id: "c", text: "Run it", command: { command: "ls", why: "w", proposedAt: "t" } },
				{ id: "o", text: "Deployed docs" },
			],
		} as never);
		assert.deepEqual(
			d.done.map((i) => i.id),
			["o"],
		);
	});

	it("recent outcomes: done tasks' outcomes newest first, then outcomes without a task", () => {
		const task = (id: string, status: string, endedAt: string, outcome?: string) =>
			({ id, title: `T${id}`, status, endedAt, ...(outcome ? { outcome } : {}) }) as never;
		const tasks = [
			task("b-1", "done", "2026-12-01T00:00:00Z", "Old"),
			task("b-2", "done", "2026-12-03T00:00:00Z", "New"),
			task("b-3", "cancelled", "2026-12-04T00:00:00Z", "Not needed"),
			task("b-4", "done", "2026-12-05T00:00:00Z"),
		];
		const done = [
			{ id: "x", text: "Tb-2 merged", threadId: "b-2" },
			{ id: "y", text: "Deployed docs" },
		];
		assert.deepEqual(
			recentOutcomes(tasks, done).map((i) => i.text),
			["Tb-2: New", "Tb-1: Old", "Deployed docs"],
		);
		assert.equal(recentOutcomes(tasks, done, 1).length, 1);
		const md = renderAgentDigest("Board", normalizeDigest({ headline: "h", done }), tasks);
		assert.match(md, /## Recently done\n\n- Tb-2: New \(`b-2`\)\n- Tb-1: Old \(`b-1`\)\n- Deployed docs\n/);
		assert.doesNotMatch(md, /## Done/);
	});
});
