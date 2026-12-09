/**
 * The usage ledger and `usage.summary`: reading spend out of session files and the routing log,
 * the backfill, incremental reads, rewritten and deleted sources, aggregation and method roles.
 */

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { usagePlugin } from "../../src/daemon/usage/index.ts";
import { UsageLedger } from "../../src/daemon/usage/ledger.ts";
import { routingRows, type ScanState, sessionRows } from "../../src/daemon/usage/scan.ts";
import {
	localDay,
	localHour,
	rangeStart,
	roleOf,
	type SummaryLookup,
	summarize,
} from "../../src/daemon/usage/summary.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	type Agent,
	ErrorCode,
	type HelloParams,
	type HelmError,
	METHOD_ROLES,
	type Thread,
	type UsageSummaryResult,
} from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { agentThreadId, emptyUsage } from "../../src/store/store.ts";
import { tempHome, testEnv } from "../helpers.ts";

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const HAIKU = "anthropic/claude-haiku-5-5";

/** A local time on 25 Nov 2026 (or `day` days later/earlier) at `hour`:`min`. */
function at(day: number, hour: number, min = 0): string {
	return new Date(2026, 10, 25 + day, hour, min).toISOString();
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, cost: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { total: cost },
	};
}

function assistant(time: string, model: string, cost: number, extra: Partial<ReturnType<typeof usage>> = {}) {
	const [provider, id] = model.split("/");
	return {
		type: "message",
		id: `m-${Math.random().toString(36).slice(2, 8)}`,
		timestamp: time,
		message: { role: "assistant", provider, model: id, usage: { ...usage(10, 100, 1000, 50, cost), ...extra } },
	};
}

function user(time: string) {
	return { type: "message", id: "u", timestamp: time, message: { role: "user", content: "hi" } };
}

function held(time: string, cost: number) {
	return {
		type: "custom",
		customType: "helm-compaction",
		id: "h",
		timestamp: time,
		data: {
			summary: "s",
			cutEntryId: "x",
			baseId: null,
			model: HAIKU,
			createdAt: time,
			usage: usage(4, 400, 0, 2000, cost),
		},
	};
}

function helmCompaction(time: string, summarisedAt: string, cost: number) {
	return {
		type: "compaction",
		id: "c",
		timestamp: time,
		summary: "s",
		firstKeptEntryId: "x",
		tokensBefore: 1000,
		details: { helm: { model: HAIKU, summarisedAt, path: "boundary" } },
		usage: usage(4, 400, 0, 2000, cost),
	};
}

function piCompaction(time: string, cost: number) {
	return {
		type: "compaction",
		id: "p",
		timestamp: time,
		summary: "s",
		firstKeptEntryId: "x",
		tokensBefore: 9,
		usage: usage(500, 300, 0, 0, cost),
	};
}

const jsonl = (entries: unknown[]): string => entries.map((e) => `${JSON.stringify(e)}\n`).join("");

function fresh(): ScanState {
	return { seen: [] };
}

