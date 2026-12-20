/**
 * Where guided reviews live in an agent's Drive (helmd writes them, atomically):
 *
 *     drive/reviews/<threadId>/<headSha>/guide.json   one author guide per branch head
 *     drive/reviews/<threadId>/<headSha>/assets/      its gallery images, by content hash
 *     drive/reviews/<threadId>/review.json            the user's state: marks, comments, verdict
 *
 * The state is one file per thread, not per head: hunk ids are content hashes, so marks and
 * comments made on an older head still point at the same change after the branch moves.
 * Each guide is a version of the review (`revision`); old ones are kept, never replaced, unless
 * the thread submits again for the same head.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { REVIEW_VERSION, ReviewGuide, ReviewState, type ReviewVersion } from "../../protocol/review.ts";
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

/** Where a version's gallery images are kept (helmd copies them there at submit, `gallery.ts`). */
export function assetsDir(drive: string, threadId: string, head: string): string {
	return join(reviewsDir(drive, threadId), safe(head, "head"), "assets");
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

/**
 * Every stored author guide of the thread, oldest first (by `createdAt`), each with its
 * `revision`: the stored one, else (guides written before versioning) one more than the last.
 */
export function listGuides(drive: string, threadId: string): ReviewGuide[] {
	let names: string[];
	try {
		names = readdirSync(reviewsDir(drive, threadId));
	} catch {
		return [];
	}
	const guides: ReviewGuide[] = [];
	for (const name of names) {
		if (!SAFE.test(name) || name === "review.json") continue;
		const guide = decodeGuide(join(reviewsDir(drive, threadId), name, "guide.json"));
		if (guide) guides.push(guide);
	}
	guides.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
	let last = 0;
	for (const g of guides) {
		g.revision = g.revision !== undefined && g.revision > last ? g.revision : last + 1;
		last = g.revision;
	}
	return guides;
}

/** The versions of a review, oldest first. */
export function versionsOf(guides: readonly ReviewGuide[]): ReviewVersion[] {
	return guides.map((g) => ({ revision: g.revision ?? 0, head: g.head, title: g.title, createdAt: g.createdAt }));
}

/** The author guide stored for `head`, if any (with its revision). */
export function readGuide(drive: string, threadId: string, head: string): ReviewGuide | undefined {
	return listGuides(drive, threadId).find((g) => g.head === head);
}

/** The newest stored guide of any head (by `createdAt`). */
export function latestGuide(drive: string, threadId: string): ReviewGuide | undefined {
	return listGuides(drive, threadId).at(-1);
}

/**
 * Store an author guide as a version: a new head gets the next revision, a resubmit for a head
 * that has a guide keeps that version's number. Returns the guide as stored.
 */
export function writeGuide(drive: string, guide: ReviewGuide): ReviewGuide {
	const guides = listGuides(drive, guide.threadId);
	const same = guides.find((g) => g.head === guide.head);
	const revision = same?.revision ?? (guides.at(-1)?.revision ?? 0) + 1;
	const stored: ReviewGuide = { ...guide, revision };
	writeJsonAtomic(guidePath(drive, guide.threadId, guide.head), stored);
	return stored;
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
