/**
 * Single-instance guard: `run/helmd.pid` is created atomically (link of a temp file, which fails
 * if the target exists). A pid file whose process is gone is stale and is taken over by renaming
 * it away (only one contender's rename succeeds).
 */

import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";

export class DaemonAlreadyRunningError extends Error {
	readonly pid: number | undefined;
	constructor(pid: number | undefined, detail: string) {
		super(`helmd is already running${pid ? ` (pid ${pid})` : ""}: ${detail}`);
		this.name = "DaemonAlreadyRunningError";
		this.pid = pid;
	}
}

export function processAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function readPid(path: string): number | undefined {
	try {
		const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
		return Number.isInteger(pid) ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Take the pid lock or throw DaemonAlreadyRunningError. Returns a release function. */
export function acquirePidLock(path: string, pid = process.pid): () => void {
	const tmp = `${path}.${pid}.tmp`;
	writeFileSync(tmp, `${pid}\n`, { mode: 0o600 });
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				linkSync(tmp, path);
				return () => {
					if (readPid(path) === pid) rmSync(path, { force: true });
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const holder = readPid(path);
			if (holder !== undefined && holder !== pid && processAlive(holder)) {
				throw new DaemonAlreadyRunningError(holder, `pid file ${path}`);
			}
			// Stale (or unreadable while being written): move it aside; a lost race just retries.
			const aside = `${path}.stale.${pid}`;
			try {
				renameSync(path, aside);
			} catch {
				continue; // another contender moved it first
			}
			// Between our read and the rename, a contender may have replaced the stale file with its
			// own live lock. If what we moved is not the stale file we saw, put it back and give up.
			const moved = readPid(aside);
			if (moved !== holder && moved !== undefined && processAlive(moved)) {
				try {
					linkSync(aside, path);
				} catch {
					// path was taken again meanwhile; the live holder still owns its pid file content
				}
				rmSync(aside, { force: true });
				throw new DaemonAlreadyRunningError(moved, `pid file ${path}`);
			}
			rmSync(aside, { force: true });
		}
		throw new DaemonAlreadyRunningError(readPid(path), `could not take ${path}`);
	} finally {
		rmSync(tmp, { force: true });
	}
}

/** Whether something accepts connections on the socket path. */
export function socketAlive(socketPath: string, timeoutMs = 1000): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection(socketPath);
		const done = (alive: boolean): void => {
			clearTimeout(timer);
			socket.destroy();
			resolve(alive);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}
