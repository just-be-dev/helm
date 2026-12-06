/**
 * The captains → agents disk migration (`src/store/migrate-agents.ts`, docs/design/agents-rename.md
 * section 4). The fixture is made by the current store (the agents layout), then turned into the old
 * layout by `makeLegacy` (an independent inverse), so a correct migration gives back the exact tree.
 */

import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { agentsMigrationStatus } from "../../src/cli/doctor.ts";
import { createMemoryLogger, startDaemon } from "../../src/daemon/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { Agent, Thread } from "../../src/protocol/index.ts";
import { downgradeToV1 } from "../../src/protocol/legacy.ts";
import {
	agentThreadId,
	EventLog,
	emptyUsage,
	HelmStore,
	helmPaths,
	isAgentThreadId,
	LegacyIds,
	MIGRATION_STEPS,
	MigrationError,
	type MigrationMarker,
	markerPath,
	migrateAgents,
	writeJsonAtomic,
} from "../../src/store/index.ts";
import { tempHome, testEnv } from "../helpers.ts";

const now = "2026-01-01T00:00:00.000Z";
const fixedNow = () => new Date(now);

function makeAgent(id: string, extra: Partial<Agent> = {}): Agent {
	const m = { provider: "anthropic", id: "claude-haiku-4-5" };
	return {
		id,
		name: id,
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

function makeThread(store: HelmStore, agentId: string, id: string, role: Thread["role"]): Thread {
	return {
		id,
		agentId,
		role,
		name: id,
		cwd: store.agentPaths(agentId).drive,
		model: { provider: "anthropic", id: "claude-haiku-4-5" },
		thinking: "low",
		sessionFile: store.sessionFileFor(agentId, id),
		state: "idle",
		usage: emptyUsage(),
		createdAt: now,
		updatedAt: now,
	};
}

/** Every file under `dir` (relative path → contents), skipping the migration's own files. */
function snapshot(dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (d: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, e.name);
			const rel = relative(dir, p);
			if (skip(rel)) continue;
			if (e.isSymbolicLink()) out[rel] = `-> ${readlinkSync(p)}`;
			else if (e.isDirectory()) walk(p);
			else out[rel] = readFileSync(p, "utf8");
		}
	};
	walk(dir);
	return out;
}

const notMigrationFiles = (rel: string) => rel === "migrations" || rel === "backups";

/** A home in the agents layout: agents `board` (own thread, a crew thread, a task), `old` (archived) and `foo-agent`. */
function seed(home: string): HelmStore {
	const store = new HelmStore(helmPaths(home, testEnv(home)));
	store.createAgent(makeAgent("board"));
	store.createAgent(makeAgent("old", { state: "archived" }));
	store.createAgent(makeAgent("foo-agent"));
	for (const id of ["board", "old", "foo-agent"]) {
		store.saveThread(makeThread(store, id, agentThreadId(id), "agent"));
		writeFileSync(store.sessionFileFor(id, agentThreadId(id)), '{"type":"session"}\n');
	}
	store.saveThread(makeThread(store, "board", "board-1", "thread"));
	writeFileSync(store.sessionFileFor("board", "board-1"), '{"type":"session"}\n');
	const tasks = store.agentPaths("board").tasksDir;
	mkdirSync(tasks, { recursive: true });
	// A reference inside prose is not an id: only whole string values change.
	writeJsonAtomic(join(tasks, "t1.json"), {
		id: "t1",
		threadId: "board-agent",
		owners: ["board-agent", "board-1"],
		note: "asked by board-agent",
	});
	writeFileSync(join(home, "history.db"), "derived");
	writeFileSync(join(home, "config.json"), "{}\n");
	return store;
}

