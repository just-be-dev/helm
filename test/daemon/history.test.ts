/**
 * Searchable history (docs/design/history.md): session rows, redaction, the FTS5 index
 * (incremental, rewritten files, slices), ranking, `history.read` windows, and scoping of the
 * helmd methods (captain: own by default; crew: own captain only; no cross-captain for crew).
 */

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as sqlite from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import {
	HistoryIndex,
	historyPlugin,
	parseRef,
	parseTime,
	redact,
	rowsOfLine,
} from "../../src/daemon/history/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { readTranscript } from "../../src/pi-child/transcript.ts";
import { ErrorCode, type HelmError, type Thread } from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { captainThreadId, emptyUsage } from "../../src/store/store.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

let seq = 0;
function msg(role: string, content: unknown, extra: Record<string, unknown> = {}, ts = "2026-11-25T10:00:00.000Z") {
	seq++;
	return { type: "message", id: `e${seq}`, timestamp: ts, message: { role, content, ...extra } };
}
const text = (t: string) => [{ type: "text", text: t }];
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;

function sessionPath(home: string, captainId: string, threadId: string): string {
	return join(home, "captains", captainId, "sessions", `${threadId}.jsonl`);
}

function writeSession(home: string, captainId: string, threadId: string, entries: unknown[]): string {
	const path = sessionPath(home, captainId, threadId);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, line({ type: "session", id: `s-${threadId}`, timestamp: "2026-11-25T09:00:00.000Z" }));
	for (const e of entries) appendFileSync(path, line(e));
	return path;
}

describe("history rows", () => {
	it("turns messages, tool calls, results and summaries into rows", () => {
		const assistant = msg("assistant", [
			{ type: "thinking", thinking: "secret thoughts" },
			{ type: "text", text: "Let me look." },
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls src" } },
		]);
		const rows = rowsOfLine(JSON.stringify(assistant));
		assert.deepEqual(
			rows.map((r) => [r.kind, r.tool, r.body]),
			[
				["assistant", undefined, "Let me look."],
				["tool_call", "bash", 'bash {"command":"ls src"}'],
			],
		);
		const big = `${"a".repeat(3000)}MIDDLE${"z".repeat(3000)}`;
		const [result] = rowsOfLine(JSON.stringify(msg("toolResult", text(big), { toolName: "bash", isError: true })));
		assert.equal(result?.kind, "tool_result");
		assert.equal(result?.isError, true);
		assert.ok(!result?.body.includes("MIDDLE"), "the middle of a long result is cut");
		assert.ok(result?.body.endsWith("z".repeat(500)));
		const [summary] = rowsOfLine(
			JSON.stringify({
				type: "compaction",
				id: "c",
				timestamp: "t",
				summary: "Goal: x\n<helm-state>noise</helm-state>",
			}),
		);
		assert.equal(summary?.kind, "summary");
		assert.equal(summary?.body, "Goal: x");
		assert.deepEqual(rowsOfLine("{torn"), []);
		assert.deepEqual(rowsOfLine(JSON.stringify({ type: "model_change", id: "m" })), []);
	});

	it("redacts credential-shaped strings", () => {
		const out = redact(
			[
				"key sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
				"Authorization: Bearer abcdefghijklmnop.qrstuvwxyz",
				"ghp_abcdefghijklmnopqrstuvwxyz0123",
				"CLOUDFLARE_API_TOKEN=abcdef0123456789abcdef",
				'"client_secret": "s3cr3tvalue12345"',
				"-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
				"plain words stay, token count is 12",
			].join("\n"),
		);
		for (const secret of ["abcdefghijklmnopqrstuvwxyz", "abcdef0123456789abcdef", "s3cr3tvalue12345", "MIIE"])
			assert.ok(!out.includes(secret), `${secret} redacted in ${out}`);
		assert.match(out, /Bearer \[redacted\]/);
		assert.match(out, /CLOUDFLARE_API_TOKEN=\[redacted\]/);
		assert.match(out, /plain words stay, token count is 12/);
	});

	it("parses times and refs", () => {
		const now = Date.parse("2026-11-25T12:00:00.000Z");
		assert.equal(parseTime("2h", now), "2026-11-25T10:00:00.000Z");
		assert.equal(parseTime("7d", now), "2026-11-18T12:00:00.000Z");
		assert.equal(parseTime("2026-11-20T08:00:00Z", now), "2026-11-20T08:00:00.000Z");
		assert.throws(() => parseTime("yesterday"));
		assert.deepEqual(parseRef("helm-34:ab12"), { threadId: "helm-34", entryId: "ab12" });
		assert.throws(() => parseRef("helm-34"));
	});
});

