/**
 * The usage ledger, `$HELM_HOME/usage.jsonl`: durable spend rows, written only by helmd.
 *
 * Sources are JSONL files helmd reads from where it last stopped: every thread's Pi session
 * (`agents/<id>/sessions/<thread>.jsonl`), the recent-work summary calls
 * (`agents/<id>/work/sessions/*.jsonl`, role `summary`), Orchestrator's sessions (`dispatch/sessions/*.jsonl`) and
 * `routing.jsonl` (classifier calls). Each read of a source that grew appends one ledger line:
 *
 *     {"src":"agents/board/sessions/board-3.jsonl","to":51234,"lt":"…","lm":"anthropic/…","seen":[…],
 *      "c":"board","t":"board-3","r":"thread","rows":[["2026-11-25T17","anthropic/claude-opus-5-5","turn",3,in,out,cacheRead,cacheWrite,usd,"subscription"]]}
 *
 * `to` is the byte offset read up to (whole lines only); the newest line per source is its
 * cursor. A line is written in one append, so a crash loses at most the read it described (read
 * again on the next start), never counts it twice. The first read of a source starts at 0: that
 * is the backfill of everything recorded before the ledger existed. A source that shrank was
 * rewritten (Pi migrating a session, `routing.jsonl` compacting): it is read again from the start
 * and only entries newer than the last counted one (`lt`) count. Rows survive their source: an
 * archived or deleted thread, a rotated log.
 *
 * The tenth tuple field is the row's billing mode (`billing.ts`), from the credential the provider
 * had in the profile's auth.json when the row was recorded; rows written before it existed get
 * the current one when read. The eleventh is the profile whose login the calls ran on, from
 * `LedgerOptions.profile` when the row was recorded (null billing before it when untagged); rows
 * without it count under their agent's profile now.
 *
 * Every row stays in memory, merged by source, hour, model, kind and billing. When the file passes
 * `compactBytes` it is rewritten with one line per source.
 */

