/**
 * Regenerate `test/fixtures/protocol/`: real records from a Helm home (default `~/.helm`), a few
 * per kind chosen to cover every key path seen, with personal content scrubbed. The round-trip
 * test (`test/protocol/schema.test.ts`) decodes and re-encodes them.
 *
 *   node scripts/protocol-fixtures.ts [helm-home]
 *
 * Scrubbing: strings with whitespace (free text), long strings and secret-shaped strings become
 * placeholders; the home directory becomes `/home/user`. Short single-word strings (ids, enum
 * values, ISO times, model names) stay. Review the diff before committing it.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = process.argv[2] ?? join(homedir(), ".helm");
const out = new URL("../test/fixtures/protocol/", import.meta.url).pathname;
const userHome = homedir();

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function scrubString(s: string): string {
	let v = s.split(userHome).join("/home/user");
	if (/^(sk-|ghp_|gho_|xox|eyJ)/.test(v) || /^[0-9a-f]{32}$/i.test(v)) return "redacted-secret";
	if (/^https?:\/\//.test(v)) return "https://example.com/redacted";
	if (/\s/.test(v) || v.length > 80) v = "redacted text";
	return v;
}

function scrub(value: Json): Json {
	if (typeof value === "string") return scrubString(value);
	if (Array.isArray(value)) return value.map(scrub);
	if (value && typeof value === "object") {
		const o: { [k: string]: Json } = {};
		for (const [k, v] of Object.entries(value)) o[k] = scrub(v);
		return o;
	}
	return value;
}

/** Key paths of a record; array items share a path, a `type`/`kind` value is part of the path. */
function paths(value: Json, prefix = "", acc = new Set<string>()): Set<string> {
	if (Array.isArray(value)) for (const v of value) paths(v, `${prefix}[]`, acc);
	else if (value && typeof value === "object") {
		const tag = typeof value.type === "string" ? value.type : typeof value.kind === "string" ? value.kind : "";
		const p = tag ? `${prefix}<${tag}>` : prefix;
		for (const [k, v] of Object.entries(value)) {
			acc.add(`${p}.${k}`);
			paths(v, `${p}.${k}`, acc);
		}
	}
	return acc;
}

/** Greedy set cover: the fewest records that together show every key path. */
function cover(records: Json[], max = 12): Json[] {
	const seen = new Set<string>();
	const chosen: Json[] = [];
	const sets = records.map((r) => paths(r));
	while (chosen.length < max) {
		let best = -1;
		let gain = 0;
		sets.forEach((s, i) => {
			let g = 0;
			for (const p of s) if (!seen.has(p)) g++;
			if (g > gain) [best, gain] = [i, g];
		});
		if (best < 0) break;
		for (const p of sets[best] ?? []) seen.add(p);
		chosen.push(records[best] as Json);
	}
	return chosen;
}

function readJson(path: string): Json | undefined {
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Json) : undefined;
}

function readJsonl(path: string): Json[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l) as Json);
}

const kinds: Record<string, Json[]> = {};
const add = (kind: string, ...records: Json[]) => {
	const list = kinds[kind] ?? [];
	list.push(...records);
	kinds[kind] = list;
};

const config = readJson(join(home, "config.json"));
if (config !== undefined) add("config", config);
add("event", ...readJsonl(join(home, "events.jsonl")));
add("routing", ...readJsonl(join(home, "routing.jsonl")));
// agents/ and agent.json; captains/ and captain.json in a home from before the agents rename.
const agentsDir = existsSync(join(home, "agents")) ? "agents" : "captains";
for (const id of existsSync(join(home, agentsDir)) ? readdirSync(join(home, agentsDir)) : []) {
	const at = (p: string) => join(home, agentsDir, id, p);
	const captain = readJson(existsSync(at("agent.json")) ? at("agent.json") : at("captain.json"));
	if (captain === undefined) continue;
	add("captain", captain);
	const digest = readJson(at("drive/digest.json"));
	if (digest !== undefined) add("digest", digest);
	const schedules = readJson(at("schedules.json"));
	if (Array.isArray(schedules)) add("schedule", ...schedules);
	const history = readJson(at("needs-you-history.json")) as { records?: Json[] } | undefined;
	add("needs-you", ...(history?.records ?? []));
	for (const dir of ["threads", "tasks"]) {
		const d = at(dir);
		for (const f of existsSync(d) ? readdirSync(d).filter((x) => x.endsWith(".json")) : [])
			add(dir.slice(0, -1), readJson(join(d, f)) as Json);
	}
	const outputs = readJson(at("outputs.json"));
	if (Array.isArray(outputs)) add("output", ...outputs);
	const artifacts = at("drive/artifacts");
	for (const a of existsSync(artifacts) ? readdirSync(artifacts) : []) {
		const meta = readJson(join(artifacts, a, "artifact.json"));
		if (meta !== undefined) add("artifact", meta);
		const comments = readJson(join(artifacts, a, "comments.json")) as { comments?: Json[] } | undefined;
		add("artifact-comment", ...(comments?.comments ?? []));
		const decisions = readJson(join(artifacts, a, "decisions.json"));
		if (decisions !== undefined) add("decisions", decisions);
	}
	const summary = readJson(at("work/summary.json"));
	if (summary !== undefined) add("work-summary", summary);
	add("work-log", ...readJsonl(at("work/log.jsonl")));
}

mkdirSync(out, { recursive: true });
for (const [kind, records] of Object.entries(kinds)) {
	const chosen = cover(records, kind === "event" ? 60 : 12).map(scrub);
	writeFileSync(join(out, `${kind}.jsonl`), chosen.map((r) => `${JSON.stringify(r)}\n`).join(""));
	console.log(`${kind.padEnd(14)} ${chosen.length} of ${records.length}`);
}