describe("history index", () => {
	let home: string;
	let cleanup: () => void;
	let index: HistoryIndex;
	beforeEach(() => {
		({ home, cleanup } = tempHome());
		index = new HistoryIndex(sqlite, {
			path: join(home, "history.db"),
			captainsDir: join(home, "captains"),
			sliceBytes: 256,
		});
	});
	afterEach(() => {
		index.close();
		cleanup();
	});
	const search = (query: string, extra: Partial<Parameters<HistoryIndex["search"]>[0]> = {}) =>
		index.search({
			query,
			kinds: ["user", "assistant", "tool_call", "tool_result"],
			limit: 10,
			perThread: 0,
			...extra,
		});

	it("indexes incrementally, in slices, and re-reads rewritten files", () => {
		const path = writeSession(home, "a", "a-captain", [
			msg("user", "please set up the cloudflare oauth client"),
			msg("assistant", text("I will register the oauth client.")),
		]);
		writeSession(
			home,
			"a",
			"a-1",
			Array.from({ length: 20 }, (_, i) => msg("assistant", text(`step ${i} of the migration`))),
		);
		assert.equal(index.plan(), 2);
		let steps = 0;
		while (index.step()) steps++;
		assert.ok(steps > 5, `small slices take several steps (${steps})`);
		assert.equal(index.stats().rows, 22);
		assert.equal(search("oauth").total, 2);

		// append: only the new bytes
		appendFileSync(path, line(msg("user", "also wire the classifier")));
		assert.equal(index.plan(), 1);
		index.drain();
		assert.equal(index.stats().rows, 23);
		assert.equal(search("classifier").hits[0]?.threadId, "a-captain");

		// a torn last line waits for the rest
		appendFileSync(path, '{"type":"message","id":"half"');
		index.plan();
		index.drain();
		assert.equal(index.stats().rows, 23);

		// rewritten (smaller, different head): dropped and read again
		writeFileSync(path, line({ type: "session", id: "other" }) + line(msg("user", "brand new conversation")));
		index.plan();
		index.drain();
		assert.equal(search("oauth").total, 0);
		assert.equal(search("brand new").total, 1);
		assert.equal(index.stats().rows, 21);
	});

	it("ranks conversation above tool output, caps per thread, and filters", () => {
		writeSession(home, "a", "a-1", [
			msg("toolResult", text("wrangler deploy failed: wrangler deploy failed"), { toolName: "bash" }),
			msg("assistant", text("The wrangler deploy failed because of a missing route.")),
			msg("toolResult", text("wrangler again"), { toolName: "bash" }),
			msg("toolResult", text("wrangler once more"), { toolName: "bash" }),
		]);
		writeSession(home, "b", "b-1", [msg("user", "does wrangler work?", {}, "2026-12-01T00:00:00.000Z")]);
		index.plan();
		index.drain();
		const all = search("wrangler deploy");
		assert.equal(all.hits[0]?.kind, "assistant", "the assistant row outranks the tool result with the same words");
		assert.match(all.hits[0]?.snippet ?? "", /«wrangler»/);
		assert.equal(search("wrangler", { perThread: 2 }).hits.filter((h) => h.threadId === "a-1").length, 2);
		assert.deepEqual(
			search("wrangler", { captainIds: ["b"] }).hits.map((h) => h.threadId),
			["b-1"],
		);
		assert.equal(search("wrangler", { kinds: ["tool_result"] }).total, 3);
		assert.equal(search("wrangler", { since: "2026-11-30T00:00:00.000Z" }).total, 1);
		assert.equal(search("wrangler", { captainIds: [] }).total, 0);
		// newest first without a query
		assert.equal(search("").hits[0]?.threadId, "b-1");
		// a query FTS5 cannot parse is quoted and retried
		const odd = search("b-1:wrangler");
		assert.ok(odd.rewrittenQuery);
	});

	it("drops rows of deleted session files and rebuilds on reset", () => {
		const path = writeSession(home, "a", "a-1", [msg("user", "ephemeral words")]);
		index.plan();
		index.drain();
		assert.equal(search("ephemeral").total, 1);
		writeFileSync(path, "");
		// an emptied file reads as rewritten
		index.plan();
		index.drain();
		assert.equal(search("ephemeral").total, 0);
		writeSession(home, "a", "a-2", [msg("user", "kept words")]);
		index.reset();
		assert.equal(index.stats().rows, 0);
		index.plan();
		index.drain();
		assert.equal(search("kept").total, 1);
	});
});

describe("readTranscript around", () => {
	it("returns a window around an entry", () => {
		const { home, cleanup } = tempHome();
		try {
			const entries = Array.from({ length: 10 }, (_, i) => msg("user", `line ${i}`));
			const path = writeSession(home, "a", "a-1", entries);
			const target = entries[5]?.id ?? "";
			const read = readTranscript(path, { around: { entryId: target, before: 2, after: 1 } });
			assert.deepEqual(
				read.items.map((i) => i.text),
				["line 3", "line 4", "line 5", "line 6"],
			);
			assert.equal(read.moreBefore, true);
			assert.equal(read.moreAfter, true);
			assert.deepEqual(readTranscript(path, { around: { entryId: "nope", before: 1, after: 1 } }).items, []);
		} finally {
			cleanup();
		}
	});
});

