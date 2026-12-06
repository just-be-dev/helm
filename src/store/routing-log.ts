/**
 * `routing.jsonl`: one RoutingRecord per line (decisions and corrections), append-only.
 *
 * A torn last line (helmd killed mid-write) is skipped on read, and the first append after a
 * start begins on a fresh line, so the torn line does not swallow the next record.
 *
 * Past `limits.maxBytes` (default 8 MB) the file is compacted: the newest records stay (they hold
 * the recent corrections and the decisions `/reroute` looks up), older ones move to
 * `routing.1.jsonl`.
 */

import { appendFileSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import type { RoutingRecord } from "../protocol/model.ts";
import { ensureDir, isNotFound, readText } from "./fs.ts";
import { LegacyIds } from "./migrate-agents.ts";
import { type CompactLimits, compactJsonl, fileSize, ROUTING_LIMITS } from "./rotate.ts";

export class RoutingLog {
	readonly path: string;
	/** Whether the file's end was checked for a torn line (once per process). */
	private checkedEnd = false;
	private readonly limits: CompactLimits;
	private size: number | undefined;

	constructor(path: string, options: { limits?: CompactLimits } = {}) {
		this.path = path;
		this.limits = options.limits ?? ROUTING_LIMITS;
	}

	append<R extends RoutingRecord>(record: R): R {
		ensureDir(dirname(this.path));
		const lead = !this.checkedEnd && !endsWithNewline(this.path) ? "\n" : "";
		const line = `${lead}${JSON.stringify(record)}\n`;
		this.size ??= fileSize(this.path);
		appendFileSync(this.path, line);
		this.checkedEnd = true;
		this.size += Buffer.byteLength(line);
		if (this.size > this.limits.maxBytes) {
			try {
				compactJsonl(this.path, this.limits);
			} catch {
				// leave the file as it is; try again after the next append
			}
			this.size = fileSize(this.path);
		}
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
				let record = JSON.parse(line) as RoutingRecord;
				// Lines from before the agents rename name an agent's own thread `<id>-captain`.
				if (LegacyIds.mayHold(line)) record = new LegacyIds(dirname(this.path)).upgrade(record);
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
