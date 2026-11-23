/**
 * Atomic file writes: write a temp file in the same directory, fsync, rename over the target.
 * A reader never sees a half-written file, and a crash leaves either the old or the new file.
 */

import { randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
	type Mode,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export function ensureDir(path: string, mode?: Mode): void {
	mkdirSync(path, mode === undefined ? { recursive: true } : { recursive: true, mode });
}

export function writeFileAtomic(path: string, data: string | Uint8Array, options: { mode?: Mode } = {}): void {
	const dir = dirname(path);
	ensureDir(dir);
	const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(tmp, "w", options.mode ?? 0o644);
		writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, path);
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		rmSync(tmp, { force: true });
		throw error;
	}
}

export function writeJsonAtomic(path: string, value: unknown, options: { mode?: Mode } = {}): void {
	writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

function isNotFound(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Read a JSON file; `undefined` when it does not exist. Throws on malformed JSON. */
export function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
}

/** Read a text file; `undefined` when it does not exist. */
export function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
}

export { isNotFound };
