/**
 * Rebuildable build output in thread worktrees (docs/DESIGN.md "Thread worktrees"): Cargo
 * `target/` directories, which grow to gigabytes per worktree. helmd deletes them when a thread is
 * archived (`dropBuildOutput` in supervisor/handlers.ts), `helm worktrees --prune-build` does the same for archived
 * threads' worktrees on demand, and `helm doctor` sums them (`measureBuildOutput`).
 *
 * Deletion never touches source files, branches or the worktree itself, only `target/` dirs that
 * Cargo made (a `CACHEDIR.TAG` inside or a `Cargo.toml` beside), found a few levels down, never
 * through a symlink, `node_modules` or `.git`. Each is first renamed into `<worktrees>/.trash/`
 * (atomic: a build that starts in a reused worktree finds no target and rebuilds from scratch),
 * then removed by a low-priority `rm`.
 */

import { execFile, spawn } from "node:child_process";
import { type Dirent, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, statfsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

/** How deep under a worktree `target/` dirs are looked for (`sidecar/target` is depth 2). */
export const BUILD_SCAN_DEPTH = 3;
const SKIP = new Set(["node_modules", ".git"]);
/** Trash entries older than this are left over from an earlier run and removed again. */
const TRASH_STALE_MS = 60 * 60 * 1000;

/** `child` resolves (symlinks followed) to a path strictly inside `root`. */
export function isStrictlyInside(root: string, child: string): boolean {
	let r: string;
	let c: string;
	try {
		r = realpathSync(root);
		c = realpathSync(child);
	} catch {
		return false;
	}
	const rel = relative(r, c);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Cargo `target/` dirs under `dir`, to `depth` levels; not descending into them, symlinks, `node_modules` or `.git`. */
export function findBuildDirs(dir: string, depth = BUILD_SCAN_DEPTH): string[] {
	const out: string[] = [];
	const walk = (at: string, level: number): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(at, { withFileTypes: true });
		} catch {
			return;
		}
		const names = new Set(entries.map((e) => e.name));
		for (const entry of entries) {
			if (!entry.isDirectory() || SKIP.has(entry.name)) continue; // a symlink is not isDirectory()
			const path = join(at, entry.name);
			if (entry.name === "target" && (names.has("Cargo.toml") || existsSync(join(path, "CACHEDIR.TAG")))) {
				out.push(path);
				continue;
			}
			if (level < depth) walk(path, level + 1);
		}
	};
	walk(dir, 1);
	return out;
}

/** The thread facts the guards need (a protocol `Thread` fits). */
export interface WorktreeUser {
	id: string;
	state: string;
	cwd: string;
	worktree?: { path: string; repo: string } | undefined;
}

/**
 * Why the build output of `thread`'s worktree must stay, or undefined when it may go: the thread
 * has its own Helm worktree (not a user checkout or a scratch dir), inside `worktreesRoot`, and no
 * other thread that is not archived works in it.
 */
export function pruneRefusal(
	thread: WorktreeUser,
	others: readonly WorktreeUser[],
	worktreesRoot: string,
): string | undefined {
	const wt = thread.worktree;
	if (!wt) return "no worktree of its own";
	if (!existsSync(wt.path)) return "worktree is gone";
	if (!isStrictlyInside(worktreesRoot, wt.path)) return `${wt.path} is outside ${worktreesRoot}`;
	if (isStrictlyInside(wt.path, wt.repo) || realOr(wt.path) === realOr(wt.repo)) return "worktree is the repository";
	const mine = realOr(wt.path);
	for (const other of others) {
		if (other.id === thread.id || other.state === "archived") continue;
		const uses = [other.cwd, other.worktree?.path].filter((p): p is string => !!p);
		if (uses.some((p) => realOr(p) === mine || isStrictlyInside(mine, p))) return `${other.id} still uses it`;
	}
	return undefined;
}

function realOr(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** Size of a directory in bytes (`du -sk`), or undefined when it takes over `timeoutMs` or fails. */
export function duBytes(path: string, timeoutMs = 60_000): Promise<number | undefined> {
	return new Promise((resolve) => {
		execFile("du", ["-sk", "--", path], { timeout: timeoutMs }, (error, stdout) => {
			const kb = Number.parseInt(String(stdout).trim().split(/\s/)[0] ?? "", 10);
			resolve(error || !Number.isFinite(kb) ? undefined : kb * 1024);
		});
	});
}

/** `nice -n 19 rm -rf -- path`: resolves with the error text on failure, undefined on success. */
function lowPriorityRemove(path: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = spawn("nice", ["-n", "19", "rm", "-rf", "--", path], { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			if (stderr.length < 2000) stderr += String(chunk);
		});
		child.on("error", (error) => resolve(error.message));
		child.on("close", (code) => resolve(code === 0 ? undefined : stderr.trim() || `rm exited ${code}`));
	});
}

export interface PruneResult {
	/** The `target/` dirs taken out of the worktree. */
	dirs: string[];
	/** Bytes freed, when `du` measured them in time. */
	bytes?: number;
	/** Failures (a rename or rm that did not work). */
	errors: string[];
}

/**
 * Move the build dirs of `worktree` into the trash and delete them (also stale trash entries
 * from an earlier run). Call only after `pruneRefusal` said yes. Never throws.
 */
