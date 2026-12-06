/**
 * The protocol schemas against real data and their mirrors:
 * - every record in `test/fixtures/protocol/` (scrubbed copies of `~/.helm`, see
 *   `scripts/protocol-fixtures.ts`) decodes with no unknown key and encodes back to the same JSON;
 * - `docs/protocol.schema.json` is what the schemas generate (`mise run protocol:json-schema`);
 * - every field the Rust app reads (`app/src/protocol.rs`) exists in the schema of the same name.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import * as Schema from "effect/Schema";
import { Artifact, ArtifactComment, DecisionsFile, OutputFile } from "../../src/protocol/artifacts.ts";
import { HelmConfigFile } from "../../src/protocol/config.ts";
import { HelmEvent } from "../../src/protocol/events.ts";
import { protocolJsonSchema, protocolJsonSchemaText } from "../../src/protocol/json-schema.ts";
import {
	Captain,
	Digest,
	ModelRef,
	NeedsYouRecord,
	RoutingRecord,
	Schedule,
	Thread,
} from "../../src/protocol/model.ts";
import { ModelsListResult } from "../../src/protocol/models.ts";
import { decodeJson, decodeJsonOrThrow } from "../../src/protocol/schema.ts";
import { Task } from "../../src/protocol/tasks.ts";
import { WorkLogEntry, WorkSummary } from "../../src/protocol/work.ts";

const root = new URL("../../", import.meta.url);
const fixtures = new URL("test/fixtures/protocol/", root);

const SCHEMAS: Record<string, Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never }> = {
	config: HelmConfigFile,
	event: HelmEvent,
	routing: RoutingRecord,
	captain: Captain,
	digest: Digest,
	"needs-you": NeedsYouRecord,
	thread: Thread,
	task: Task,
	"work-summary": WorkSummary,
	"work-log": WorkLogEntry,
	output: OutputFile,
	artifact: Artifact,
	"artifact-comment": ArtifactComment,
	decisions: DecisionsFile,
	schedule: Schedule,
	models: ModelsListResult,
};

describe("protocol schemas: fixtures from ~/.helm", () => {
	const files = readdirSync(fixtures).filter((f) => f.endsWith(".jsonl"));
	it("has a schema for every fixture file", () => {
		assert.deepEqual(files.map((f) => f.slice(0, -6)).sort(), Object.keys(SCHEMAS).sort());
	});
	for (const file of files) {
		const kind = file.slice(0, -6);
		it(`${kind}: decodes strictly and round-trips`, () => {
			const schema = SCHEMAS[kind];
			assert.ok(schema);
			const lines = readFileSync(new URL(file, fixtures), "utf8").split("\n").filter(Boolean);
			assert.ok(lines.length > 0);
			for (const [i, line] of lines.entries()) {
				const input: unknown = JSON.parse(line);
				const decoded = Schema.decodeUnknownSync(schema)(input, { onExcessProperty: "error" });
				const encoded = Schema.encodeUnknownSync(schema)(decoded);
				assert.deepEqual(JSON.parse(JSON.stringify(encoded)), input, `${file}:${i + 1}`);
			}
		});
	}
});

describe("protocol schemas: decode helpers", () => {
	it("returns the input itself, unknown keys included", () => {
		const input = { provider: "anthropic", id: "claude", addedLater: 1 };
		const r = decodeJson(ModelRef, input);
		assert.ok(r.ok);
		assert.equal(r.value, input);
	});
	it("fails on a wrong type", () => {
		const r = decodeJson(ModelRef, { provider: "anthropic", id: 7 });
		assert.equal(r.ok, false);
	});
	it("reports the path of a bad field", () => {
		assert.throws(
			() => decodeJsonOrThrow(Thread, { id: 1 }, "thread file"),
			(e: Error) => e.message.includes("thread file") && e.message.includes("id"),
		);
	});
});

describe("protocol schemas: docs/protocol.schema.json", () => {
	it("is up to date (run `mise run protocol:json-schema`)", () => {
		const committed = readFileSync(new URL("docs/protocol.schema.json", root), "utf8");
		assert.equal(committed, protocolJsonSchemaText());
	});
});

// ---------------------------------------------------------------- Rust mirror

type JsonSchema = {
	$ref?: string;
	properties?: Record<string, JsonSchema>;
	anyOf?: JsonSchema[];
	oneOf?: JsonSchema[];
	allOf?: JsonSchema[];
};

/** Rust structs in app/src/protocol.rs that are app-side views, not a protocol schema of the same name. */
const RUST_ONLY: Record<string, string> = {
	DigestItem: "one row of a digest list (needs-you item, update, or blocked item), read loosely",
	CaptainDigest: "the digest.get result: `Digest` plus the captain",
	TaskInfo: "a task.list row: `Task` plus its thread",
	TaskThreadInfo: "the thread part of a task.list row",
	Counts: "status counts",
	TranscriptItem: "one transcript entry, all kinds in one struct",
	Transcript: "thread.read transcript",
	DispatchItem: "one Dispatch feed item, all kinds in one struct",
	HelmEvent: "all event variants in one struct",
	RoutedDetails: "DispatchItem.details by kind",
	RoutedSplit: "DispatchItem.details by kind",
	ReplySplit: "DispatchItem.details by kind",
	ReplyDetails: "DispatchItem.details by kind",
	NeedsYouDetails: "DispatchItem.details by kind",
	AnswerDetails: "DispatchItem.details by kind",
	NoticeDetails: "DispatchItem.details by kind",
	CrewModels: "captain crewModels map",
	ToolCall: "a transcript tool call",
	TurnUsage: "a transcript turn's usage",
	DispatchHostState: "dispatch.state result",
	DispatchDialog: "dispatch dialog",
	DispatchNotice: "dispatch notice",
	UsageByBilling: "usage summary breakdown row",
	UsageByRole: "usage summary breakdown row",
	UsageByModel: "usage summary breakdown row",
	UsageByCaptain: "usage summary breakdown row",
	UsageByProfile: "usage summary breakdown row",
	UsageByThread: "usage summary breakdown row",
	WorkRecent: "work summary recent entry",
};

