/**
 * Size limits for helmd's append-only files (`events.jsonl`, `routing.jsonl`, `run/helmd.log`).
 *
 * The JSONL logs are *compacted*: when a file passes `maxBytes`, its newest whole lines (at most
 * `keepBytes`) stay in place and everything older moves to `<name>.1.jsonl`, replacing the
 * previous archive. Keeping the tail in the file means `events.jsonl` still starts at a known seq
 * and goes on from there, and the newest routing records (corrections, the decision `/reroute`
 * needs) stay where helmd reads them. So each file stays below `maxBytes` plus its archive below
 * `maxBytes`.
 *
 * `helmd.log` is rotated by copy and truncate, because helmd's own stdout and stderr are an
 * O_APPEND descriptor on that file (`ensureDaemon`): renaming it would send them to the archive.
 */

import { closeSync, copyFileSync, ftruncateSync, openSync, readFileSync, statSync } from "node:fs";
import { isNotFound, writeFileAtomic } from "./fs.ts";

export interface CompactLimits {
	/** Compact when the file is larger than this. */
	maxBytes: number;
	/** Keep at most this many bytes of the newest whole lines. */
	keepBytes: number;
}

/** events.jsonl: compact at 32 MB, keep the newest 8 MB (tens of thousands of events). */
export const EVENTS_LIMITS: CompactLimits = { maxBytes: 32 * 1024 * 1024, keepBytes: 8 * 1024 * 1024 };
/** routing.jsonl: compact at 8 MB, keep the newest 2 MB. */
export const ROUTING_LIMITS: CompactLimits = { maxBytes: 8 * 1024 * 1024, keepBytes: 2 * 1024 * 1024 };
/** helmd.log: rotate to helmd.1.log at 10 MB. */
export const LOG_MAX_BYTES = 10 * 1024 * 1024;

/** `events.jsonl` → `events.1.jsonl`, `helmd.log` → `helmd.1.log`. */
export function archivePath(path: string): string {
	const dot = path.lastIndexOf(".");
	const slash = path.lastIndexOf("/");
	return dot > slash ? `${path.slice(0, dot)}.1${path.slice(dot)}` : `${path}.1`;
}

export function fileSize(path: string): number {
	try {
		return statSync(path).size;
	} catch (error) {
		if (isNotFound(error)) return 0;
		throw error;
	}
}

/**
 * Compact a JSONL file to its newest lines when it is larger than `limits.maxBytes`. Returns the
 * new size, or `undefined` when nothing was done. A torn last line is dropped. The newest line is
 * always kept, however long.
 */
export function compactJsonl(path: string, limits: CompactLimits): number | undefined {
	if (fileSize(path) <= limits.maxBytes) return undefined;
	const buf = readFileSync(path);
	// Only whole lines: end at the last newline.
	const end = buf.lastIndexOf(0x0a) + 1;
	// Start after a newline so that at most keepBytes remain.
	let start = Math.max(0, end - limits.keepBytes);
	if (start > 0) {
		const nl = buf.indexOf(0x0a, start - 1);
		start = nl < 0 || nl + 1 > end ? end : nl + 1;
	}
	// Always keep the newest line (an event log continues its seq from it).
	if (start >= end && end > 0) start = buf.lastIndexOf(0x0a, end - 2) + 1;
	writeFileAtomic(archivePath(path), buf.subarray(0, start), { mode: 0o600 });
	const tail = buf.subarray(start, end);
	writeFileAtomic(path, tail, { mode: 0o600 });
	return tail.length;
}

/** Copy a log file to its archive and truncate it, when it is larger than `maxBytes`. */
export function rotateLogFile(path: string, maxBytes: number): boolean {
	if (fileSize(path) <= maxBytes) return false;
	copyFileSync(path, archivePath(path));
	const fd = openSync(path, "r+");
	try {
		ftruncateSync(fd, 0);
	} finally {
		closeSync(fd);
	}
	return true;
}
