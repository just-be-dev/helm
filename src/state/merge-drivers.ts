/**
 * Merge drivers for the state repo (portable agents design §6), so two machines that both wrote an
 * agent's state merge without conflicts and without duplicates. `.gitattributes` (src/state/ignore.ts)
 * names them; `helm state init/clone/sync` register them in the repo's git config
 * (`mergeDriverConfig`); git runs `merge-driver-main.ts` for each file both sides changed.
 *
 * - `helm-jsonl` (sessions, work logs, the routing log): a three-way merge of entries. The result is
 *   this side's entries, then the other side's new ones, in their order. An entry is identified by
 *   its `id` (the whole line when it has none, or is not JSON); an entry already present with the
 *   same content is dropped, so a line both machines hold appears once (git's `merge=union` keeps
 *   both copies). Entries one side removed (a compacted log) stay removed.
 * - `helm-json` (digest, tasks, questions, threads, schedules, needs-you history, …): a three-way
 *   merge by key. Objects merge key by key; arrays of records merge by record id (`id`, `messageId`
 *   or `itemId`), other arrays as sets. When both sides changed one value differently, the side whose
 *   enclosing record has the later timestamp (`updatedAt`, `time`, …) wins, else this machine's.
 *   A file that is not JSON falls back to git's line merge.
 *
 * Pure, except `runMergeDriver` (reads and writes the files git names).
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNodeBinary } from "../client/ensure-daemon.ts";

export const JSON_DRIVER = "helm-json";
export const JSONL_DRIVER = "helm-jsonl";

/** Path of the driver entry next to this module (`.ts` from a checkout, `.js` from dist/). */
export function mergeDriverEntryPath(): string {
	const ext = extname(fileURLToPath(import.meta.url)) || ".ts";
	return fileURLToPath(new URL(`./merge-driver-main${ext}`, import.meta.url));
}

function shellQuote(s: string): string {
	return `'${s.replaceAll("'", "'\\''")}'`;
}

/** The `git config` keys and values that register both drivers. */
export function mergeDriverConfig(env: NodeJS.ProcessEnv = process.env): [string, string][] {
	const command = `${shellQuote(resolveNodeBinary({ env }))} ${shellQuote(mergeDriverEntryPath())}`;
	return [
		[`merge.${JSON_DRIVER}.name`, "Helm: JSON stores merged per key and record id"],
		[`merge.${JSON_DRIVER}.driver`, `${command} json %O %A %B %P`],
		[`merge.${JSONL_DRIVER}.name`, "Helm: JSONL logs merged by entry, without duplicates"],
		[`merge.${JSONL_DRIVER}.driver`, `${command} jsonl %O %A %B %P`],
	];
}

// ---- JSONL ---------------------------------------------------------------------------------

function lines(text: string): string[] {
	return text.split("\n").filter((l) => l.trim().length > 0);
}

/** Identity of one JSONL entry: its id and content (a reused id with other content is another entry). */
function entryKey(line: string): string {
	const trimmed = line.trim();
	try {
		const value: unknown = JSON.parse(trimmed);
		if (isObject(value) && (typeof value.id === "string" || typeof value.id === "number")) {
			return `id:${String(value.id)}\0${canonical(value)}`;
		}
	} catch {
		// Not JSON: the line itself.
	}
	return `line:${trimmed}`;
}

/** Three-way merge of JSONL text. Pure. */
export function mergeJsonl(base: string, ours: string, theirs: string): string {
	const baseKeys = new Set(lines(base).map(entryKey));
	const oursLines = lines(ours);
	const theirsLines = lines(theirs);
	const oursKeys = new Set(oursLines.map(entryKey));
	const theirsKeys = new Set(theirsLines.map(entryKey));
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (line: string, key: string) => {
		if (seen.has(key)) return;
		seen.add(key);
		out.push(line);
	};
	for (const line of oursLines) {
		const key = entryKey(line);
		if (baseKeys.has(key) && !theirsKeys.has(key)) continue; // they removed it
		add(line, key);
	}
	for (const line of theirsLines) {
		const key = entryKey(line);
		if (baseKeys.has(key) || oursKeys.has(key)) continue; // ours kept, or removed it
		add(line, key);
	}
	return out.length === 0 ? "" : `${out.join("\n")}\n`;
}

// ---- JSON ----------------------------------------------------------------------------------

const ABSENT: unique symbol = Symbol("absent");
type Value = unknown | typeof ABSENT;