/** The layout before the rename, made from an agents layout by plain string and file renames. */
function makeLegacy(home: string): void {
	const ids = readdirSync(join(home, "agents"));
	const old = (s: string) => {
		let t = s.replaceAll(`${home}/agents/`, `${home}/captains/`);
		for (const id of ids) t = t.replaceAll(`"${id}-agent"`, `"${id}-captain"`);
		return t;
	};
	for (const [rel, text] of Object.entries(snapshot(join(home, "agents")))) {
		if (rel.endsWith(".json")) writeFileSync(join(home, "agents", rel), old(text));
	}
	for (const id of ids) {
		const dir = join(home, "agents", id);
		renameSync(join(dir, "agent.json"), join(dir, "captain.json"));
		renameSync(join(dir, "drive", "THREADS.md"), join(dir, "drive", "CREW.md"));
		for (const sub of ["threads", "sessions"]) {
			for (const f of readdirSync(join(dir, sub))) {
				if (f.startsWith(`${id}-agent.`)) {
					renameSync(join(dir, sub, f), join(dir, sub, `${id}-captain${f.slice(`${id}-agent`.length)}`));
				}
			}
		}
	}
	renameSync(join(home, "agents"), join(home, "captains"));
}

describe("migrateAgents", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("does nothing on a fresh home or an agents home without the old directory", () => {
		assert.deepEqual(migrateAgents(home).ran, []);
		seed(home);
		assert.deepEqual(migrateAgents(home).ran, []);
		assert.equal(existsSync(markerPath(home)), false);
	});

	it("turns the old layout into the new one, exactly, and a second run changes nothing", () => {
		seed(home);
		const expected = { ...snapshot(home, (rel) => rel === "history.db"), captains: "-> agents" };
		makeLegacy(home);
		assert.ok(existsSync(join(home, "captains", "board", "threads", "board-captain.json")));
		const legacyTask = readFileSync(join(home, "captains", "board", "tasks", "t1.json"), "utf8");
		assert.match(legacyTask, /"threadId": "board-captain"/);

		const lines: string[] = [];
		const result = migrateAgents(home, { now: fixedNow, log: (l) => lines.push(l) });
		assert.deepEqual(result.ran, [...MIGRATION_STEPS]);
		assert.deepEqual(snapshot(home, notMigrationFiles), expected);
		assert.equal(readlinkSync(join(home, "captains")), "agents", "old absolute paths still resolve");
		assert.equal(existsSync(join(home, "history.db")), false, "the derived index is rebuilt");
		assert.match(readFileSync(join(home, "agents", "board", "tasks", "t1.json"), "utf8"), /asked by board-agent/);
		assert.ok(lines.some((l) => l.includes("backed up")));

		const marker = JSON.parse(readFileSync(markerPath(home), "utf8")) as MigrationMarker;
		assert.deepEqual(marker.done, [...MIGRATION_STEPS]);
		assert.equal(marker.finishedAt, now);
		assert.ok(marker.renames.some((r) => r.from === "captains" && r.to === "agents"));
		assert.ok(
			marker.renames.some(
				(r) =>
					r.from === "agents/board/sessions/board-captain.jsonl" && r.to === "agents/board/sessions/board-agent.jsonl",
			),
		);
		// The backup holds the old files as they were.
		assert.equal(readFileSync(join(marker.backup ?? "", "captains", "board", "tasks", "t1.json"), "utf8"), legacyTask);
		assert.ok(existsSync(join(marker.backup ?? "", "captains", "board", "captain.json")));
		assert.ok(existsSync(join(marker.backup ?? "", "captains", "board", "drive", "CREW.md")));
		assert.ok(existsSync(join(marker.backup ?? "", "config.json")));

		const before = snapshot(home);
		assert.deepEqual(migrateAgents(home, { now: fixedNow }).ran, []);
		assert.deepEqual(snapshot(home), before);
	});

	it("upgrades the old keys of a home migrated before the code rename (the keys step)", () => {
		seed(home);
		makeLegacy(home);
		migrateAgents(home, { now: fixedNow });
		const agentJson = join(home, "agents", "board", "agent.json");
		const threadJson = join(home, "agents", "board", "threads", "board-agent.json");
		const after = [readFileSync(agentJson, "utf8"), readFileSync(threadJson, "utf8")];
		// What the stage 1 code left: new layout and ids, old keys and role values.
		const agents = { has: (id: string) => id === "board" };
		for (const path of [agentJson, threadJson]) {
			const old = downgradeToV1(JSON.parse(readFileSync(path, "utf8")), agents) as Record<string, unknown>;
			if (typeof old.id === "string") old.id = old.id.replace(/-captain$/, "-agent");
			writeFileSync(path, `${JSON.stringify(old, null, 2)}\n`);
		}
		assert.match(readFileSync(threadJson, "utf8"), /"captainId"/);
		const marker = JSON.parse(readFileSync(markerPath(home), "utf8")) as MigrationMarker;
		writeFileSync(markerPath(home), JSON.stringify({ ...marker, done: marker.done.filter((s) => s !== "keys") }));

		assert.deepEqual(migrateAgents(home, { now: fixedNow }).ran, ["keys"]);
		assert.deepEqual([readFileSync(agentJson, "utf8"), readFileSync(threadJson, "utf8")], after);
	});

	it("the store reads the migrated home: agents, their own threads and session files", () => {
		seed(home);
		makeLegacy(home);
		migrateAgents(home, { now: fixedNow });
		const store = new HelmStore(helmPaths(home, testEnv(home)));
		// t1.json is a bare reference fixture, not a full Task.
		assert.deepEqual(
			store.loadIssues.filter((i) => !i.path.endsWith("t1.json")),
			[],
		);
		assert.deepEqual(
			store
				.listAgents({ includeArchived: true })
				.map((c) => c.id)
				.sort(),
			["board", "foo-agent", "old"],
		);
		const own = store.getThread("board-agent");
		assert.equal(own?.role, "agent");
		assert.equal(own?.sessionFile, join(home, "agents", "board", "sessions", "board-agent.jsonl"));
		assert.ok(existsSync(own?.sessionFile ?? ""));
		assert.equal(store.getThread("foo-agent-agent")?.agentId, "foo-agent");
		assert.equal(store.getAgent("board")?.threadId, "board-agent");
	});

	for (const step of MIGRATION_STEPS) {
		it(`resumes after a crash right after "${step}" and ends with the same tree`, () => {
			seed(home);
			const expected = { ...snapshot(home, (rel) => rel === "history.db"), captains: "-> agents" };
			makeLegacy(home);
			assert.throws(() => migrateAgents(home, { now: fixedNow, crashAfter: step }), /crash after/);
			const resumed = migrateAgents(home, { now: fixedNow });
			assert.deepEqual(resumed.ran, MIGRATION_STEPS.slice(MIGRATION_STEPS.indexOf(step) + 1));
			assert.deepEqual(snapshot(home, notMigrationFiles), expected);
		});
	}

	it("refuses a home with both captains/ and a non-empty agents/ and no record of a migration", () => {
		seed(home);
		makeLegacy(home);
		mkdirSync(join(home, "agents", "stray"), { recursive: true });
		assert.throws(() => migrateAgents(home), MigrationError);
		assert.ok(existsSync(join(home, "captains", "board", "captain.json")), "nothing moved");
	});

	it("takes an empty agents/ made before the move", () => {
		seed(home);
		makeLegacy(home);
		mkdirSync(join(home, "agents"));
		assert.deepEqual(migrateAgents(home, { now: fixedNow }).ran, [...MIGRATION_STEPS]);
		assert.ok(existsSync(join(home, "agents", "board", "agent.json")));
	});

	it("will not overwrite an own-thread file that exists under the new name", () => {
		seed(home);
		makeLegacy(home);
		writeFileSync(join(home, "captains", "board", "sessions", "board-agent.jsonl"), "other\n");
		assert.throws(() => migrateAgents(home, { now: fixedNow }), MigrationError);
		assert.equal(readFileSync(join(home, "agents", "board", "sessions", "board-agent.jsonl"), "utf8"), "other\n");
		assert.ok(existsSync(join(home, "agents", "board", "sessions", "board-captain.jsonl")));
	});

	it("keeps file modes of rewritten JSON", () => {
		seed(home);
		makeLegacy(home);
		const task = join(home, "captains", "board", "tasks", "t1.json");
		const mode = statSync(task).mode & 0o777;
		migrateAgents(home, { now: fixedNow });
		assert.equal(statSync(join(home, "agents", "board", "tasks", "t1.json")).mode & 0o777, mode);
	});
});

