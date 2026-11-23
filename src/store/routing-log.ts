/**
 * `routing.jsonl`: one RoutingRecord per line (decisions and corrections), append-only.
 */

import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RoutingRecord } from "../protocol/model.ts";
import { ensureDir, readText } from "./fs.ts";

export class RoutingLog {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	append<R extends RoutingRecord>(record: R): R {
		ensureDir(dirname(this.path));
		appendFileSync(this.path, `${JSON.stringify(record)}\n`);
		return record;
	}

	/** The newest `limit` records, oldest first, optionally of one kind. */
	recent(limit = 50, kind?: RoutingRecord["kind"]): RoutingRecord[] {
		const text = readText(this.path);
		if (!text) return [];
		const records: RoutingRecord[] = [];
		for (const line of text.split("\n")) {
			if (line.length === 0) continue;
			try {
				const record = JSON.parse(line) as RoutingRecord;
				if (!kind || record.kind === kind) records.push(record);
			} catch {
				// skip a torn line
			}
		}
		return records.slice(-limit);
	}
}
