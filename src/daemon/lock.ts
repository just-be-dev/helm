/**
 * Single-instance guard: `run/helmd.pid` is created atomically (link of a temp file, which fails
 * if the target exists). A pid file whose process is gone is stale and is taken over by renaming
 * it away (only one contender's rename succeeds). A pid survives a crash or a reboot and may be
 * reused by an unrelated process, so a live holder only counts when it looks like a helmd.
 */

import { execFileSync } from "node:child_process";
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

/**
 * Whether a live pid may be a helmd: its command line (from `ps`) names helmd's entry point
 * (`daemon/main.ts` or `daemon/main.js`). When `ps` cannot be run, assume it may be
 * (refusing to start is the safe side); when `ps` finds no such process, it is not.
 */
export function mayBeHelmd(pid: number): boolean {
	let command: string;
	try {
		command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		});
	} catch (error) {
		// ps exits 1 when the process does not exist; anything else (no ps, timeout): unsure.
		return (error as { status?: number | null }).status !== 1;
	}
	return /daemon[/\\]main\.[cm]?[jt]s\b/.test(command);
}

/** A pid file holder that blocks startup: alive and possibly a helmd. */
function liveHelmd(pid: number): boolean {
	return processAlive(pid) && mayBeHelmd(pid);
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
			if (holder !== undefined && holder !== pid && liveHelmd(holder)) {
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

/**
 * What a connection attempt to the socket path found: `alive` (it connected), `dead` (refused, or
 * no socket file: nothing listens), or `timeout` (no answer either way in time). A timeout is not
 * proof that nothing listens: a busy process (the caller's own event loop included, e.g. a test
 * that runs a fake helmd in-process) can miss the deadline although the connect succeeded.
 */
export type SocketProbe = "alive" | "dead" | "timeout";

export function probeSocket(socketPath: string, timeoutMs = 1000): Promise<SocketProbe> {
	return new Promise((resolve) => {
		const socket = createConnection(socketPath);
		const done = (result: SocketProbe): void => {
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => done("timeout"), timeoutMs);
		socket.once("connect", () => done("alive"));
		socket.once("error", () => done("dead"));
	});
}

/** Whether something accepts connections on the socket path (a timeout counts as no). */
export async function socketAlive(socketPath: string, timeoutMs = 1000): Promise<boolean> {
	return (await probeSocket(socketPath, timeoutMs)) === "alive";
}
