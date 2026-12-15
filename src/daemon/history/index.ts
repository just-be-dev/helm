/**
 * helmd plugin: searchable history (docs/design/history.md). Keeps `$HELM_HOME/history.db`, a
 * full-text index of every agent's and thread's session file, and answers
 * `history.search`, `history.read`, `history.stats` and `history.rebuild`.
 *
 * Indexing runs a few seconds after a turn settles, every few minutes, and as a backfill at
 * start. It reads in slices (`setImmediate` between them), because `node:sqlite` is synchronous
 * and helmd must keep answering its socket. Each search and read is logged to
 * `history-calls.jsonl`, to see how agents use them.
 */

import { appendFileSync } from "node:fs";
import { readTranscript } from "../../pi-child/transcript.ts";
import { forbidden, invalidParams, notFound } from "../../protocol/errors.ts";
import {
	HISTORY_KINDS,
	type HistoryHit,
	type HistoryKind,
	type HistoryReadResult,
	type HistorySearchParams,
	type HistorySearchResult,
	type HistoryStatsResult,
	isHistoryKind,
} from "../../protocol/history.ts";
import type { ConnectionInfo, DaemonContext, DaemonPlugin } from "../context.ts";
import { redact } from "./extract.ts";
import { HistoryIndex } from "./index-db.ts";

export { redact, rowsOfLine } from "./extract.ts";
export { HistoryIndex, KIND_WEIGHTS, quoteTerms } from "./index-db.ts";

/** What other plugins may ask of the history index (handover acquire). */
export interface HistoryHandle {
	/** Forget one agent's rows and index its session files again from the start (in the background). */
	rebuildAgent(agentId: string): void;
}

const handles = new WeakMap<DaemonContext, HistoryHandle>();

/** The history index of a running helmd; undefined when the plugin is not loaded or is off. */
export function historyOf(ctx: DaemonContext): HistoryHandle | undefined {
	return handles.get(ctx);
}

export interface HistoryPluginOptions {
	/** Index this long after a turn settles. Default 3 s. */
	settleDelayMs?: number;
	/** Index at least this often. Default 5 minutes; 0 turns it off. */
	intervalMs?: number;
	/** Bytes of one session file read per slice. Default 2 MB. */
	sliceBytes?: number;
	/** Receives the index (tests). */
	onReady?: (index: HistoryIndex) => void;
}

const DEFAULT_KINDS: HistoryKind[] = HISTORY_KINDS.filter((k) => k !== "summary");