describe("usage: reading session entries", () => {
	it("counts assistant messages by model and kind", () => {
		const rows = sessionRows(
			[
				{ type: "model_change", provider: "anthropic", modelId: "claude-opus-5-5", timestamp: at(0, 9) },
				user(at(0, 9)),
				assistant(at(0, 9, 1), OPUS, 0.5),
				assistant(at(0, 9, 2), OPUS, 0.25),
				assistant(at(0, 9, 3), SONNET, 0.1),
			],
			fresh(),
		).rows();
		const opus = rows.find((r) => r.model === OPUS);
		assert.equal(opus?.calls, 2);
		assert.equal(opus?.costUsd, 0.75);
		assert.equal(opus?.cacheReadTokens, 2000);
		assert.equal(opus?.kind, "turn");
		assert.equal(rows.find((r) => r.model === SONNET)?.calls, 1);
	});

	it("counts a held summary once (its compaction repeats the usage) and Pi's own compaction once", () => {
		const state = fresh();
		const first = sessionRows([held(at(0, 10), 0.08)], state);
		assert.deepEqual(state.seen, [at(0, 10)]);
		// The compaction applying it comes in a later read.
		const second = sessionRows([helmCompaction(at(0, 11), at(0, 10), 0.08), piCompaction(at(0, 12), 0.03)], state);
		const compaction = [...first.rows(), ...second.rows()].filter((r) => r.kind === "compaction");
		assert.equal(
			compaction.reduce((s, r) => s + r.calls, 0),
			2,
		);
		assert.equal(Math.round(compaction.reduce((s, r) => s + r.costUsd, 0) * 100) / 100, 0.11);
		assert.equal(first.rows()[0]?.model, HAIKU);
		assert.deepEqual(state.seen, []);
	});

	it("a Helm summary applied before it was saved counts through its compaction entry", () => {
		const rows = sessionRows([helmCompaction(at(0, 11), at(0, 10, 59), 0.05)], fresh()).rows();
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.kind, "compaction");
		assert.equal(rows[0]?.model, HAIKU);
	});

	it("re-reading a rewritten file counts only entries newer than the cursor", () => {
		const state = fresh();
		sessionRows([assistant(at(0, 9), OPUS, 1)], state);
		const again = sessionRows(
			[assistant(at(0, 9), OPUS, 1), assistant(at(0, 10), OPUS, 2)],
			state,
			Date.parse(at(0, 9)),
		);
		assert.deepEqual(
			again.rows().map((r) => r.costUsd),
			[2],
		);
	});

	it("counts classifier calls once per message, skipping failed ones", () => {
		const decision = (id: string, time: string, classifier?: object) => ({
			kind: "decision",
			messageId: id,
			text: "x",
			step: "escalation",
			time,
			...(classifier ? { classifier } : {}),
		});
		const clef = { label: "clef", model: "cloudflare-workers-ai/@cf/cloudflare/clef-flash", latencyMs: 300 };
		const rows = routingRows(
			[
				decision("m1", at(0, 9), clef),
				decision("m1", at(0, 9, 1), clef), // the escalation's second decision
				decision("m2", at(0, 9, 2)), // addressed: no classifier
				decision("m3", at(0, 9, 3), { label: "clef", error: "timeout" }),
				decision("m4", at(0, 9, 4), clef),
				{ kind: "correction", time: at(0, 9, 5), text: "x", toAgentId: "a" },
			],
			fresh(),
		).rows();
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.calls, 2);
		assert.equal(rows[0]?.kind, "classifier");
		assert.equal(rows[0]?.costUsd, 0);
	});
});

