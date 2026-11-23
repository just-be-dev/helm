import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFileLogger } from "../../src/daemon/log.ts";
import { EventLog } from "../../src/store/event-log.ts";
import { archivePath, compactJsonl, fileSize } from "../../src/store/rotate.ts";
import { RoutingLog } from "../../src/store/routing-log.ts";
import { tempHome } from "../helpers.ts";

const lines = (path: string): string[] => readFileSync(path, "utf8").split("\n").filter(Boolean);

describe("log size limits", () => {
	it("compactJsonl keeps the newest whole lines and moves the rest to <name>.1.jsonl", () => {
		const { home, cleanup } = tempHome();
		try {
			const path = join(home, "x.jsonl");
			writeFileSync(path, Array.from({ length: 100 }, (_, i) => `{"n":${i}}\n`).join("") + '{"torn');
			assert.equal(compactJsonl(path, { maxBytes: 10_000, keepBytes: 100 }), undefined, "below the limit");
			const size = compactJsonl(path, { maxBytes: 500, keepBytes: 100 });
			assert.ok(size !== undefined && size <= 100);
			const kept = lines(path);
			assert.equal(kept.at(-1), '{"n":99}', "the torn line is dropped, the newest kept");
			assert.ok(kept.every((l) => JSON.parse(l)));
			const archived = lines(archivePath(path));
			assert.equal(archived[0], '{"n":0}');
			assert.equal(archived.length + kept.length, 100);
			// A single line longer than keepBytes is still kept.
			writeFileSync(path, `{"a":"${"x".repeat(300)}"}\n{"b":"${"y".repeat(300)}"}\n`);
			compactJsonl(path, { maxBytes: 100, keepBytes: 50 });
			assert.deepEqual(
				lines(path).map((l) => Object.keys(JSON.parse(l))),
				[["b"]],
			);
		} finally {
			cleanup();
		}
	});

	it("events.jsonl is compacted as it grows; seq continues, oldestSeq moves, a replay starts at the oldest kept", () => {
		const { home, cleanup } = tempHome();
		try {
			const path = join(home, "events.jsonl");
			const limits = { maxBytes: 4_000, keepBytes: 1_000 };
			const log = new EventLog(path, { memoryEvents: 5, limits });
			for (let i = 0; i < 200; i++) log.append({ type: "daemon.stopping", reason: `r${i}` });
			assert.equal(log.headSeq, 200);
			assert.ok(fileSize(path) <= limits.maxBytes);
			assert.ok(log.oldestSeq > 1 && log.oldestSeq <= 200);
			const replay = log.readSince(0);
			assert.equal(replay[0]?.seq, log.oldestSeq);
			assert.equal(replay.at(-1)?.seq, 200);
			// After a restart, the seq goes on from the kept tail.
			const again = new EventLog(path, { limits });
			assert.equal(again.headSeq, 200);
			assert.equal(again.oldestSeq, log.oldestSeq);
			assert.equal(again.append({ type: "daemon.stopping", reason: "next" }).seq, 201);
		} finally {
			cleanup();
		}
	});

	it("an events.jsonl written before compaction existed is compacted when helmd starts", () => {
		const { home, cleanup } = tempHome();
		try {
			const path = join(home, "events.jsonl");
			const old = new EventLog(path, { limits: { maxBytes: 1e9, keepBytes: 1e9 } });
			for (let i = 0; i < 100; i++) old.append({ type: "daemon.stopping", reason: `r${i}` });
			const log = new EventLog(path, { limits: { maxBytes: 2_000, keepBytes: 500 } });
			assert.equal(log.headSeq, 100);
			assert.ok(fileSize(path) <= 500);
			assert.ok(log.oldestSeq > 1);
		} finally {
			cleanup();
		}
	});

	it("routing.jsonl keeps its newest records past the limit", () => {
		const { home, cleanup } = tempHome();
		try {
			const path = join(home, "routing.jsonl");
			const log = new RoutingLog(path, { limits: { maxBytes: 3_000, keepBytes: 1_000 } });
			for (let i = 0; i < 100; i++) {
				log.append({
					kind: "decision",
					time: new Date().toISOString(),
					messageId: `m${i}`,
					text: "hello",
					step: "address",
					target: "board",
				});
			}
			assert.ok(fileSize(path) <= 3_000);
			assert.equal(log.recent(1)[0]?.kind === "decision" && log.recent(1)[0]?.messageId, "m99");
			assert.ok(lines(archivePath(path)).length > 0);
		} finally {
			cleanup();
		}
	});

	it("helmd.log is copied to helmd.1.log and truncated past its limit, also counting writes from other loggers", () => {
		const { home, cleanup } = tempHome();
		try {
			const path = join(home, "helmd.log");
			appendFileSync(path, "stderr line from an earlier start\n");
			const log = createFileLogger({ path, maxBytes: 2_000 });
			const child = log.child("supervisor");
			for (let i = 0; i < 40; i++) (i % 2 ? log : child).info(`record ${i} ${"x".repeat(40)}`);
			assert.ok(fileSize(path) <= 2_000);
			assert.match(readFileSync(archivePath(path), "utf8"), /stderr line from an earlier start/u);
			assert.match(readFileSync(path, "utf8"), /record 39/u);
		} finally {
			cleanup();
		}
	});
});