export async function pruneBuildOutput(worktree: string, worktreesRoot: string): Promise<PruneResult> {
	const trash = join(worktreesRoot, ".trash");
	const result: PruneResult = { dirs: [], errors: [] };
	const doomed: string[] = [];
	for (const dir of findBuildDirs(worktree)) {
		if (!isStrictlyInside(worktreesRoot, dir) || !isStrictlyInside(worktree, dir)) continue;
		const to = join(trash, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${basename(dirname(dir))}`);
		try {
			mkdirSync(trash, { recursive: true });
			renameSync(dir, to);
			doomed.push(to);
		} catch (error) {
			// Another volume, or a race: delete it where it is.
			if (!existsSync(dir)) continue;
			doomed.push(dir);
			result.errors.push(`could not move ${dir} to the trash (${(error as Error).message}); deleting in place`);
		}
		result.dirs.push(dir);
	}
	doomed.push(...staleTrash(trash));
	let bytes = 0;
	let measured = true;
	for (const path of doomed) {
		const size = await duBytes(path);
		if (size === undefined) measured = false;
		else bytes += size;
		const error = await lowPriorityRemove(path);
		if (error) result.errors.push(`rm ${path}: ${error}`);
	}
	if (measured && doomed.length > 0) result.bytes = bytes;
	return result;
}

function staleTrash(trash: string): string[] {
	let names: string[];
	try {
		names = readdirSync(trash);
	} catch {
		return [];
	}
	const now = Date.now();
	return names
		.filter((n) => {
			const at = Number.parseInt(n, 10);
			return Number.isFinite(at) && now - at > TRASH_STALE_MS;
		})
		.map((n) => join(trash, n));
}

// ------------------------------------------------------------------ measuring (helm doctor)

/** Warn when worktree build output is at least this large. */
export const BUILD_WARN_BYTES = 50 * 1024 ** 3;
/** …or when the disk has less than this share free and the build output is at least `BUILD_LOW_DISK_MIN_BYTES`. */
export const LOW_DISK_FREE_SHARE = 0.1;
export const BUILD_LOW_DISK_MIN_BYTES = 1024 ** 3;

export interface BuildOutputSize {
	/** Build dirs found. */
	dirs: number;
	/** Bytes measured (a lower bound when `partial`). */
	bytes: number;
	/** `du` ran out of time before every dir was measured. */
	partial: boolean;
	/** Free and total bytes of the disk holding the worktrees, when known. */
	disk?: { free: number; size: number };
}

/**
 * Sum the Cargo `target/` dirs of every worktree under `worktreesRoot` (`<root>/<agent>/<slug>`):
 * one `du -sk` over all of them, stopped after `timeoutMs` (what it measured by then counts).
 */
export async function measureBuildOutput(worktreesRoot: string, timeoutMs = 5_000): Promise<BuildOutputSize> {
	const dirs: string[] = [];
	for (const agent of safeDirs(worktreesRoot)) {
		if (agent.startsWith(".")) continue;
		for (const slug of safeDirs(join(worktreesRoot, agent)))
			dirs.push(...findBuildDirs(join(worktreesRoot, agent, slug)));
	}
	const trash = join(worktreesRoot, ".trash");
	if (existsSync(trash)) dirs.push(trash);
	const out: BuildOutputSize = { dirs: dirs.length, bytes: 0, partial: false };
	try {
		const s = statfsSync(worktreesRoot);
		out.disk = { free: s.bavail * s.bsize, size: s.blocks * s.bsize };
	} catch {
		// no worktrees root yet
	}
	if (dirs.length === 0) return out;
	await new Promise<void>((resolve) => {
		const child = spawn("du", ["-sk", "--", ...dirs], { stdio: ["ignore", "pipe", "ignore"] });
		let buffer = "";
		let done = 0;
		const timer = setTimeout(() => {
			out.partial = true;
			child.kill();
		}, timeoutMs);
		child.stdout.on("data", (chunk) => {
			buffer += String(chunk);
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				const kb = Number.parseInt(line, 10);
				if (Number.isFinite(kb)) {
					out.bytes += kb * 1024;
					done++;
				}
			}
		});
		const finish = () => {
			clearTimeout(timer);
			if (done < dirs.length) out.partial = true;
			resolve();
		};
		child.on("error", finish);
		child.on("close", finish);
	});
	return out;
}

function safeDirs(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name);
	} catch {
		return [];
	}
}

export function formatBytes(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
	if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
	return `${Math.round(bytes / 1024)} KB`;
}

/** The doctor line for `measureBuildOutput`'s result. */
export function buildOutputCheck(size: BuildOutputSize): { level: "ok" | "warn"; detail: string } {
	const amount = `${size.partial ? "at least " : ""}${formatBytes(size.bytes)} in ${size.dirs} Cargo target dir${size.dirs === 1 ? "" : "s"}`;
	const freeShare = size.disk && size.disk.size > 0 ? size.disk.free / size.disk.size : undefined;
	const disk = size.disk ? `; ${formatBytes(size.disk.free)} free on the disk` : "";
	const lowDisk = freeShare !== undefined && freeShare < LOW_DISK_FREE_SHARE;
	if (size.bytes >= BUILD_WARN_BYTES || (lowDisk && size.bytes >= BUILD_LOW_DISK_MIN_BYTES)) {
		return {
			level: "warn",
			detail: `${amount}${disk}; helm worktrees --prune-build deletes the build output of archived threads' worktrees`,
		};
	}
	if (size.dirs === 0) return { level: "ok", detail: "no Cargo target dirs in thread worktrees" };
	return { level: "ok", detail: `${amount}${disk}` };
}
