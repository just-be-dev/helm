/**
 * `routing.jsonl`: one RoutingRecord per line (decisions and corrections), append-only.
 *
 * A torn last line (helmd killed mid-write) is skipped on read, and the first append after a
 * start begins on a fresh line, so the torn line does not swallow the next record.
 */

import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import type { RoutingRecord } from "../protocol/model.ts";
import { ensureDir, isNotFound, readText } from "./fs.ts";

export class RoutingLog {
	readonly path: string;
	/** Whether the file's end was checked for a torn line (once per process). */
	private checkedEnd = false;

	constructor(path: string) {
		this.path = path;
	}

	append<R extends RoutingRecord>(record: R): R {
		ensureDir(dirname(this.path));
		const lead = !this.checkedEnd && !endsWithNewline(this.path) ? "\n" : "";
		appendFileSync(this.path, `${lead}${JSON.stringify(record)}\n`);
		this.checkedEnd = true;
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

/** True when the file is missing, empty, or ends with a newline. */
function endsWithNewline(path: string): boolean {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (error) {
		if (isNotFound(error)) return true;
		throw error;
	}
	try {
		const size = fstatSync(fd).size;
		if (size === 0) return true;
		const buf = Buffer.alloc(1);
		readSync(fd, buf, 0, 1, size - 1);
		return buf[0] === 0x0a;
	} finally {
		closeSync(fd);
	}
}
