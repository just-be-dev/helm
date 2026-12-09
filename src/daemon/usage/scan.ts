/**
 * Reading usage out of JSONL files: Pi session files (assistant messages, compactions, Helm's
 * held summaries) and `routing.jsonl` (classifier calls). Pure functions over parsed lines; the
 * ledger (`ledger.ts`) owns files and cursors.
 */

import type { UsageBilling } from "../../protocol/usage.ts";

/** What a ledger row counts. `classifier` rows carry calls only. */
export type RowKind = "turn" | "compaction" | "classifier";
/** Whose session a source is. */
/** Who a session belongs to; `summary`: helmd's recent-work summary calls (`agents/<id>/work/sessions/`). */
export type SessionRole = "dispatch" | "agent" | "thread" | "summary" | "activity";

/** Usage of one hour, model and kind: the unit the ledger stores. */
export interface UsageRow {
	/** UTC hour, `YYYY-MM-DDTHH`. */
	hour: string;
	model: string;
	kind: RowKind;
	calls: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
	/** How the calls were paid for, tagged when recorded; absent from rows written before the tag. */
	billing?: UsageBilling;
	/**
	 * The profile whose login the calls ran on (`main` for Orchestrator and the router), tagged when
	 * recorded; absent from rows written before the tag (they count under the agent's profile now).
	 */
	profile?: string;
}

/** Per-source state carried from one read to the next. */
export interface ScanState {
	/** ISO time of the newest entry counted (a rewritten file is re-read past it). */
	lastTime?: string;
	/** Model of the last assistant message or model change (for summaries that name none). */
	lastModel?: string;
	/**
	 * Recent keys already counted: `summarisedAt` of Helm's held summaries (their compaction
	 * entry repeats the usage) or routing message ids (an escalation logs a second decision).
	 */
	seen: string[];
}

/** Custom entry type of a Helm background summary (`src/extension/compaction/controller.ts`). */
export const HELD_SUMMARY_TYPE = "helm-compaction";
const SEEN_MAX = 64;

export function hourKey(time: number): string {
	return new Date(time).toISOString().slice(0, 13);
}

/** Milliseconds of an ISO time or epoch ms; undefined when neither. */
export function timeOf(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const t = Date.parse(value);
		return Number.isNaN(t) ? undefined : t;
	}
	return undefined;
}

interface PiUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Rows keyed by hour, model, kind, billing and profile, merged as they are added. */
export class RowSet {
	private readonly map = new Map<string, UsageRow>();

	add(row: UsageRow): void {
		const key = `${row.hour}|${row.model}|${row.kind}|${row.billing ?? ""}|${row.profile ?? ""}`;
		const have = this.map.get(key);
		if (!have) {
			this.map.set(key, { ...row });
			return;
		}
		have.calls += row.calls;
		have.inputTokens += row.inputTokens;
		have.outputTokens += row.outputTokens;
		have.cacheReadTokens += row.cacheReadTokens;
		have.cacheWriteTokens += row.cacheWriteTokens;
		have.costUsd += row.costUsd;
	}

	addUsage(time: number, model: string, kind: RowKind, usage: PiUsage | undefined): void {
		this.add({
			hour: hourKey(time),
			model,
			kind,
			calls: 1,
			inputTokens: num(usage?.input),
			outputTokens: num(usage?.output),
			cacheReadTokens: num(usage?.cacheRead),
			cacheWriteTokens: num(usage?.cacheWrite),
			costUsd: num(usage?.cost?.total),
		});
	}

	rows(): UsageRow[] {
		return [...this.map.values()];
	}

	get size(): number {
		return this.map.size;
	}
}

function remember(state: ScanState, key: string): void {
	state.seen.push(key);
	if (state.seen.length > SEEN_MAX) state.seen.splice(0, state.seen.length - SEEN_MAX);
}

function forget(state: ScanState, key: string): boolean {
	const i = state.seen.indexOf(key);
	if (i < 0) return false;
	state.seen.splice(i, 1);
	return true;
}