describe("history methods", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];
	beforeEach(() => {
		({ home, cleanup } = tempHome());
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown();
		daemon = undefined;
		cleanup();
	});

	const setup: DaemonPlugin = (ctx) => {
		const m = { provider: "anthropic", id: "claude-haiku-4-5" };
		const now = new Date().toISOString();
		for (const id of ["alpha", "beta"]) {
			ctx.store.createCaptain({
				id,
				name: id,
				purpose: "p",
				model: m,
				crewModels: { coding: m, simple: m, trivial: m },
				threadId: captainThreadId(id),
				state: "active",
				createdAt: now,
				updatedAt: now,
			});
			for (const [threadId, role] of [
				[captainThreadId(id), "captain"],
				[`${id}-1`, "crew"],
			] as const) {
				const thread: Thread = {
					id: threadId,
					captainId: id,
					role,
					name: `${id} ${role}`,
					cwd: "/",
					model: m,
					thinking: "low",
					sessionFile: ctx.store.sessionFileFor(id, threadId),
					state: "idle",
					usage: emptyUsage(),
					createdAt: now,
					updatedAt: now,
				};
				ctx.store.saveThread(thread);
			}
		}
		return undefined;
	};

	async function start(): Promise<RunningDaemon> {
		for (const id of ["alpha", "beta"]) {
			writeSession(home, id, captainThreadId(id), [msg("user", `${id} user asked about the shared quokka plan`)]);
			writeSession(home, id, `${id}-1`, [
				msg("assistant", text(`${id} crew found the quokka bug, token=abcdef0123456789abcdef`)),
			]);
		}
		let ready: HistoryIndex | undefined;
		const d = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [setup, historyPlugin({ intervalMs: 0, onReady: (i) => (ready = i) })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		daemon = d;
		await waitFor(() => ready && ready.pending === 0 && ready.stats().rows >= 4);
		return d;
	}

	async function connect(d: RunningDaemon, role: "captain" | "crew" | "cli", threadId?: string) {
		const hello =
			role === "cli" ? { role } : { role, threadId: threadId ?? "", token: d.ctx.tokens.issue(threadId ?? "") };
		const client = await HelmClient.connect({ socketPath: d.paths.socket, hello });
		clients.push(client);
		return client;
	}

	it("scopes search and read by caller", async () => {
		const d = await start();
		const captain = await connect(d, "captain", captainThreadId("alpha"));
		const crew = await connect(d, "crew", "alpha-1");
		const cli = await connect(d, "cli");

		const own = await captain.request("history.search", { query: "quokka" });
		assert.deepEqual(new Set(own.hits.map((h) => h.captainId)), new Set(["alpha"]));
		assert.equal(own.hits.length, 2, "the captain sees its own thread and its crew");
		const other = await captain.request("history.search", { query: "quokka", captainId: "beta" });
		assert.deepEqual(new Set(other.hits.map((h) => h.captainId)), new Set(["beta"]));
		assert.equal((await captain.request("history.search", { query: "quokka", captainId: "all" })).hits.length, 4);

		const crewHits = await crew.request("history.search", { query: "quokka" });
		assert.deepEqual(new Set(crewHits.hits.map((h) => h.threadId)), new Set(["alpha-captain", "alpha-1"]));
		await assert.rejects(
			crew.request("history.search", { query: "quokka", captainId: "beta" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		await assert.rejects(
			crew.request("history.search", { query: "quokka", captainId: "all" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		const betaRef = other.hits[0]?.ref ?? "";
		await assert.rejects(
			crew.request("history.read", { ref: betaRef }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);

		assert.equal((await cli.request("history.search", { query: "quokka" })).hits.length, 4);

		// read around a hit, with secrets redacted
		const crewHit = own.hits.find((h) => h.threadId === "alpha-1");
		assert.ok(crewHit);
		assert.ok(!crewHit.snippet.includes("abcdef0123456789abcdef"), "snippets come from redacted rows");
		const read = await crew.request("history.read", { ref: crewHit.ref });
		assert.equal(read.threadId, "alpha-1");
		assert.match(read.items[0]?.text ?? "", /quokka bug, token=\[redacted\]/);

		const stats = await cli.request("history.stats", {});
		assert.equal(stats.rows, 4);
		await assert.rejects(captain.request("history.stats", {}), (e: HelmError) => e.code === ErrorCode.Forbidden);

		// calls are logged for later analysis
		const log = readFileSync(helmPaths(home).historyLog, "utf8").trim().split("\n");
		assert.ok(log.length >= 6);
		assert.equal(JSON.parse(log[0] ?? "{}").method, "search");
	});

	it("rejects bad params", async () => {
		const d = await start();
		const cli = await connect(d, "cli");
		await assert.rejects(
			cli.request("history.search", { query: "x", since: "whenever" }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			cli.request("history.search", { query: "x", kinds: ["nope" as "user"] }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			cli.request("history.read", { ref: "nothing" }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			cli.request("history.read", { ref: "alpha-1:missing" }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
	});
});
