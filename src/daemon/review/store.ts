/**
 * Where guided reviews live in an agent's Drive (helmd writes them, atomically):
 *
 *     drive/reviews/<threadId>/<headSha>/guide.json   one author guide per branch head
 *     drive/reviews/<threadId>/review.json            the user's state: marks, comments, verdict
 *
 * The state is one file per thread, not per head: hunk ids are content hashes, so marks and
 * comments made on an older head still point at the same change after the branch moves.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_VERSION, ReviewGuide, ReviewState } from "../../protocol/review.ts";
import { decodeJson } from "../../protocol/schema.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import { Mutex } from "../supervisor/mutex.ts";

const SAFE = /^[A-Za-z0-9_.-]+$/;

function safe(part: string, what: string): string {
	if (!SAFE.test(part) || part === "." || part === "..") throw new Error(`unsafe ${what} for a review path: ${part}`);
	return part;
}

export function reviewsDir(drive: string, threadId: string): string {
	return join(drive, "reviews", safe(threadId, "thread id"));
}

export function guidePath(drive: string, threadId: string, head: string): string {
	return join(reviewsDir(drive, threadId), safe(head, "head"), "guide.json");
}

export function statePath(drive: string, threadId: string): string {
	return join(reviewsDir(drive, threadId), "review.json");
}

function decodeGuide(path: string): ReviewGuide | undefined {
	let raw: unknown;
	try {
		raw = readJson(path);
	} catch {
		return undefined;
	}
	if (raw === undefined) return undefined;
	const r = decodeJson(ReviewGuide, raw);
	return r.ok ? r.value : undefined;
}

/** The author guide stored for `head`, if any. */
export function readGuide(drive: string, threadId: string, head: string): ReviewGuide | undefined {
	return decodeGuide(guidePath(drive, threadId, head));
}

/** The newest stored guide of any head (by `createdAt`). */
export function latestGuide(drive: string, threadId: string): ReviewGuide | undefined {
	let names: string[];
	try {
		names = readdirSync(reviewsDir(drive, threadId));
	} catch {
		return undefined;
	}
	let best: ReviewGuide | undefined;
	for (const name of names) {
		if (!SAFE.test(name) || name === "review.json") continue;
		const guide = decodeGuide(join(reviewsDir(drive, threadId), name, "guide.json"));
		if (guide && (!best || guide.createdAt > best.createdAt)) best = guide;
	}
	return best;
}

export function writeGuide(drive: string, guide: ReviewGuide): string {
	const path = guidePath(drive, guide.threadId, guide.head);
	writeJsonAtomic(path, guide);
	return path;
}

export function emptyState(threadId: string, head: string, now: Date): ReviewState {
	return {
		version: REVIEW_VERSION,
		threadId,
		head,
		reviewedGroups: [],
		reviewedHunks: [],
		comments: [],
		updatedAt: now.toISOString(),
	};
}

/** The thread's review state; an empty one (for `head`) when there is none or it is unreadable. */
export function readState(drive: string, threadId: string, head: string, now: Date = new Date()): ReviewState {
	let raw: unknown;
	try {
		raw = readJson(statePath(drive, threadId));
	} catch {
		raw = undefined;
	}
	if (raw !== undefined) {
		const r = decodeJson(ReviewState, raw);
		if (r.ok) return r.value;
	}
	return emptyState(threadId, head, now);
}

export function writeState(drive: string, state: ReviewState): void {
	writeJsonAtomic(statePath(drive, state.threadId), state);
}

const locks = new Map<string, Mutex>();

/** Serialize read-modify-write of one thread's review files (helmd is the only writer). */
export function withReviewLock<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
	let lock = locks.get(threadId);
	if (!lock) {
		lock = new Mutex();
		locks.set(threadId, lock);
	}
	return lock.run(fn);
}