import { appendFileSync, closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { USAGE_BILLING, type UsageBilling } from "../../protocol/usage.ts";
import { isNotFound, writeFileAtomic } from "../../store/fs.ts";
import { LEGACY_AGENTS_DIR, LegacyIds } from "../../store/migrate-agents.ts";

/** Legacy roles in ledger lines from before the agents rename (and the bridge → dispatch rename). */
const LEGACY_ROLES: Readonly<Record<string, SessionRole>> = { captain: "agent", crew: "thread", bridge: "dispatch" };

import type { HelmPaths } from "../../store/paths.ts";
import { archivePath } from "../../store/rotate.ts";
import { isAgentThreadId } from "../../store/store.ts";
import {
	parseLines,
	type RowKind,
	RowSet,
	routingRows,
	type ScanState,
	type SessionRole,
	sessionRows,
	timeOf,
	type UsageRow,
} from "./scan.ts";

/** Rewrite the ledger with one line per source when it passes this size. */
export const LEDGER_COMPACT_BYTES = 4 * 1024 * 1024;

/** Who a source's usage belongs to. */
export interface SourceOwner {
	role: SessionRole;
	agentId?: string;
	threadId?: string;
}

/** A source and everything counted from it. */
export interface SourceRecord extends SourceOwner {
	/** Path relative to `HELM_HOME`. */
	src: string;
	offset: number;
	state: ScanState;
	rows: RowSet;
}

/** A ledger row with its owner, as summaries read them. */
export interface OwnedRow extends UsageRow, SourceOwner {}

type RowTuple =
	| [string, string, RowKind, number, number, number, number, number, number]
	| [string, string, RowKind, number, number, number, number, number, number, UsageBilling]
	| [string, string, RowKind, number, number, number, number, number, number, UsageBilling | null, string];

interface LedgerLine {
	src: string;
	to: number;
	lt?: string;
	lm?: string;
	seen?: string[];
	r: SessionRole;
	c?: string;
	t?: string;
	rows: RowTuple[];
}

function toTuple(r: UsageRow): RowTuple {
	const base: [string, string, RowKind, number, number, number, number, number, number] = [
		r.hour,
		r.model,
		r.kind,
		r.calls,
		r.inputTokens,
		r.outputTokens,
		r.cacheReadTokens,
		r.cacheWriteTokens,
		Math.round(r.costUsd * 1e8) / 1e8,
	];
	if (r.profile !== undefined) return [...base, r.billing ?? null, r.profile];
	if (r.billing !== undefined) return [...base, r.billing];
	return base;
}

function fromTuple(t: unknown): UsageRow | undefined {
	if (!Array.isArray(t) || t.length < 9 || typeof t[0] !== "string" || typeof t[1] !== "string") return undefined;
	const kind = t[2];
	if (kind !== "turn" && kind !== "compaction" && kind !== "classifier") return undefined;
	const n = (i: number): number => (typeof t[i] === "number" && Number.isFinite(t[i]) ? t[i] : 0);
	const row: UsageRow = {
		hour: t[0],
		model: t[1],
		kind,
		calls: n(3),
		inputTokens: n(4),
		outputTokens: n(5),
		cacheReadTokens: n(6),
		cacheWriteTokens: n(7),
		costUsd: n(8),
	};
	if ((USAGE_BILLING as readonly unknown[]).includes(t[9])) row.billing = t[9] as UsageBilling;
	if (typeof t[10] === "string" && t[10] !== "") row.profile = t[10];
	return row;
}

function fileSizeOrUndefined(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
}

/** Bytes [from, to) of a file. */
function readRange(path: string, from: number, to: number): Buffer {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(to - from);
		let read = 0;
		while (read < buf.length) {
			const n = readSync(fd, buf, read, buf.length - read, from + read);
			if (n === 0) break;
			read += n;
		}
		return buf.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

function listJsonl(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => join(dir, name));
	} catch (error) {
		if (isNotFound(error)) return [];
		throw error;
	}
}

export interface LedgerOptions {
	/** Role of a thread id (agent or threads), from the store. Default: `-agent` (or `-agent`) suffix → agent. */
	threadRole?: (agentId: string, threadId: string) => "agent" | "thread" | undefined;
	/**
	 * Billing mode of a call of `model` by a source of `agentId` (none: Orchestrator, the router):
	 * tags new rows, and rows recorded before the tag when they are read. Default: untagged.
	 */
	billing?: (agentId: string | undefined, model: string, profileId?: string) => UsageBilling;
	/**
	 * The profile whose login a source's new calls ran on (the Pi that wrote them): tags new rows,
	 * and billing is then read from that profile's auth.json. Default: untagged.
	 */
	profile?: (owner: SourceOwner) => string;
	compactBytes?: number;
	log?: (message: string) => void;
}

export class UsageLedger {
	readonly path: string;
	private readonly paths: HelmPaths;
	private readonly sources = new Map<string, SourceRecord>();
	private readonly options: LedgerOptions;
	private needsNewline = false;
	private size = 0;
	private legacy: LegacyIds | undefined;

	constructor(paths: HelmPaths, options: LedgerOptions = {}) {
		this.paths = paths;
		this.path = paths.usage;
		this.options = options;
		this.load();
	}

	/** Every source and its rows (read-only use). */
	records(): Iterable<SourceRecord> {
		return this.sources.values();
	}

	/** Every row with its owner. */
	*rows(): Generator<OwnedRow> {
		for (const s of this.sources.values()) {
			const owner: SourceOwner = { role: s.role };
			if (s.agentId !== undefined) owner.agentId = s.agentId;
			if (s.threadId !== undefined) owner.threadId = s.threadId;
			for (const row of s.rows.rows()) {
				const billing = row.billing ?? this.options.billing?.(s.agentId, row.model, row.profile);
				yield billing === undefined ? { ...row, ...owner } : { ...row, ...owner, billing };
			}
		}
	}

