/**
 * The history index (docs/design/history.md "The index"): one SQLite database with an FTS5
 * table over every agent's and thread's session file. It is a derived cache: deleting the
 * file rebuilds it from the sessions.
 *
 * Indexing is incremental with a byte cursor per session file, like the usage ledger: a pass
 * finds the files that grew, and `step()` reads at most `sliceBytes` of one file in one
 * transaction, so a backfill runs in slices between which helmd answers its socket. A file
 * that shrank or whose first line changed (Pi rewrote it) is dropped and read again from 0.
 */

import { closeSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { HistoryKind } from "../../protocol/history.ts";
import { type HistoryRow, rowsOfLine } from "./extract.ts";

/** Bump (here and in the `PRAGMA user_version` of `open()`) when rows or the schema change: the index is rebuilt. */
const SCHEMA_VERSION = 2;
const HEAD_BYTES = 256;

/** Rank multipliers by kind: tool output is most of the text, and rarely what an agent looks for. */
export const KIND_WEIGHTS: Readonly<Record<HistoryKind, number>> = {
	user: 1,
	assistant: 1,
	summary: 1,
	tool_call: 0.6,
	tool_result: 0.3,
};

/** Rows from `StatementSync.all()`. */
function rowsOf<T>(rows: unknown[]): T[] {
	// SAFETY: callers name the columns their static SELECT returns; node:sqlite returns them as plain objects.
	return rows as T[];
}

function countOf(row: unknown): number {
	return (row as { n?: number } | undefined)?.n ?? 0;
}

export interface SessionSource {
	path: string;
	agentId: string;
	threadId: string;
}

export interface IndexQuery {
	/** FTS5 query; empty: newest first. */
	query: string;
	/** Undefined: every agent. */
	agentIds?: string[];
	threadId?: string;
	kinds: HistoryKind[];
	since?: string;
	until?: string;
	limit: number;
	perThread: number;
	now?: number;
}

export interface IndexHit {
	agentId: string;
	threadId: string;
	entryId: string;
	ts: string;
	kind: HistoryKind;
	tool?: string;
	isError?: boolean;
	snippet: string;
}

export interface IndexResult {
	hits: IndexHit[];
	total: number;
	rewrittenQuery?: string;
}

interface SourceRow {
	id: number;
	path: string;
	offset: number;
	head: string;
}

type Sqlite = typeof import("node:sqlite");

function readBytes(path: string, from: number, length: number): Buffer {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const n = readSync(fd, buf, read, length - read, from + read);
			if (n === 0) break;
			read += n;
		}
		return buf.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

function sizeOf(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}

/** Every Helm thread session: `agents/<id>/sessions/<thread>.jsonl`. Never the user's other Pi sessions. */
export function discoverSessions(agentsDir: string): SessionSource[] {
	const found: SessionSource[] = [];
	let agents: string[] = [];
	try {
		agents = readdirSync(agentsDir);
	} catch {
		return found;
	}
	for (const agentId of agents) {
		let names: string[] = [];
		try {
			names = readdirSync(join(agentsDir, agentId, "sessions"));
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			found.push({ path: join(agentsDir, agentId, "sessions", name), agentId, threadId: name.slice(0, -6) });
		}
	}
	return found;
}

/** Quote every word, so text FTS5 cannot parse (`helm-34`, `a:b`, a stray quote) still searches. */
export function quoteTerms(query: string): string {
	return query
		.split(/\s+/)
		.filter((t) => t.length > 0)
		.map((t) => `"${t.replaceAll('"', '""')}"`)
		.join(" ");
}

export class HistoryIndex {
	private db: DatabaseSync;
	private readonly path: string;
	private readonly agentsDir: string;
	private readonly sliceBytes: number;
	private readonly sqlite: Sqlite;
	private queue: SessionSource[] = [];
	private stmts!: {
		source: StatementSync;
		insertSource: StatementSync;
		updateSource: StatementSync;
		deleteSource: StatementSync;
		deleteRows: StatementSync;
		insertRow: StatementSync;
		allSources: StatementSync;
		countNewest: StatementSync;
		newest: StatementSync;
		countRanked: StatementSync;
		ranked: StatementSync;
	};

	constructor(sqlite: Sqlite, options: { path: string; agentsDir: string; sliceBytes?: number }) {
		this.sqlite = sqlite;
		this.path = options.path;
		this.agentsDir = options.agentsDir;
		this.sliceBytes = options.sliceBytes ?? 2 * 1024 * 1024;
		this.db = this.open();
	}

	private open(): DatabaseSync {
		let db: DatabaseSync;
		try {
			db = new this.sqlite.DatabaseSync(this.path);
			db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
			const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
			if (version !== SCHEMA_VERSION && version !== 0) throw new Error("old schema");
		} catch {
			// corrupt or from an older Helm: it is a cache, start over
			this.removeFiles();
			db = new this.sqlite.DatabaseSync(this.path);
			db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
		}
		db.exec(`
			CREATE TABLE IF NOT EXISTS sources (
				id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, agent TEXT NOT NULL, thread TEXT NOT NULL,
				offset INTEGER NOT NULL, head TEXT NOT NULL, indexed_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS entries (
				rowid INTEGER PRIMARY KEY, source INTEGER NOT NULL, agent TEXT NOT NULL, thread TEXT NOT NULL,
				entry_id TEXT NOT NULL, ts TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT, is_error INTEGER,
				body TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS entries_scope ON entries(agent, thread, ts);
			CREATE INDEX IF NOT EXISTS entries_source ON entries(source);
			CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
				body, content='entries', content_rowid='rowid', tokenize='porter unicode61 remove_diacritics 2'
			);
			CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
				INSERT INTO entries_fts(rowid, body) VALUES (new.rowid, new.body);
			END;
			CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
				INSERT INTO entries_fts(entries_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
			END;
			PRAGMA user_version = 2;
		`);
		this.db = db;
		this.stmts = {
			source: db.prepare("SELECT id, path, offset, head FROM sources WHERE path = ?"),
			insertSource: db.prepare(
				"INSERT INTO sources (path, agent, thread, offset, head, indexed_at) VALUES (?, ?, ?, 0, ?, ?) RETURNING id",
			),
			updateSource: db.prepare("UPDATE sources SET offset = ?, head = ?, indexed_at = ? WHERE id = ?"),
			deleteSource: db.prepare("DELETE FROM sources WHERE id = ?"),
			deleteRows: db.prepare("DELETE FROM entries WHERE source = ?"),
			insertRow: db.prepare(
				"INSERT INTO entries (source, agent, thread, entry_id, ts, kind, tool, is_error, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			),
			allSources: db.prepare("SELECT id, path FROM sources"),
			countNewest: db.prepare(
				"SELECT count(*) AS n FROM entries e WHERE ($agents IS NULL OR e.agent IN (SELECT value FROM json_each($agents))) AND ($thread IS NULL OR e.thread = $thread) AND ($kinds IS NULL OR e.kind IN (SELECT value FROM json_each($kinds))) AND ($since IS NULL OR e.ts >= $since) AND ($until IS NULL OR e.ts < $until)",
			),
			newest: db.prepare(
				"SELECT e.agent, e.thread, e.entry_id, e.ts, e.kind, e.tool, e.is_error, substr(e.body, 1, 240) AS snip FROM entries e WHERE ($agents IS NULL OR e.agent IN (SELECT value FROM json_each($agents))) AND ($thread IS NULL OR e.thread = $thread) AND ($kinds IS NULL OR e.kind IN (SELECT value FROM json_each($kinds))) AND ($since IS NULL OR e.ts >= $since) AND ($until IS NULL OR e.ts < $until) ORDER BY e.ts DESC, e.rowid DESC LIMIT $limit",
			),
			countRanked: db.prepare(
				"SELECT count(*) AS n FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid WHERE entries_fts MATCH $match AND ($agents IS NULL OR e.agent IN (SELECT value FROM json_each($agents))) AND ($thread IS NULL OR e.thread = $thread) AND ($kinds IS NULL OR e.kind IN (SELECT value FROM json_each($kinds))) AND ($since IS NULL OR e.ts >= $since) AND ($until IS NULL OR e.ts < $until)",
			),
			// The kind weights are KIND_WEIGHTS (tool_call 0.6, tool_result 0.3, the rest 1).
			ranked: db.prepare(
				"SELECT e.agent, e.thread, e.entry_id, e.ts, e.kind, e.tool, e.is_error, snippet(entries_fts, 0, '«', '»', '…', 24) AS snip, bm25(entries_fts) * (CASE e.kind WHEN 'tool_call' THEN 0.6 WHEN 'tool_result' THEN 0.3 ELSE 1.0 END) AS score FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid WHERE entries_fts MATCH $match AND ($agents IS NULL OR e.agent IN (SELECT value FROM json_each($agents))) AND ($thread IS NULL OR e.thread = $thread) AND ($kinds IS NULL OR e.kind IN (SELECT value FROM json_each($kinds))) AND ($since IS NULL OR e.ts >= $since) AND ($until IS NULL OR e.ts < $until) ORDER BY score LIMIT $limit",
			),
		};
		return db;
	}

	private removeFiles(): void {
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${this.path}${suffix}`, { force: true });
	}

	/** Drop everything and index again from scratch (`helm history rebuild`). */
	reset(): void {
		this.db.close();
		this.removeFiles();
		this.queue = [];
		this.open();
	}

	/**
	 * Drop every row and cursor of one agent (and its queued files), so the next pass reads its
	 * session files from the start: after they arrived from another machine (handover acquire),
	 * where a cursor of an older copy would point into a different file.
	 */
	forgetAgent(agentId: string): void {
		this.queue = this.queue.filter((s) => s.agentId !== agentId);
		this.transaction(() => {
			this.db.prepare("DELETE FROM entries WHERE agent = ?").run(agentId);
			this.db.prepare("DELETE FROM sources WHERE agent = ?").run(agentId);
		});
	}

	close(): void {
		if (this.db.isOpen) this.db.close();
	}

	/** Session files waiting to be (re)read. */
	get pending(): number {
		return this.queue.length;
	}

	/**
	 * Start a pass: queue every session file that has bytes past its cursor, and drop the rows of
	 * files that are gone. Returns the queue length.
	 */
	plan(): number {
		const found = discoverSessions(this.agentsDir);
		const present = new Set(found.map((s) => s.path));
		for (const row of rowsOf<{ id: number; path: string }>(this.stmts.allSources.all())) {
			if (present.has(row.path)) continue;
			this.transaction(() => {
				this.stmts.deleteRows.run(row.id);
				this.stmts.deleteSource.run(row.id);
			});
		}
		const queued = new Set(this.queue.map((s) => s.path));
		for (const source of found) {
			if (queued.has(source.path)) continue;
			const size = sizeOf(source.path);
			if (size === undefined) continue;
			const known = this.stmts.source.get(source.path) as SourceRow | undefined;
			if (known && known.offset === size) continue;
			this.queue.push(source);
		}
		return this.queue.length;
	}

	/**
	 * Index one slice of the first queued file. Returns whether work is left. Synchronous:
	 * callers yield between steps.
	 */
	step(): boolean {
		const source = this.queue[0];
		if (!source) return false;
		if (this.indexSlice(source)) this.queue.shift();
		return this.queue.length > 0;
	}

	/** Run steps until the queue is empty or `maxSteps` ran. Returns whether work is left. */
	drain(maxSteps = Number.POSITIVE_INFINITY): boolean {
		let steps = 0;
		while (steps < maxSteps && this.step()) steps++;
		return this.queue.length > 0;
	}

	/** Returns true when the file is done (for now). */
	private indexSlice(source: SessionSource): boolean {
		const size = sizeOf(source.path);
		if (size === undefined) return true;
		const head = size > 0 ? readBytes(source.path, 0, Math.min(HEAD_BYTES, size)).toString("latin1") : "";
		let known = this.stmts.source.get(source.path) as SourceRow | undefined;
		const now = new Date().toISOString();
		if (known && (size < known.offset || (known.offset > 0 && !head.startsWith(known.head)))) {
			// rewritten: read it again
			const id = known.id;
			this.transaction(() => {
				this.stmts.deleteRows.run(id);
				this.stmts.updateSource.run(0, "", now, id);
			});
			known = { ...known, offset: 0, head: "" };
		}
		if (!known) {
			const inserted = this.stmts.insertSource.get(source.path, source.agentId, source.threadId, "", now) as {
				id: number;
			};
			known = { id: inserted.id, path: source.path, offset: 0, head: "" };
		}
		const from = known.offset;
		if (from >= size) return true;
		let chunk = readBytes(source.path, from, Math.min(this.sliceBytes, size - from));
		let end = chunk.lastIndexOf(0x0a);
		if (end < 0 && from + chunk.length < size) {
			// one line longer than a slice (an image): read through its end
			chunk = readBytes(source.path, from, size - from);
			end = chunk.lastIndexOf(0x0a);
		}
		if (end < 0) return true; // a torn last line: wait for the rest
		const text = chunk.subarray(0, end).toString("utf8");
		const next = from + end + 1;
		const id = known.id;
		const keepHead = head.slice(0, Math.min(head.length, next));
		this.transaction(() => {
			for (const line of text.split("\n")) {
				if (!line) continue;
				for (const row of rowsOfLine(line)) this.insert(id, source, row);
			}
			this.stmts.updateSource.run(next, keepHead, now, id);
		});
		return next >= size;
	}

	private insert(sourceId: number, source: SessionSource, row: HistoryRow): void {
		this.stmts.insertRow.run(
			sourceId,
			source.agentId,
			source.threadId,
			row.entryId,
			row.ts,
			row.kind,
			row.tool ?? null,
			row.isError ? 1 : null,
			row.body,
		);
	}

	private transaction(fn: () => void): void {
		this.db.exec("BEGIN");
		try {
			fn();
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	search(q: IndexQuery): IndexResult {
		if (q.agentIds && q.agentIds.length === 0) return { hits: [], total: 0 };
		// Every filter is a bound parameter; NULL switches it off.
		const filters: Record<string, SQLInputValue> = {
			agents: q.agentIds ? JSON.stringify(q.agentIds) : null,
			thread: q.threadId ?? null,
			kinds: q.kinds.length > 0 ? JSON.stringify(q.kinds) : null,
			since: q.since ?? null,
			until: q.until ?? null,
		};
		const limit = Math.max(q.limit * 20, 200);
		const query = q.query.trim();
		if (!query) {
			const total = countOf(this.stmts.countNewest.get(filters));
			const rows = rowsOf<RawHit>(this.stmts.newest.all({ ...filters, limit }));
			return { hits: capPerThread(rows, q.limit, q.perThread).map(toHit), total };
		}
		try {
			return this.ranked(query, filters, limit, q);
		} catch (error) {
			const quoted = quoteTerms(query);
			if (quoted === query) throw error;
			return { ...this.ranked(quoted, filters, limit, q), rewrittenQuery: quoted };
		}
	}

	private ranked(match: string, filters: Record<string, SQLInputValue>, limit: number, q: IndexQuery): IndexResult {
		const total = countOf(this.stmts.countRanked.get({ ...filters, match }));
		const rows = rowsOf<RawHit>(this.stmts.ranked.all({ ...filters, match, limit }));
		// A small boost for recent rows breaks near-ties (scores are negative: lower is better).
		const now = q.now ?? Date.now();
		for (const row of rows) {
			const ageDays = Math.max(0, (now - Date.parse(row.ts || "1970-01-01")) / 86_400_000);
			row.score = (row.score ?? 0) * (1 + 0.15 * Math.exp(-ageDays / 14));
		}
		rows.sort((a, b) => (a.score ?? 0) - (b.score ?? 0));
		return { hits: capPerThread(rows, q.limit, q.perThread).map(toHit), total };
	}

	stats(): { rows: number; sources: number; bytes: number; byAgent: Array<{ agentId: string; rows: number }> } {
		const rows = (this.db.prepare("SELECT count(*) AS n FROM entries").get() as { n: number }).n;
		const sources = (this.db.prepare("SELECT count(*) AS n FROM sources").get() as { n: number }).n;
		const byAgent = rowsOf<{ agent: string; n: number }>(
			this.db.prepare("SELECT agent, count(*) AS n FROM entries GROUP BY agent ORDER BY n DESC").all(),
		).map((r) => ({ agentId: r.agent, rows: r.n }));
		let bytes = 0;
		for (const suffix of ["", "-wal"]) bytes += sizeOf(`${this.path}${suffix}`) ?? 0;
		return { rows, sources, bytes, byAgent };
	}

	/** The agent and thread a session file of `threadId` was indexed under (for refs whose thread record is gone). */
	sourceOf(threadId: string): { agentId: string; path: string } | undefined {
		const row = this.db.prepare("SELECT agent, path FROM sources WHERE thread = ? LIMIT 1").get(threadId) as
			| { agent: string; path: string }
			| undefined;
		return row ? { agentId: row.agent, path: row.path } : undefined;
	}
}

interface RawHit {
	agent: string;
	thread: string;
	entry_id: string;
	ts: string;
	kind: string;
	tool: string | null;
	is_error: number | null;
	snip: string;
	score?: number;
}

function capPerThread(rows: RawHit[], limit: number, perThread: number): RawHit[] {
	const out: RawHit[] = [];
	const counts = new Map<string, number>();
	for (const row of rows) {
		const key = `${row.agent}/${row.thread}`;
		const n = counts.get(key) ?? 0;
		if (perThread > 0 && n >= perThread) continue;
		counts.set(key, n + 1);
		out.push(row);
		if (out.length >= limit) break;
	}
	return out;
}

function toHit(row: RawHit): IndexHit {
	const hit: IndexHit = {
		agentId: row.agent,
		threadId: row.thread,
		entryId: row.entry_id,
		ts: row.ts,
		kind: row.kind as HistoryKind,
		snippet: row.snip.replace(/\s+/g, " ").trim(),
	};
	if (row.tool) hit.tool = row.tool;
	if (row.is_error) hit.isError = true;
	return hit;
}