/** Rust struct name → JSON-schema `$defs` name, where they differ. */
const RUST_RENAMES: Record<string, string> = {
	Usage: "ThreadUsage",
	ProfileCredential: "ProfileCredentialStatus",
	UsageSummary: "UsageSummaryResult",
	UsageLimits: "UsageLimitsResult",
	// `Def.prop`: an inline schema, the type of that property.
	CommandDeclined: "CommandProposal.declined",
	ExtraUsage: "SubscriptionLimits.extraUsage",
};

interface RustStruct {
	name: string;
	fields: string[];
}

function camel(snake: string): string {
	return snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** Structs with their wire field names (serde rename_all camelCase, `rename`, `flatten` skipped). */
function rustStructs(source: string): RustStruct[] {
	const structs: RustStruct[] = [];
	const re = /((?:#\[[^\]]*\]\s*)*)pub struct (\w+)\s*\{([^}]*)\}/g;
	for (const m of source.matchAll(re)) {
		const [, attrs = "", name = "", body = ""] = m;
		const camelCase = attrs.includes('rename_all = "camelCase"');
		const fields: string[] = [];
		let pending = "";
		for (const raw of body.split("\n")) {
			const line = raw.trim();
			if (line.startsWith("#[")) pending += line;
			const f = /^pub (r#)?(\w+)\s*:/.exec(line);
			if (!f) continue;
			const rename = /rename = "([^"]+)"/.exec(pending)?.[1];
			if (!pending.includes("flatten") && !pending.includes("skip_deserializing")) {
				fields.push(rename ?? (camelCase ? camel(f[2] ?? "") : (f[2] ?? "")));
			}
			pending = "";
		}
		structs.push({ name, fields });
	}
	return structs;
}

/** The schema a Rust struct mirrors: a `$defs` name, or `Def.prop` for an inline property schema. */
function resolve(name: string, defs: Record<string, JsonSchema>): JsonSchema | undefined {
	const [head = "", ...path] = (RUST_RENAMES[name] ?? name).split(".");
	let schema: JsonSchema | undefined = defs[head];
	for (const key of path) schema = schema && propertySchema(schema, key, defs);
	return schema;
}

function propertySchema(schema: JsonSchema, key: string, defs: Record<string, JsonSchema>): JsonSchema | undefined {
	if (schema.$ref) {
		const def = defs[schema.$ref.replace("#/$defs/", "")];
		return def && propertySchema(def, key, defs);
	}
	const own = schema.properties?.[key];
	if (own) return own;
	for (const sub of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
		const found = propertySchema(sub, key, defs);
		if (found) return found;
	}
	return undefined;
}

function propertyNames(schema: JsonSchema, defs: Record<string, JsonSchema>, seen = new Set<string>()): Set<string> {
	const out = new Set<string>();
	if (schema.$ref) {
		const name = schema.$ref.replace("#/$defs/", "");
		if (seen.has(name)) return out;
		seen.add(name);
		const def = defs[name];
		return def ? propertyNames(def, defs, seen) : out;
	}
	for (const k of Object.keys(schema.properties ?? {})) out.add(k);
	for (const sub of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])])
		for (const k of propertyNames(sub, defs, seen)) out.add(k);
	return out;
}

describe("protocol schemas: app/src/protocol.rs", () => {
	const doc = protocolJsonSchema();
	const defs = doc.$defs as Record<string, JsonSchema>;
	const structs = rustStructs(readFileSync(new URL("app/src/protocol.rs", root), "utf8"));

	it("parses the Rust structs", () => {
		assert.ok(structs.length > 50, `found ${structs.length}`);
		assert.ok(structs.find((s) => s.name === "Thread")?.fields.includes("captainId"));
	});

	it("names a protocol schema for every Rust struct, or says why not", () => {
		const unmapped = structs.map((s) => s.name).filter((n) => !RUST_ONLY[n] && !resolve(n, defs));
		assert.deepEqual(unmapped, [], "add the schema's identifier, a RUST_RENAMES entry, or a RUST_ONLY reason");
	});

	it("reads only fields the protocol has", () => {
		const missing: string[] = [];
		for (const s of structs) {
			const def = resolve(s.name, defs);
			if (!def || RUST_ONLY[s.name]) continue;
			const props = propertyNames(def, defs);
			for (const f of s.fields) if (!props.has(f)) missing.push(`${s.name}.${f}`);
		}
		assert.deepEqual(missing, []);
	});

	it("HelmEvent reads only fields some event has", () => {
		const s = structs.find((x) => x.name === "HelmEvent");
		const schema = defs.HelmEvent;
		assert.ok(s && schema);
		const props = propertyNames(schema, defs);
		assert.deepEqual(
			s.fields.filter((f) => !props.has(f)),
			[],
		);
	});
});
