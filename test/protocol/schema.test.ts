/**
 * The protocol schemas against real data and their mirrors:
 * - every record in `test/fixtures/protocol/` (scrubbed copies of `~/.helm`, see
 *   `scripts/protocol-fixtures.ts`) decodes with no unknown key and encodes back to the same JSON;
 * - `docs/protocol.schema.json` is what the schemas generate (`mise run protocol:gen`);
 * - `blood/protocol/gen.blood`, the app's types, too.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import * as Schema from "effect/Schema";
import { Artifact, ArtifactComment, DecisionsFile, OutputFile } from "../../src/protocol/artifacts.ts";
import { HelmConfigFile } from "../../src/protocol/config.ts";
import { HelmEvent } from "../../src/protocol/events.ts";
import { protocolJsonSchema, protocolJsonSchemaText } from "../../src/protocol/json-schema.ts";
import { protocolBloodText } from "../../scripts/protocol-blood/generate.ts";
import { Agent, Digest, ModelRef, NeedsYouRecord, RoutingRecord, Schedule, Thread } from "../../src/protocol/model.ts";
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
	agent: Agent,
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
	it("is up to date (run `mise run protocol:gen`)", () => {
		const committed = readFileSync(new URL("docs/protocol.schema.json", root), "utf8");
		assert.equal(committed, protocolJsonSchemaText());
	});
});

describe("protocol schemas: blood/protocol/gen.blood", () => {
	it("is up to date (run `mise run protocol:gen`)", () => {
		const committed = readFileSync(new URL("blood/protocol/gen.blood", root), "utf8");
		assert.equal(committed, protocolBloodText(protocolJsonSchema()));
	});
});