/** ISO time, a day (`2026-11-29`, local midnight), or a duration back from now (`90m`, `24h`, `7d`, `2w`). */
export function parseTime(value: string, now = Date.now()): string {
	const v = value.trim();
	const ago = /^(\d+)\s*(m|h|d|w)$/i.exec(v);
	if (ago) {
		const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[ago[2]!.toLowerCase() as "m"];
		return new Date(now - Number(ago[1]) * unit).toISOString();
	}
	const time = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00`) : Date.parse(v);
	if (Number.isNaN(time)) throw invalidParams(`not a time: ${value} (use ISO, 2026-11-29, or 7d / 24h / 90m)`);
	return new Date(time).toISOString();
}

/** `<threadId>:<entryId>`; thread ids contain `-`, entry ids do not contain `:`. */
export function parseRef(ref: unknown): { threadId: string; entryId: string } {
	if (typeof ref !== "string") throw invalidParams("ref must be a string like helm-34:3f9a1c0e");
	const at = ref.lastIndexOf(":");
	if (at <= 0 || at === ref.length - 1) throw invalidParams(`not a history ref: ${ref} (expected thread:entry)`);
	return { threadId: ref.slice(0, at), entryId: ref.slice(at + 1) };
}

function intParam(value: unknown, name: string, fallback: number, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min)
		throw invalidParams(`${name} must be an integer ≥ ${min}`);
	return Math.min(value, max);
}

/** The agents a connection searches: undefined is every agent. */
function searchScope(ctx: DaemonContext, conn: ConnectionInfo, agentId: unknown): string[] | undefined {
	if (agentId !== undefined && typeof agentId !== "string") throw invalidParams("agentId must be a string");
	if (conn.role === "thread") {
		if (agentId !== undefined && agentId !== conn.agentId)
			throw forbidden("a thread searches only its own agent's history");
		return [conn.agentId ?? ""];
	}
	if (conn.role === "agent" && agentId === undefined) return [conn.agentId ?? ""];
	if (agentId === undefined || agentId === "all") return undefined;
	if (!ctx.store.getAgent(agentId)) throw notFound(`agent ${agentId}`);
	return [agentId];
}

export function historyPlugin(options: HistoryPluginOptions = {}): DaemonPlugin {
	return async (ctx) => {
		let sqlite: typeof import("node:sqlite");
		try {
			sqlite = await import("node:sqlite");
		} catch (error) {
			ctx.log.warn("history: node:sqlite is not available; history search is off", error);
			return undefined;
		}
		let index: HistoryIndex;
		try {
			index = new HistoryIndex(sqlite, {
				path: ctx.paths.history,
				agentsDir: ctx.paths.agentsDir,
				...(options.sliceBytes === undefined ? {} : { sliceBytes: options.sliceBytes }),
			});
		} catch (error) {
			ctx.log.error("history: cannot open the index; history search is off", error);
			return undefined;
		}

		let stopped = false;
		let running = false;
		let again = false;
		let passStarted = 0;
		let lastScanAt: string | undefined;
		let lastScanMs: number | undefined;
		/** Run a pass: plan, then one slice per tick until done. */
		const pass = (): void => {
			if (stopped) return;
			if (running) {
				again = true;
				return;
			}
			running = true;
			passStarted = Date.now();
			try {
				index.plan();
			} catch (error) {
				ctx.log.error("history: scan failed", error);
				running = false;
				return;
			}
			const tick = (): void => {
				if (stopped) return;
				let more = false;
				try {
					more = index.step();
				} catch (error) {
					ctx.log.error("history: indexing failed", error);
				}
				if (more) {
					setImmediate(tick);
					return;
				}
				running = false;
				lastScanAt = new Date().toISOString();
				lastScanMs = Date.now() - passStarted;
				if (again) {
					again = false;
					pass();
				}
			};
			setImmediate(tick);
		};
		let timer: NodeJS.Timeout | undefined;
		const soon = (): void => {
			if (timer) return;
			timer = setTimeout(() => {
				timer = undefined;
				pass();
			}, options.settleDelayMs ?? 3000);
			timer.unref();
		};
		const off = ctx.onEvent((event) => {
			if (event.type === "thread.reply" || event.type === "daemon.started") soon();
		});
		const intervalMs = options.intervalMs ?? 5 * 60_000;
		const interval = intervalMs > 0 ? setInterval(pass, intervalMs) : undefined;
		interval?.unref();
		pass();

		const logCall = (conn: ConnectionInfo, entry: Record<string, unknown>): void => {
			const line: Record<string, unknown> = { ts: new Date().toISOString(), role: conn.role, ...entry };
			if (conn.agentId) line.agentId = conn.agentId;
			if (conn.threadId) line.threadId = conn.threadId;
			try {
				appendFileSync(ctx.paths.historyLog, `${JSON.stringify(line)}\n`);
			} catch (error) {
				ctx.log.warn("history: cannot write the call log", error);
			}
		};
		const threadName = (threadId: string): string | undefined => ctx.store.getThread(threadId)?.name;

		ctx.handlers.register("history.search", (params, h) => {
			const p = (params ?? {}) as Partial<HistorySearchParams>;
			if (typeof p.query !== "string") throw invalidParams("query must be a string (may be empty)");
			if (p.threadId !== undefined && typeof p.threadId !== "string") throw invalidParams("threadId must be a string");
			if (p.kinds !== undefined && (!Array.isArray(p.kinds) || !p.kinds.every(isHistoryKind)))
				throw invalidParams(`kinds must be a list of ${HISTORY_KINDS.join(", ")}`);
			const agentIds = searchScope(ctx, h.conn, p.agentId);
			const limit = intParam(p.limit, "limit", 10, 1, 50);
			const perThread = intParam(p.perThread, "perThread", 3, 0, 50);
			const started = Date.now();
			const query: Parameters<HistoryIndex["search"]>[0] = {
				query: p.query,
				kinds: p.kinds && p.kinds.length > 0 ? p.kinds : DEFAULT_KINDS,
				limit,
				perThread: p.threadId ? 0 : perThread,
			};
			if (agentIds) query.agentIds = agentIds;
			if (p.threadId) query.threadId = p.threadId;
			if (p.since !== undefined) query.since = parseTime(String(p.since));
			if (p.until !== undefined) query.until = parseTime(String(p.until));
			let found: ReturnType<HistoryIndex["search"]>;
			try {
				found = index.search(query);
			} catch (error) {
				throw invalidParams(`cannot search for ${JSON.stringify(p.query)}: ${(error as Error).message}`);
			}
			const hits: HistoryHit[] = found.hits.map((hit) => {
				const out: HistoryHit = {
					ref: `${hit.threadId}:${hit.entryId}`,
					agentId: hit.agentId,
					threadId: hit.threadId,
					kind: hit.kind,
					time: hit.ts,
					snippet: hit.snippet,
				};
				const name = threadName(hit.threadId);
				if (name) out.threadName = name;
				if (hit.tool) out.tool = hit.tool;
				if (hit.isError) out.isError = true;
				return out;
			});
			const result: HistorySearchResult = { hits, total: found.total };
			if (found.rewrittenQuery) result.rewrittenQuery = found.rewrittenQuery;
			if (index.pending > 0) result.pending = index.pending;
			logCall(h.conn, {
				method: "search",
				query: p.query,
				...(p.threadId ? { thread: p.threadId } : {}),
				scope: agentIds ?? "all",
				hits: hits.length,
				total: found.total,
				ms: Date.now() - started,
			});
			return result;
		});

		ctx.handlers.register("history.read", (params, h) => {
			const p = params ?? ({} as typeof params);
			const { threadId, entryId } = parseRef(p.ref);
			const before = intParam(p.before, "before", 3, 0, 50);
			const after = intParam(p.after, "after", 8, 0, 50);
			const maxChars = intParam(p.maxChars, "maxChars", 2000, 100, 50_000);
			const thread = ctx.store.getThread(threadId);
			const source = thread ? { agentId: thread.agentId, path: thread.sessionFile } : index.sourceOf(threadId);
			if (!source) throw notFound(`thread ${threadId}`);
			if (h.conn.role === "thread" && source.agentId !== h.conn.agentId)
				throw forbidden("a thread reads only its own agent's history");
			const read = readTranscript(source.path, { around: { entryId, before, after }, maxItemChars: maxChars });
			if (read.items.length === 0) throw notFound(`entry ${entryId} in ${threadId}`);
			const items = read.items.map((item) => {
				const out = { ...item, text: redact(item.text) };
				if (out.toolCalls)
					out.toolCalls = out.toolCalls.map((c) => ({ ...c, args: JSON.parse(redact(JSON.stringify(c.args))) }));
				return out;
			});
			const result: HistoryReadResult = {
				agentId: source.agentId,
				threadId,
				items,
				moreBefore: read.moreBefore === true,
				moreAfter: read.moreAfter === true,
			};
			if (thread?.name) result.threadName = thread.name;
			const first = items[0];
			const last = items[items.length - 1];
			if (first) result.firstRef = `${threadId}:${first.entryId}`;
			if (last) result.lastRef = `${threadId}:${last.entryId}`;
			logCall(h.conn, { method: "read", ref: p.ref, items: items.length });
			return result;
		});

		ctx.handlers.register("history.stats", () => {
			const stats = index.stats();
			const result: HistoryStatsResult = { path: ctx.paths.history, ...stats, pending: index.pending };
			if (lastScanAt) result.lastScanAt = lastScanAt;
			if (lastScanMs !== undefined) result.lastScanMs = lastScanMs;
			return result;
		});

		ctx.handlers.register("history.rebuild", () => {
			index.reset();
			running = false;
			pass();
			return { started: true };
		});

		handles.set(ctx, {
			rebuildAgent: (agentId) => {
				index.forgetAgent(agentId);
				pass();
			},
		});
		options.onReady?.(index);
		return () => {
			handles.delete(ctx);
			stopped = true;
			off();
			if (timer) clearTimeout(timer);
			if (interval) clearInterval(interval);
			index.close();
		};
	};
}

export const defaultHistoryPlugin: DaemonPlugin = historyPlugin();