const ID_KEYS = ["id", "messageId", "itemId"] as const;
const STAMP_KEYS = ["updatedAt", "updated", "answeredAt", "resolvedAt", "time", "at", "createdAt"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted, for comparing values. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function same(a: Value, b: Value): boolean {
	if (a === ABSENT || b === ABSENT) return a === b;
	return canonical(a) === canonical(b);
}

function stampOf(value: Value): string | undefined {
	if (!isObject(value)) return undefined;
	for (const key of STAMP_KEYS) {
		const v = value[key];
		if (typeof v === "string" && v.length > 0) return v;
	}
	return undefined;
}

interface Side {
	/** Timestamp of the nearest enclosing record on this side. */
	stamp?: string;
}

export interface JsonMergeResult {
	value: unknown;
	/** Values both sides changed differently (resolved by timestamp, else ours). */
	conflicts: number;
}

/** Three-way merge of parsed JSON (`undefined` base: the file is new on both sides). Pure. */
export function mergeJson(base: unknown, ours: unknown, theirs: unknown): JsonMergeResult {
	const state = { conflicts: 0 };
	const value = merge(base === undefined ? ABSENT : base, ours, theirs, {}, {}, state);
	return { value: value === ABSENT ? null : value, conflicts: state.conflicts };
}

function merge(base: Value, ours: Value, theirs: Value, os: Side, ts: Side, state: { conflicts: number }): Value {
	if (same(ours, theirs)) return ours;
	if (same(base, ours)) return theirs;
	if (same(base, theirs)) return ours;
	const oStamp = stampOf(ours) ?? os.stamp;
	const tStamp = stampOf(theirs) ?? ts.stamp;
	if (isObject(ours) && isObject(theirs)) {
		const b = isObject(base) ? base : {};
		const out: Record<string, unknown> = {};
		const keys = [...Object.keys(ours), ...Object.keys(theirs).filter((k) => !Object.hasOwn(ours, k))];
		for (const key of keys) {
			const v = merge(
				Object.hasOwn(b, key) ? b[key] : ABSENT,
				Object.hasOwn(ours, key) ? ours[key] : ABSENT,
				Object.hasOwn(theirs, key) ? theirs[key] : ABSENT,
				{ stamp: oStamp },
				{ stamp: tStamp },
				state,
			);
			if (v !== ABSENT) out[key] = v;
		}
		return out;
	}
	if (Array.isArray(ours) && Array.isArray(theirs)) {
		return mergeArrays(Array.isArray(base) ? base : [], ours, theirs, { stamp: oStamp }, { stamp: tStamp }, state);
	}
	// Both changed one value (or one deleted what the other changed: keep the change).
	if (ours === ABSENT) return theirs;
	if (theirs === ABSENT) return ours;
	state.conflicts++;
	return tStamp !== undefined && (oStamp === undefined || tStamp > oStamp) ? theirs : ours;
}

/** The id key every element of every array has, unique within each; undefined when there is none. */
function idKeyOf(arrays: unknown[][]): string | undefined {
	const all = arrays.flat();
	if (all.length === 0) return undefined;
	for (const key of ID_KEYS) {
		const usable = arrays.every((arr) => {
			const ids = new Set<string>();
			for (const el of arr) {
				if (!isObject(el)) return false;
				const id = el[key];
				if (typeof id !== "string" && typeof id !== "number") return false;
				if (ids.has(String(id))) return false;
				ids.add(String(id));
			}
			return true;
		});
		if (usable) return key;
	}
	return undefined;
}

function mergeArrays(
	base: unknown[],
	ours: unknown[],
	theirs: unknown[],
	os: Side,
	ts: Side,
	state: { conflicts: number },
): unknown[] {
	const idKey = idKeyOf([base, ours, theirs]);
	const keyOf = idKey
		? (el: unknown) => String((el as Record<string, unknown>)[idKey])
		: (el: unknown) => canonical(el);
	const index = (arr: unknown[]) => {
		const m = new Map<string, unknown>();
		for (const el of arr) if (!m.has(keyOf(el))) m.set(keyOf(el), el);
		return m;
	};
	const b = index(base);
	const o = index(ours);
	const t = index(theirs);
	const out: unknown[] = [];
	for (const [key, el] of o) {
		const v = merge(b.has(key) ? b.get(key) : ABSENT, el, t.has(key) ? t.get(key) : ABSENT, os, ts, state);
		if (v !== ABSENT) out.push(v);
	}
	for (const [key, el] of t) {
		if (o.has(key)) continue;
		const v = merge(b.has(key) ? b.get(key) : ABSENT, ABSENT, el, os, ts, state);
		if (v !== ABSENT) out.push(v);
	}
	return out;
}

// ---- the driver ----------------------------------------------------------------------------

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
	if (text.trim().length === 0) return { ok: true, value: undefined };
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

/**
 * What git runs: merge `ours` (`%A`, overwritten with the result) with `theirs` (`%B`) over `base`
 * (`%O`). Returns the exit code: 0 merged, 1 conflicts left in `ours` (git then stops the merge).
 */
export function runMergeDriver(
	kind: string,
	basePath: string,
	oursPath: string,
	theirsPath: string,
	name = "",
): number {
	const [base, ours, theirs] = [basePath, oursPath, theirsPath].map((p) => readFileSync(p, "utf8")) as [
		string,
		string,
		string,
	];
	if (kind === "jsonl") {
		writeFileSync(oursPath, mergeJsonl(base, ours, theirs));
		return 0;
	}
	if (kind !== "json") {
		process.stderr.write(`helm merge driver: unknown kind ${kind}\n`);
		return 2;
	}
	const [b, o, t] = [parseJson(base), parseJson(ours), parseJson(theirs)];
	if (!b.ok || !o.ok || !t.ok || o.value === undefined || t.value === undefined) {
		// Not JSON (or emptied on one side): git's own line merge, conflict markers and all.
		const r = spawnSync("git", [
			"merge-file",
			"-L",
			"ours",
			"-L",
			"base",
			"-L",
			"theirs",
			oursPath,
			basePath,
			theirsPath,
		]);
		return r.status === 0 ? 0 : 1;
	}
	const result = mergeJson(b.value, o.value, t.value);
	if (result.conflicts > 0) {
		process.stderr.write(
			`helm merge driver: ${name}: ${result.conflicts} value(s) changed on both sides; kept the newer\n`,
		);
	}
	writeFileSync(oursPath, `${JSON.stringify(result.value, null, 2)}\n`);
	return 0;
}