describe("usage: the ledger", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-usage-"));
	});
	afterEach(() => cleanup());

	const session = (agent: string, thread: string): string => join(home, "agents", agent, "sessions", `${thread}.jsonl`);
	function write(path: string, entries: unknown[]): void {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, jsonl(entries));
	}
	const cost = (
		ledger: UsageLedger,
		filter: (r: ReturnType<UsageLedger["rows"]> extends Iterable<infer R> ? R : never) => boolean = () => true,
	) => Math.round([...ledger.rows()].filter(filter).reduce((s, r) => s + r.costUsd, 0) * 1e6) / 1e6;

	it("backfills existing sessions, Dispatch and the routing log on its first read", () => {
		const paths = helmPaths(home, {});
		write(session("board", "board-agent"), [assistant(at(0, 9), OPUS, 1), held(at(0, 9, 30), 0.1)]);
		write(session("board", "board-3"), [assistant(at(0, 10), SONNET, 0.5)]);
		write(join(paths.dispatchSessions, "2026-11-25_x.jsonl"), [assistant(at(0, 11), SONNET, 0.2)]);
		write(join(home, "routing.1.jsonl"), [
			{
				kind: "decision",
				messageId: "old",
				text: "x",
				step: "classifier",
				time: at(-1, 9),
				classifier: { label: "clef" },
			},
		]);
		write(paths.routing, [
			{
				kind: "decision",
				messageId: "new",
				text: "x",
				step: "classifier",
				time: at(0, 9),
				classifier: { label: "clef" },
			},
		]);

		const ledger = new UsageLedger(paths);
		assert.equal(ledger.scan(), 4);
		const rows = [...ledger.rows()];
		assert.equal(cost(ledger), 1.8);
		assert.equal(rows.find((r) => r.threadId === "board-agent" && r.kind === "turn")?.role, "agent");
		assert.equal(rows.find((r) => r.threadId === "board-3")?.role, "thread");
		assert.equal(rows.find((r) => r.role === "dispatch" && r.kind === "turn")?.costUsd, 0.2);
		assert.equal(
			rows.filter((r) => r.kind === "classifier").reduce((s, r) => s + r.calls, 0),
			2,
			"the routing archive counts too",
		);
		assert.equal(ledger.scan(), 0, "nothing new");
	});

	it("carries cursors of lines written before the agents rename over to the moved sessions", () => {
		const paths = helmPaths(home, {});
		write(session("board", "board-agent"), [assistant(at(0, 9), OPUS, 1)]);
		const size = readFileSync(session("board", "board-agent")).length;
		const row = [at(0, 9).slice(0, 13), OPUS, "turn", 1, 0, 0, 0, 0, 1];
		writeFileSync(
			paths.usage,
			`${JSON.stringify({ src: "captains/board/sessions/board-captain.jsonl", to: size, c: "board", t: "board-captain", r: "captain", rows: [row] })}\n`,
		);
		const ledger = new UsageLedger(paths);
		assert.equal(ledger.scan(), 0, "the moved session is not read again");
		assert.equal(cost(ledger), 1);
		const [r] = [...ledger.rows()];
		assert.equal(r?.role, "agent");
		assert.equal(r?.threadId, "board-agent");
	});

	it("reads ledger lines with the legacy roles captain and crew as agent and thread, and summarizes them", () => {
		const paths = helmPaths(home, {});
		const row = (cost: number) => [at(0, 9).slice(0, 13), OPUS, "turn", 1, 0, 0, 0, 0, cost];
		const lines = [
			{
				src: "agents/board/sessions/board-agent.jsonl",
				to: 1,
				c: "board",
				t: "board-agent",
				r: "captain",
				rows: [row(1)],
			},
			{ src: "agents/board/sessions/board-3.jsonl", to: 1, c: "board", t: "board-3", r: "crew", rows: [row(2)] },
			{ src: "agents/board/sessions/board-4.jsonl", to: 1, c: "board", t: "board-4", r: "thread", rows: [row(4)] },
		];
		writeFileSync(paths.usage, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
		const ledger = new UsageLedger(paths);
		const roles = [...ledger.rows()].map((r) => r.role).sort();
		assert.deepEqual(roles, ["agent", "thread", "thread"]);
		const s = summarize(
			ledger.rows(),
			{ getThread: () => undefined, getAgent: () => undefined },
			{ range: "all" },
			Date.parse(at(1, 0)),
		);
		assert.equal(s.total.costUsd, 7);
		assert.equal(s.byRole.find((r) => r.role === "thread")?.costUsd, 6);
		assert.equal(s.byRole.find((r) => r.role === "agent")?.costUsd, 1);
	});

	it("leaves a row with an unknown role out of the by-role totals instead of failing", () => {
		const paths = helmPaths(home, {});
		const row = [at(0, 9).slice(0, 13), OPUS, "turn", 1, 0, 0, 0, 0, 3];
		writeFileSync(paths.usage, `${JSON.stringify({ src: "x/y.jsonl", to: 1, r: "mystery", rows: [row] })}\n`);
		const s = summarize(
			new UsageLedger(paths).rows(),
			{ getThread: () => undefined, getAgent: () => undefined },
			{ range: "all" },
			Date.parse(at(1, 0)),
		);
		assert.equal(s.total.costUsd, 3);
		assert.equal(
			s.byRole.reduce((n, r) => n + r.costUsd, 0),
			0,
		);
	});

	it("counts helmd's recent-work summary calls under the role summary, for their agent", () => {
		const paths = helmPaths(home, {});
		write(join(home, "agents", "board", "work", "sessions", "2026-11-26T12-00-00-000Z.jsonl"), [
			assistant(at(0, 12), HAIKU, 0.004),
		]);
		const ledger = new UsageLedger(paths);
		assert.equal(ledger.scan(), 1);
		const [row] = [...ledger.rows()];
		assert.equal(row?.role, "summary");
		assert.equal(row?.agentId, "board");
		assert.equal(row?.threadId, undefined);
		assert.equal(row && roleOf(row), "summary");
	});

	it("reads only new whole lines, survives a reopen without counting twice, and keeps rows of deleted sessions", () => {
		const paths = helmPaths(home, {});
		const file = session("board", "board-3");
		write(file, [assistant(at(0, 9), OPUS, 1)]);
		let ledger = new UsageLedger(paths, { threadRole: () => "thread" });
		ledger.scan();
		// A torn line (Pi mid-write) waits for its newline.
		const torn = JSON.stringify(assistant(at(0, 10), OPUS, 2));
		appendFileSync(file, torn.slice(0, 20));
		assert.equal(ledger.scan(), 0);
		appendFileSync(file, `${torn.slice(20)}\n`);
		assert.equal(ledger.scan(), 1);
		assert.equal(cost(ledger), 3);

		ledger = new UsageLedger(paths);
		assert.equal(cost(ledger), 3, "reloaded from usage.jsonl");
		assert.equal(ledger.scan(), 0);
		appendFileSync(file, jsonl([assistant(at(0, 11), OPUS, 4)]));
		ledger.scan();
		assert.equal(cost(ledger), 7);

		rmSync(file);
		ledger = new UsageLedger(paths);
		ledger.scan();
		assert.equal(cost(ledger), 7, "a deleted session's spend stays");
	});

	it("re-reads a rewritten (shorter) source past its last counted entry", () => {
		const paths = helmPaths(home, {});
		const file = session("board", "board-3");
		write(file, [assistant(at(0, 9), OPUS, 1), assistant(at(0, 10), OPUS, 2), user(at(0, 10, 1))]);
		const ledger = new UsageLedger(paths);
		ledger.scan();
		write(file, [assistant(at(0, 10), OPUS, 2), assistant(at(0, 12), OPUS, 5)]);
		ledger.scan();
		assert.equal(cost(ledger), 8);
	});

	it("compacts itself to one line per source, keeping totals and cursors", () => {
		const paths = helmPaths(home, {});
		const file = session("board", "board-3");
		write(file, [assistant(at(0, 9), OPUS, 1)]);
		const ledger = new UsageLedger(paths, { compactBytes: 600 });
		ledger.scan();
		for (let i = 1; i <= 5; i++) {
			appendFileSync(file, jsonl([assistant(at(0, 9, i), OPUS, 1)]));
			ledger.scan();
		}
		const lines = readFileSync(paths.usage, "utf8").trim().split("\n");
		assert.ok(lines.length < 6, `compacted (${lines.length} lines)`);
		const reopened = new UsageLedger(paths);
		assert.equal(cost(reopened), 6);
		assert.equal(reopened.scan(), 0);
	});
});