function newer(state: ScanState, time: number, after: number | undefined): boolean {
	if (after !== undefined && time <= after) return false;
	if (state.lastTime === undefined || time > Date.parse(state.lastTime)) state.lastTime = new Date(time).toISOString();
	return true;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;

/**
 * Usage in Pi session entries. `after` (ms): count only entries newer than it (re-reading a file
 * that was rewritten). Updates `state`.
 *
 * - every assistant message with `usage` is a call of its model (`turn`);
 * - a `helm-compaction` custom entry (Helm's background summary, saved when written) is a
 *   `compaction` call; the compaction entry that applies it later repeats the usage and is skipped
 *   (matched by `details.helm.summarisedAt`);
 * - any other compaction or branch summary with `usage` (Pi's own, or a Helm summary applied
 *   before it was saved) is a `compaction` call.
 */
export function sessionRows(entries: Iterable<unknown>, state: ScanState, after?: number): RowSet {
	const out = new RowSet();
	for (const raw of entries) {
		const entry = obj(raw);
		if (!entry) continue;
		const time = timeOf(entry.timestamp);
		if (entry.type === "model_change") {
			if (typeof entry.provider === "string" && typeof entry.modelId === "string") {
				state.lastModel = `${entry.provider}/${entry.modelId}`;
			}
			continue;
		}
		if (entry.type === "message") {
			const message = obj(entry.message);
			if (message?.role !== "assistant") continue;
			const at = time ?? timeOf(message.timestamp);
			const model =
				typeof message.provider === "string" && typeof message.model === "string"
					? `${message.provider}/${message.model}`
					: (state.lastModel ?? "unknown");
			state.lastModel = model;
			const usage = obj(message.usage);
			if (!usage || at === undefined || !newer(state, at, after)) continue;
			out.addUsage(at, model, "turn", usage as PiUsage);
			continue;
		}
		if (entry.type === "custom" && entry.customType === HELD_SUMMARY_TYPE) {
			const data = obj(entry.data);
			const usage = obj(data?.usage);
			if (!data || !usage || time === undefined || !newer(state, time, after)) continue;
			const model = typeof data.model === "string" ? data.model : (state.lastModel ?? "unknown");
			out.addUsage(time, model, "compaction", usage as PiUsage);
			if (typeof data.createdAt === "string") remember(state, data.createdAt);
			continue;
		}
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			const helm = obj(obj(entry.details)?.helm);
			const summarisedAt = typeof helm?.summarisedAt === "string" ? helm.summarisedAt : undefined;
			if (summarisedAt !== undefined && forget(state, summarisedAt)) continue; // counted as a held summary
			const usage = obj(entry.usage);
			if (!usage || time === undefined || !newer(state, time, after)) continue;
			const model = typeof helm?.model === "string" ? helm.model : (state.lastModel ?? "unknown");
			out.addUsage(time, model, "compaction", usage as PiUsage);
		}
	}
	return out;
}

/** Classifier calls in `routing.jsonl` records: decisions whose classifier answered, once per message. */
export function routingRows(records: Iterable<unknown>, state: ScanState, after?: number): RowSet {
	const out = new RowSet();
	for (const raw of records) {
		const record = obj(raw);
		if (record?.kind !== "decision") continue;
		const classifier = obj(record.classifier);
		if (!classifier || classifier.error !== undefined) continue;
		const time = timeOf(record.time);
		if (time === undefined) continue;
		const id = typeof record.messageId === "string" ? record.messageId : undefined;
		if (id !== undefined && state.seen.includes(id)) continue;
		if (!newer(state, time, after)) continue;
		if (id !== undefined) remember(state, id);
		const model =
			typeof classifier.model === "string"
				? classifier.model
				: typeof classifier.label === "string"
					? classifier.label
					: "classifier";
		out.addUsage(time, model, "classifier", undefined);
	}
	return out;
}

/** Parse JSONL text; lines that are not JSON (a torn line, a cut at a rewrite) are skipped. */
export function* parseLines(text: string): Generator<unknown> {
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			yield JSON.parse(line);
		} catch {
			// skipped
		}
	}
}