describe("legacy ids on read", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("LegacyIds changes whole ids of known agents and paths under the home, nothing else", () => {
		const ids = new LegacyIds(home, ["board"]);
		assert.equal(ids.threadId("board-captain"), "board-agent");
		assert.equal(ids.threadId("other-captain"), "other-captain", "not an agent");
		assert.equal(ids.threadId("board-3"), "board-3");
		assert.equal(
			ids.string(`${home}/captains/board/sessions/board-captain.jsonl`),
			`${home}/agents/board/sessions/board-agent.jsonl`,
		);
		assert.equal(ids.string("/elsewhere/captains/board"), "/elsewhere/captains/board");
		assert.equal(ids.relativePath("captains/board/captain.json"), "agents/board/agent.json");
		assert.equal(ids.relativePath("captains/board/drive/CREW.md"), "agents/board/drive/THREADS.md");
		assert.equal(ids.relativePath("captains/board/work/sessions/x.jsonl"), "agents/board/work/sessions/x.jsonl");
		const value = { threadId: "board-captain", text: "board-captain said hi", list: ["board-1"] };
		assert.deepEqual(ids.upgrade(value), { threadId: "board-agent", text: "board-captain said hi", list: ["board-1"] });
		const same = { threadId: "board-1" };
		assert.equal(ids.upgrade(same), same, "unchanged values are not copied");
		assert.ok(isAgentThreadId("board-captain", "board") && isAgentThreadId("board-agent", "board"));
		assert.ok(!isAgentThreadId("board-1", "board"));
	});

	it("events written before the rename replay with the new ids", () => {
		mkdirSync(join(home, "agents", "board"), { recursive: true });
		const path = join(home, "events.jsonl");
		appendFileSync(
			path,
			`${JSON.stringify({ seq: 1, time: now, type: "thread.state", agentId: "board", threadId: "board-captain", state: "idle" })}\n`,
		);
		const log = new EventLog(path);
		const [event] = log.readSince(0);
		assert.equal((event as { threadId?: string }).threadId, "board-agent");
	});
});