describe("usage: summaries", () => {
	const now = Date.parse(at(0, 15));
	const m = (ref: string) => ({ provider: ref.split("/")[0]!, id: ref.split("/")[1]! });
	const agent = (id: string, name: string, archived = false): Agent => ({
		id,
		name,
		purpose: "p",
		model: m(OPUS),
		threadModels: { coding: m(OPUS), simple: m(SONNET), trivial: m(HAIKU) },
		threadId: agentThreadId(id),
		state: archived ? "archived" : "active",
		createdAt: at(-40, 9),
		updatedAt: at(-40, 9),
	});
	const thread = (id: string, agentId: string, extra: Partial<Thread> = {}): Thread => ({
		id,
		agentId,
		role: id.endsWith("-agent") ? "agent" : "thread",
		name: `name of ${id}`,
		cwd: "/",
		model: m(OPUS),
		thinking: "low",
		sessionFile: "/x",
		state: "idle",
		usage: emptyUsage(),
		createdAt: at(-40, 9),
		updatedAt: at(-40, 9),
		...extra,
	});
	const agents = new Map([
		["board", agent("board", "Board")],
		["old", agent("old", "Old", true)],
	]);
	const threads = new Map([
		["board-agent", thread("board-agent", "board")],
		["board-3", thread("board-3", "board", { kind: "coding", state: "running" })],
		[
			"board-4",
			thread("board-4", "board", { kind: "simple", model: m(SONNET), archivedAt: at(-1, 9), state: "archived" }),
		],
	]);
	const lookup: SummaryLookup = { getThread: (id) => threads.get(id), getAgent: (id) => agents.get(id) };

	function ledgerWith(home: string): UsageLedger {
		const paths = helmPaths(home, {});
		const files: Record<string, unknown[]> = {
			"agents/board/sessions/board-agent.jsonl": [assistant(at(0, 9), OPUS, 2), held(at(0, 9, 5), 0.1)],
			"agents/board/sessions/board-3.jsonl": [assistant(at(-3, 9), OPUS, 5), assistant(at(0, 14), OPUS, 3)],
			"agents/board/sessions/board-4.jsonl": [assistant(at(-1, 9), SONNET, 1)],
			"agents/old/sessions/old-agent.jsonl": [assistant(at(-20, 9), OPUS, 7)],
			"dispatch/sessions/b.jsonl": [assistant(at(0, 8), SONNET, 0.4)],
		};
		for (const [rel, entries] of Object.entries(files)) {
			mkdirSync(dirname(join(home, rel)), { recursive: true });
			writeFileSync(join(home, rel), jsonl(entries));
		}
		writeFileSync(
			paths.routing,
			jsonl([
				{
					kind: "decision",
					messageId: "m",
					text: "x",
					step: "classifier",
					time: at(0, 8),
					classifier: { label: "clef", model: "cf/clef" },
				},
			]),
		);
		const ledger = new UsageLedger(paths, { threadRole: (_c, t) => threads.get(t)?.role });
		ledger.scan();
		return ledger;
	}

	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-usum-"));
	});
	afterEach(() => cleanup());

	const total = (s: UsageSummaryResult): number => Math.round(s.total.costUsd * 1e6) / 1e6;

	it("ranges start at local midnight: today, 7 days, 30 days, all", () => {
		const ledger = ledgerWith(home);
		const sum = (range: "today" | "7d" | "30d" | "all") => summarize(ledger.rows(), lookup, { range }, now);
		assert.equal(total(sum("today")), 5.5); // 2 + 0.1 + 3 + 0.4
		assert.equal(total(sum("7d")), 11.5); // + 5 + 1
		assert.equal(total(sum("30d")), 18.5); // + 7
		assert.equal(total(sum("all")), 18.5);
		assert.equal(sum("today").since, new Date(2026, 10, 25).toISOString());
		assert.equal(rangeStart("7d", now), new Date(2026, 10, 19).getTime());
		assert.equal(sum("all").since, undefined);
		assert.equal(sum("all").firstAt?.slice(0, 13), at(-20, 9).slice(0, 13));
	});

	it("attributes spend to roles (compaction and classifier included), models, agents and threads", () => {
		const s = summarize(ledgerWith(home).rows(), lookup, { range: "7d" }, now);
		const role = Object.fromEntries(s.byRole.map((r) => [r.role, r]));
		assert.deepEqual(
			s.byRole.map((r) => r.role),
			["dispatch", "agent", "thread", "compaction", "summary", "classifier", "activity"],
		);
		assert.equal(role.dispatch?.costUsd, 0.4);
		assert.equal(role.agent?.costUsd, 2);
		assert.equal(role.thread?.costUsd, 9);
		assert.equal(role.compaction?.costUsd, 0.1);
		assert.equal(role.classifier?.calls, 1);
		assert.equal(role.classifier?.costUsd, 0);
		assert.ok(s.notes.some((n) => n.includes("classifier")));

		assert.deepEqual(
			s.byModel.map((x) => [x.model, x.costUsd]),
			[
				[OPUS, 10],
				[SONNET, 1.4],
				[HAIKU, 0.1],
				["cf/clef", 0],
			],
		);
		assert.deepEqual(
			s.byAgent.map((c) => [c.agentId, c.name, c.costUsd]),
			[["board", "Board", 11.1]],
		);
		// Without profiles everything is main's (Dispatch and classifier included).
		assert.deepEqual(
			s.byProfile?.map((c) => [c.profileId, c.costUsd]),
			[["main", 11.5]],
		);
		const profileed: SummaryLookup = {
			...lookup,
			getAgent: (id) => {
				const c = agents.get(id);
				return c && id === "board" ? { ...c, profile: "personal" } : c;
			},
		};
		assert.deepEqual(
			summarize(ledgerWith(home).rows(), profileed, { range: "7d" }, now).byProfile?.map((c) => [
				c.profileId,
				c.costUsd,
			]),
			[
				["personal", 11.1],
				["main", 0.4],
			],
		);

		assert.deepEqual(
			s.byThread.map((t) => [t.threadId, t.costUsd]),
			[
				["board-3", 8],
				["board-agent", 2.1],
				["board-4", 1],
			],
		);
		const [b3, cap, b4] = s.byThread;
		assert.equal(b3?.kind, "coding");
		assert.equal(b3?.state, "running");
		assert.equal(b3?.model, OPUS);
		assert.equal(cap?.name, "Board", "an agent's own thread is named after the agent");
		assert.equal(cap?.role, "agent");
		assert.equal(cap?.compactionUsd, 0.1);
		assert.equal(b4?.archived, true, "archived threads still count");
		assert.equal(b4?.model, SONNET);
		assert.equal(s.threadCount, 3);
		const t = s.total;
		assert.equal(s.cacheReadShare, t.cacheReadTokens / (t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens));
		assert.ok(s.cacheReadShare > 0.5 && s.cacheReadShare < 1);
	});

	it("trends by local day (zero-filled) or by hour for today; topThreads and agentId narrow it", () => {
		const ledger = ledgerWith(home);
		const week = summarize(ledger.rows(), lookup, { range: "7d" }, now);
		assert.equal(week.trendUnit, "day");
		assert.equal(week.trend.length, 7);
		assert.equal(week.trend[0]?.start, localDay(Date.parse(at(-6, 12))));
		assert.deepEqual(
			week.trend.map((p) => p.costUsd),
			[0, 0, 0, 5, 0, 1, 5.5],
		);
		const today = summarize(ledger.rows(), lookup, { range: "today" }, now);
		assert.equal(today.trendUnit, "hour");
		assert.equal(today.trend.length, 16); // 00:00 … 15:00
		assert.equal(today.trend.find((p) => p.start === localHour(Date.parse(at(0, 14))))?.costUsd, 3);

		const top = summarize(ledger.rows(), lookup, { range: "all", topThreads: 1 }, now);
		assert.equal(top.byThread.length, 1);
		assert.equal(top.threadCount, 4);
		const old = summarize(ledger.rows(), lookup, { range: "all", agentId: "old" }, now);
		assert.equal(total(old), 7);
		assert.deepEqual(
			old.byAgent.map((c) => [c.name, c.archived]),
			[["Old", true]],
		);
		assert.equal(old.byRole.find((r) => r.role === "dispatch")?.costUsd, 0);
	});
});

