import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeJson, mergeJsonl } from "../../src/state/merge-drivers.ts";

const jsonl = (...ids: (string | object)[]) =>
	ids.map((x) => JSON.stringify(typeof x === "string" ? { id: x } : x)).join("\n") + (ids.length ? "\n" : "");

describe("mergeJsonl", () => {
	it("unions two forked tails by entry id, each entry once", () => {
		const base = jsonl("h", "1");
		const ours = jsonl("h", "1", "a", "same", "b");
		const theirs = jsonl("h", "1", "same", "c");
		assert.equal(mergeJsonl(base, ours, theirs), jsonl("h", "1", "a", "same", "b", "c"));
	});

	it("keeps a reused id with other content (two machines numbering their logs alike)", () => {
		const out = mergeJsonl(jsonl("1"), jsonl("1", { id: "e2", t: "a" }), jsonl("1", { id: "e2", t: "b" }));
		assert.equal(out, jsonl("1", { id: "e2", t: "a" }, { id: "e2", t: "b" }));
	});

	it("drops entries one side removed (a compacted log) and heals earlier duplicates", () => {
		assert.equal(mergeJsonl(jsonl("1", "2", "3"), jsonl("3", "4"), jsonl("1", "2", "3", "5")), jsonl("3", "4", "5"));
		assert.equal(mergeJsonl("", jsonl("1", "1", "2"), jsonl("2", "3")), jsonl("1", "2", "3"));
	});

	it("treats lines without an id, or not JSON, as whole lines; tolerates a missing final newline", () => {
		assert.equal(mergeJsonl("x\n", "x\ny\n", 'x\n{"k":1}'), 'x\ny\n{"k":1}\n');
	});
});

describe("mergeJson", () => {
	it("merges objects key by key and records by id", () => {
		const base = { a: 1, list: [{ id: "x", v: 1 }], tags: ["p"] };
		const ours = { a: 2, list: [{ id: "x", v: 1, extra: true }, { id: "y" }], tags: ["p", "q"] };
		const theirs = { a: 1, b: 3, list: [{ id: "x", v: 2 }, { id: "z" }], tags: [] };
		assert.deepEqual(mergeJson(base, ours, theirs), {
			value: { a: 2, b: 3, list: [{ id: "x", v: 2, extra: true }, { id: "y" }, { id: "z" }], tags: ["q"] },
			conflicts: 0,
		});
	});

	it("resolves a value both changed by the record's timestamp, else ours", () => {
		const base = { records: [{ itemId: "i", text: "0", updatedAt: "2026-01-01" }] };
		const ours = { records: [{ itemId: "i", text: "ours", updatedAt: "2026-01-02" }] };
		const theirs = { records: [{ itemId: "i", text: "theirs", updatedAt: "2026-01-03" }] };
		assert.deepEqual(mergeJson(base, ours, theirs).value, theirs);
		assert.equal(mergeJson(base, ours, theirs).conflicts, 2);
		assert.deepEqual(mergeJson({ s: 1 }, { s: 2 }, { s: 3 }), { value: { s: 2 }, conflicts: 1 });
	});

	it("keeps a record one side changed and the other removed; merges files new on both sides", () => {
		const base = [{ id: "a", v: 1 }, { id: "b" }];
		assert.deepEqual(mergeJson(base, [{ id: "a", v: 2 }, { id: "b" }], [{ id: "b" }]).value, [
			{ id: "a", v: 2 },
			{ id: "b" },
		]);
		assert.deepEqual(mergeJson(undefined, { a: 1 }, { b: 2 }).value, { a: 1, b: 2 });
	});
});