describe("helm doctor: the agents rename", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(() => cleanup());

	it("says nothing on a fresh home, warns before and during, and names the backup after", () => {
		assert.equal(agentsMigrationStatus(home), undefined);
		seed(home);
		makeLegacy(home);
		assert.equal(agentsMigrationStatus(home)?.level, "warn");
		assert.throws(() => migrateAgents(home, { now: fixedNow, crashAfter: "directory" }));
		assert.match(agentsMigrationStatus(home)?.detail ?? "", /stopped after directory/);
		migrateAgents(home, { now: fixedNow });
		const done = agentsMigrationStatus(home);
		assert.equal(done?.level, "ok");
		assert.match(done?.detail ?? "", /backups\/agents-rename-/);
	});
});

describe("helmd start", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helmd-"));
	});
	afterEach(() => cleanup());

	it("migrates an old home before it loads the store, and refuses an ambiguous one", async () => {
		seed(home);
		makeLegacy(home);
		const logger = createMemoryLogger();
		const daemon = await startDaemon({ home, env: testEnv(home), logger, piChildFactory: new FakePiWorld().factory });
		try {
			assert.ok(existsSync(join(home, "agents", "board", "agent.json")));
			assert.equal(daemon.ctx.store.getThread("board-agent")?.role, "agent");
			assert.ok(logger.lines.some((l) => l.includes("agents rename: done")));
		} finally {
			await daemon.shutdown("test end");
		}

		assert.ok(lstatSync(join(home, "captains")).isSymbolicLink());
		rmSync(join(home, "captains"));
		renameSync(join(home, "agents"), join(home, "captains"));
		mkdirSync(join(home, "agents", "stray"), { recursive: true });
		rmSync(markerPath(home));
		await assert.rejects(
			startDaemon({ home, env: testEnv(home), logger, piChildFactory: new FakePiWorld().factory }),
			MigrationError,
		);
	});
});