describe("usage: usage.summary in helmd", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-usd-"));
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		cleanup();
	});

	it("answers the user's clients, refuses agents and thread, and checks its params", async () => {
		assert.deepEqual([...METHOD_ROLES["usage.summary"]].sort(), ["cli", "dispatch"]);
		const file = join(home, "agents", "board", "sessions", "board-1.jsonl");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, jsonl([assistant(new Date().toISOString(), OPUS, 1.25)]));
		const setup: DaemonPlugin = (ctx) => {
			const model = { provider: "anthropic", id: "claude-opus-5-5" };
			const now = new Date().toISOString();
			ctx.store.createAgent({
				id: "board",
				name: "Board",
				purpose: "p",
				model,
				threadModels: { coding: model, simple: model, trivial: model },
				threadId: agentThreadId("board"),
				state: "active",
				createdAt: now,
				updatedAt: now,
			});
			ctx.store.saveThread({
				id: "board-1",
				agentId: "board",
				role: "thread",
				name: "Fix it",
				cwd: "/",
				model,
				thinking: "low",
				sessionFile: file,
				state: "idle",
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
			});
			return undefined;
		};
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [setup, usagePlugin({ intervalMs: 0 })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		const connect = async (hello: Omit<HelloParams, "protocolVersion">) => {
			const client = await HelmClient.connect({
				socketPath: daemon!.paths.socket,
				hello,
				backoff: { initialMs: 20, maxMs: 100 },
			});
			clients.push(client);
			return client;
		};
		const cli = await connect({ role: "cli" });
		const result = await cli.request("usage.summary", { range: "today" });
		assert.equal(result.total.costUsd, 1.25);
		assert.equal(result.byThread[0]?.name, "Fix it");
		assert.equal(result.byAgent[0]?.name, "Board");
		const dispatch = await connect({ role: "dispatch" });
		assert.equal((await dispatch.request("usage.summary", {})).range, "7d");
		await assert.rejects(
			cli.request("usage.summary", { range: "1y" as "7d" }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		const token = daemon.ctx.tokens.issue("board-1");
		const workThread = await connect({ role: "thread", threadId: "board-1", token });
		await assert.rejects(workThread.request("usage.summary", {}), (e: HelmError) => e.code === ErrorCode.Forbidden);
	});
});
