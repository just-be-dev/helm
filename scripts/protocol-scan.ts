/**
 * Decode every Helm record under a Helm home (default `~/.helm`) against the protocol schemas,
 * read-only, and print what does not decode. Use it after changing a schema to check that the
 * records already on disk still load:
 *
 *   node scripts/protocol-scan.ts [helm-home]
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Schema from "effect/Schema";
import { Artifact, OutputFile } from "../src/protocol/artifacts.ts";
import { HelmConfigFile } from "../src/protocol/config.ts";
import { HelmEvent } from "../src/protocol/events.ts";
import { Captain, Digest, NeedsYouRecord, RoutingRecord, Schedule, Thread } from "../src/protocol/model.ts";
import { decodeJson } from "../src/protocol/schema.ts";
import { Task } from "../src/protocol/tasks.ts";
import { WorkLogEntry, WorkSummary } from "../src/protocol/work.ts";

const home = process.argv[2] ?? join(homedir(), ".helm");
const counts = new Map<string, { ok: number; bad: number }>();
const failures: string[] = [];

function check(kind: string, schema: Schema.Top & { readonly DecodingServices: never }, value: unknown, where: string) {
	const c = counts.get(kind) ?? { ok: 0, bad: 0 };
	counts.set(kind, c);
	const r = decodeJson(schema, value);
	// A key the schema does not name is kept by decodeJson; here it means the schema misses a field.
	const strict = Schema.decodeUnknownExit(schema)(value, { onExcessProperty: "error" });
	if (r.ok && strict._tag === "Success") c.ok++;
	else {
		c.bad++;
		const error = r.ok ? `unknown key: ${String(strict._tag === "Failure" ? strict.cause : "")}` : r.error;
		failures.push(`${kind} ${where}\n  ${error.replaceAll("\n", "\n  ")}`);
	}
}

function json(path: string): unknown {
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

function jsonl(kind: string, schema: Schema.Top & { readonly DecodingServices: never }, path: string) {
	if (!existsSync(path)) return;
	readFileSync(path, "utf8")
		.split("\n")
		.forEach((line, i) => {
			if (line.trim()) check(kind, schema, JSON.parse(line), `${path}:${i + 1}`);
		});
}

function files(dir: string, ext = ".json"): string[] {
	return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ext)) : [];
}

const config = json(join(home, "config.json"));
if (config !== undefined) check("config", HelmConfigFile, config, "config.json");
jsonl("event", HelmEvent, join(home, "events.jsonl"));
jsonl("routing", RoutingRecord, join(home, "routing.jsonl"));

// agents/ and agent.json; captains/ and captain.json in a home from before the agents rename.
const agentsDir = existsSync(join(home, "agents")) ? "agents" : "captains";
for (const id of existsSync(join(home, agentsDir)) ? readdirSync(join(home, agentsDir)) : []) {
	const dir = join(home, agentsDir, id);
	const at = (p: string) => join(dir, p);
	const captainFile = existsSync(at("agent.json")) ? at("agent.json") : at("captain.json");
	const captain = json(captainFile);
	if (captain === undefined) continue;
	check("captain", Captain, captain, captainFile);
	const digest = json(at("drive/digest.json")) ?? json(at("digest.json"));
	if (digest !== undefined) check("digest", Digest, digest, `${id} digest.json`);
	const schedules = json(at("schedules.json"));
	if (schedules !== undefined) check("schedules", Schema.Array(Schedule), schedules, at("schedules.json"));
	const history = json(at("needs-you-history.json")) as { records?: unknown[] } | undefined;
	for (const [i, r] of (history?.records ?? []).entries()) check("needs-you", NeedsYouRecord, r, `${id} #${i}`);
	for (const f of files(at("threads"))) check("thread", Thread, json(at(`threads/${f}`)), at(`threads/${f}`));
	for (const f of files(at("tasks"))) check("task", Task, json(at(`tasks/${f}`)), at(`tasks/${f}`));
	const outputs = json(at("outputs.json"));
	if (outputs !== undefined) check("outputs", Schema.Array(OutputFile), outputs, `${id} outputs.json`);
	const artifacts = at("drive/artifacts");
	for (const a of existsSync(artifacts) ? readdirSync(artifacts) : []) {
		const meta = json(join(artifacts, a, "artifact.json"));
		if (meta !== undefined) check("artifact", Artifact, meta, join(artifacts, a));
	}
	const summary = json(at("work/summary.json"));
	if (summary !== undefined) check("work-summary", WorkSummary, summary, `${id} work/summary.json`);
	jsonl("work-log", WorkLogEntry, at("work/log.jsonl"));
}

for (const [kind, c] of [...counts].sort()) console.log(`${kind.padEnd(14)} ok ${c.ok}  bad ${c.bad}`);
for (const f of failures.slice(0, 40)) console.log(`\n${f}`);
if (failures.length > 40) console.log(`\n… ${failures.length - 40} more`);
process.exitCode = failures.length > 0 ? 1 : 0;
