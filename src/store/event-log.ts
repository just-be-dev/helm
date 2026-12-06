/**
 * The append-only event log, `events.jsonl`. helmd is the only writer. Each line is one
 * HelmEvent; `seq` starts at 1 and increases by one per event, across restarts.
 *
 * A torn last line (helmd killed mid-write) is skipped on read and the next append starts on a
 * fresh line.
 *
 * The file is compacted when it passes `limits.maxBytes` (default 32 MB; also at start, for a file
 * written before compaction existed): the newest events stay, older ones move to
 * `events.1.jsonl`. `oldestSeq` says where the file now starts, so a client resuming from an older
 * seq can tell that it missed events (it gets every event that is still there).
 */

import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname } from "node:path";
import type { HelmEvent, HelmEventInput } from "../protocol/events.ts";
import { ensureDir, isNotFound } from "./fs.ts";
import { LegacyIds } from "./migrate-agents.ts";
import { renameLegacyProfileFields } from "./profiles.ts";
import { type CompactLimits, compactJsonl, EVENTS_LIMITS, fileSize } from "./rotate.ts";

export interface EventLogOptions {
	/** Events kept in memory for fast replay. Older ones are read from the file. Default 2000. */
	memoryEvents?: number;
	/** When to compact the file. Default `EVENTS_LIMITS` (32 MB, keep 8 MB). */
	limits?: CompactLimits;
}

export class EventLog {
	readonly path: string;
	private seq = 0;
	private readonly recent: HelmEvent[] = [];
	private readonly memoryEvents: number;
	private needsNewline = false;
	private readonly limits: CompactLimits;
	private size = 0;
	private oldest = 0;

	constructor(path: string, options: EventLogOptions = {}) {
		this.path = path;
		this.memoryEvents = options.memoryEvents ?? 2000;
		this.limits = options.limits ?? EVENTS_LIMITS;
		ensureDir(dirname(path));
		compactJsonl(path, this.limits);
		this.load();
	}

	/** Seq of the newest event (0 when empty). */
	get headSeq(): number {
		return this.seq;
	}

	/**
	 * Seq of the oldest event still in the file (0 when empty). Events before it were compacted
	 * away; a replay from an earlier seq starts here.
	 */
	get oldestSeq(): number {
		return this.oldest;
	}

	/** Assign seq and time, append to the file, and return the stored event. */
	append(input: HelmEventInput): HelmEvent {
		const event = { ...input, seq: this.seq + 1, time: input.time ?? new Date().toISOString() } as HelmEvent;
		const line = `${this.needsNewline ? "\n" : ""}${JSON.stringify(event)}\n`;
		appendFileSync(this.path, line);
		this.needsNewline = false;
		this.seq = event.seq;
		if (this.oldest === 0) this.oldest = event.seq;
		this.recent.push(event);
		if (this.recent.length > this.memoryEvents) this.recent.splice(0, this.recent.length - this.memoryEvents);
		this.size += Buffer.byteLength(line);
		if (this.size > this.limits.maxBytes) this.compact();
		return event;
	}

	private compact(): void {
		try {
			compactJsonl(this.path, this.limits);
		} catch {
			// a failed compaction leaves the file as it was; try again after the next append
		}
		this.size = fileSize(this.path);
		this.oldest = this.readFile()[0]?.seq ?? this.seq;
	}

	/** Events with seq > sinceSeq, oldest first, at most `limit` (the oldest ones). */
	readSince(sinceSeq: number, limit = Number.POSITIVE_INFINITY): HelmEvent[] {
		if (sinceSeq >= this.seq) return [];
		const first = this.recent[0];
		let events: HelmEvent[];
		if (first && first.seq <= sinceSeq + 1) {
			events = this.recent.filter((e) => e.seq > sinceSeq);
		} else {
			events = this.readFile().filter((e) => e.seq > sinceSeq);
		}
		return events.length > limit ? events.slice(0, limit) : events;
	}

	private readFile(): HelmEvent[] {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch (error) {
			if (isNotFound(error)) return [];
			throw error;
		}
		const events: HelmEvent[] = [];
		const legacy = new LegacyIds(dirname(this.path)); // lazy: reads nothing until used
		for (const line of text.split("\n")) {
			if (line.length === 0) continue;
			try {
				let event = JSON.parse(line) as HelmEvent;
				// Lines from before the agents rename name an agent's own thread `<id>-captain`.
				if (LegacyIds.mayHold(line)) event = legacy.upgrade(event);
				if (event.type === "captain.changed" && event.captain && typeof event.captain === "object") {
					// SAFETY: only renames the legacy charter fields of the record; its shape is unchanged.
					event.captain = renameLegacyProfileFields(
						event.captain as unknown as Record<string, unknown>,
					) as unknown as typeof event.captain;
				}
				if (typeof event.seq === "number") events.push(event);
			} catch {
				// torn or corrupt line: skip
			}
		}
		return events;
	}

	private load(): void {
		const events = this.readFile();
		const last = events.at(-1);
		this.seq = last ? last.seq : 0;
		this.oldest = events[0]?.seq ?? 0;
		this.size = fileSize(this.path);
		this.recent.push(...events.slice(-this.memoryEvents));
		this.needsNewline = !endsWithNewline(this.path);
	}
}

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