	private load(): void {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch (error) {
			if (isNotFound(error)) return;
			throw error;
		}
		this.size = Buffer.byteLength(text);
		this.needsNewline = text.length > 0 && !text.endsWith("\n");
		for (const raw of parseLines(text)) this.apply(raw as LedgerLine);
		if (this.size > (this.options.compactBytes ?? LEDGER_COMPACT_BYTES)) this.compact();
	}

	private apply(line: LedgerLine): void {
		if (!line || typeof line.src !== "string" || typeof line.to !== "number") return;
		// Lines from before the agents rename: `captains/<id>/…` sources, `<id>-captain` threads, role
		// `captain`/`crew` (LEGACY_ROLES). The files moved with their bytes intact, so the cursor carries over to the new path.
		if (line.src.startsWith(`${LEGACY_AGENTS_DIR}/`)) {
			this.legacy ??= new LegacyIds(this.paths.home);
			line.src = this.legacy.relativePath(line.src);
			if (typeof line.t === "string") line.t = this.legacy.threadId(line.t);
		}
		const legacyRole = typeof line.r === "string" ? LEGACY_ROLES[line.r as string] : undefined;
		if (legacyRole) line.r = legacyRole;
		let s = this.sources.get(line.src);
		if (!s) {
			const role = line.r ?? "thread";
			s = { src: line.src, role, offset: 0, state: { seen: [] }, rows: new RowSet() };
			if (typeof line.c === "string") s.agentId = line.c;
			if (typeof line.t === "string") s.threadId = line.t;
			this.sources.set(line.src, s);
		}
		s.offset = line.to;
		s.state = { seen: Array.isArray(line.seen) ? line.seen.filter((x) => typeof x === "string") : [] };
		if (typeof line.lt === "string") s.state.lastTime = line.lt;
		if (typeof line.lm === "string") s.state.lastModel = line.lm;
		for (const t of Array.isArray(line.rows) ? line.rows : []) {
			const row = fromTuple(t);
			if (row) s.rows.add(row);
		}
	}

	private lineOf(s: SourceRecord, rows: UsageRow[]): LedgerLine {
		const line: LedgerLine = { src: s.src, to: s.offset, r: s.role, rows: rows.map(toTuple) };
		if (s.state.lastTime !== undefined) line.lt = s.state.lastTime;
		if (s.state.lastModel !== undefined) line.lm = s.state.lastModel;
		if (s.state.seen.length > 0) line.seen = s.state.seen;
		if (s.agentId !== undefined) line.c = s.agentId;
		if (s.threadId !== undefined) line.t = s.threadId;
		return line;
	}

	private append(line: LedgerLine): void {
		const text = `${this.needsNewline ? "\n" : ""}${JSON.stringify(line)}\n`;
		appendFileSync(this.path, text, { mode: 0o600 });
		this.needsNewline = false;
		this.size += Buffer.byteLength(text);
	}

	/** Rewrite the file with one line per source (its merged rows and cursor). */
	compact(): void {
		const lines = [...this.sources.values()].map((s) => JSON.stringify(this.lineOf(s, s.rows.rows())));
		const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
		writeFileAtomic(this.path, text, { mode: 0o600 });
		this.size = Buffer.byteLength(text);
		this.needsNewline = false;
	}

	/** The sources that exist now: thread sessions, summary calls, Orchestrator sessions, the routing log. */
	private discover(): Array<{ path: string; owner: SourceOwner; routing?: boolean }> {
		const found: Array<{ path: string; owner: SourceOwner; routing?: boolean }> = [];
		let agents: string[] = [];
		try {
			agents = readdirSync(this.paths.agentsDir);
		} catch (error) {
			if (!isNotFound(error)) throw error;
		}
		for (const agentId of agents) {
			for (const path of listJsonl(join(this.paths.agentsDir, agentId, "sessions"))) {
				const threadId = path.slice(path.lastIndexOf("/") + 1, -".jsonl".length);
				const role =
					this.options.threadRole?.(agentId, threadId) ?? (isAgentThreadId(threadId, agentId) ? "agent" : "thread");
				found.push({ path, owner: { role, agentId, threadId } });
			}
			for (const path of listJsonl(join(this.paths.agentsDir, agentId, "work", "sessions")))
				found.push({ path, owner: { role: "summary", agentId } });
		}
		for (const path of listJsonl(this.paths.dispatchSessions)) found.push({ path, owner: { role: "dispatch" } });
		for (const path of listJsonl(this.paths.activitySessions)) found.push({ path, owner: { role: "activity" } });
		found.push({ path: this.paths.routing, owner: { role: "dispatch" }, routing: true });
		return found;
	}

	/**
	 * Read what every source added since the last scan and record it. Returns the number of
	 * sources that had something new. Synchronous: helmd's other writes wait for it, and a scan
	 * after the first reads only the new bytes.
	 */
	scan(): number {
		let changed = 0;
		for (const { path, owner, routing } of this.discover()) {
			try {
				if (this.scanSource(path, owner, routing === true)) changed++;
			} catch (error) {
				this.options.log?.(`usage: could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (this.size > (this.options.compactBytes ?? LEDGER_COMPACT_BYTES)) this.compact();
		return changed;
	}

	/** New rows of a source tagged with the profile that wrote them and their billing mode. */
	private tag(rows: RowSet, s: SourceRecord): RowSet {
		const profile = this.options.profile?.(s);
		const billing = this.options.billing;
		if (!billing && profile === undefined) return rows;
		const tagged = new RowSet();
		for (const row of rows.rows()) {
			const out: UsageRow = { ...row };
			if (profile !== undefined) out.profile = profile;
			if (billing) out.billing = billing(s.agentId, row.model, profile);
			tagged.add(out);
		}
		return tagged;
	}

	private scanSource(path: string, owner: SourceOwner, routing: boolean): boolean {
		const size = fileSizeOrUndefined(path);
		if (size === undefined) return false;
		const src = relative(this.paths.home, path);
		let s = this.sources.get(src);
		if (s && s.offset === size) return false;
		const fresh = !s;
		if (!s) {
			s = { src, ...owner, offset: 0, state: { seen: [] }, rows: new RowSet() };
		} else if (s.role !== owner.role && owner.role !== "dispatch") {
			s.role = owner.role; // a thread record that appeared after its session was first read
		}
		const rewritten = !fresh && size < s.offset;
		const after = rewritten ? timeOf(s.state.lastTime) : undefined;
		const from = rewritten ? 0 : s.offset;
		const buf = readRange(path, from, size);
		const end = buf.lastIndexOf(0x0a) + 1;
		if (end === 0 && !rewritten) return false; // no whole line yet
		let text = buf.subarray(0, end).toString("utf8");
		// The routing log's older lines move to routing.1.jsonl when it compacts: read those too
		// the first time and after a compaction (counting only what is newer than the cursor).
		if (routing && (fresh || rewritten)) {
			try {
				text = `${readFileSync(archivePath(path), "utf8")}\n${text}`;
			} catch (error) {
				if (!isNotFound(error)) throw error;
			}
		}
		const state: ScanState = { ...s.state, seen: [...s.state.seen] };
		const read = routing ? routingRows(parseLines(text), state, after) : sessionRows(parseLines(text), state, after);
		s.state = state;
		s.offset = from + end;
		const rows = this.tag(read, s);
		for (const row of rows.rows()) s.rows.add(row);
		this.sources.set(src, s);
		this.append(this.lineOf(s, rows.rows()));
		if (rewritten)
			this.options.log?.(`usage: ${src} was rewritten; read it again past ${s.state.lastTime ?? "its start"}`);
		return true;
	}
}
