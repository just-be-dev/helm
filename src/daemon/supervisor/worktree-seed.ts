/**
 * Seeding a new thread worktree with the ignored dependency and build directories of its source
 * checkout (`node_modules`, Cargo `target`), as copy-on-write clones: the worktree gets them in
 * well under a second and they share disk blocks with the source until one side writes.
 *
 * Rules (docs/DESIGN.md "Worktree seeding"):
 * - Only a real clone: APFS `clonefileat(2)` (never a copy) on pieces of at most
 *   `CLONE_PIECE_ENTRIES` entries, or `cp --reflink=always` on Linux. Where neither works (another filesystem, another volume, a
 *   platform without either) nothing is copied.
 * - Only directories git ignores in the source, that exist there as real directories and are
 *   absent in the worktree.
 * - A `node_modules` only when its lockfile is byte-identical in the source checkout and the
 *   worktree's base commit; otherwise the thread installs as before.
 * - Never fails worktree creation: every problem becomes a "skipped" or "failed" outcome.
 *
 * Which directories: `.helm/worktree.json` in the worktree (so from the base commit), else
 * detected from tracked files: `node_modules` next to each `package.json` that has a lockfile in
 * its directory or an ancestor, `target` next to each `Cargo.toml`.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { runGroup } from "./run-group.ts";
import { errorMessage } from "./util.ts";
import { findOnPath, git } from "./worktrees.ts";

export const SEED_CONFIG_PATH = ".helm/worktree.json";

/** Lockfiles that pin a `node_modules`, in the order they are looked for in a directory. */
export const LOCKFILES = [
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
] as const;

/** A directory to clone, relative to the repository root (posix separators). */
export interface SeedDir {
	path: string;
	/** Files (repository-relative) that must be byte-identical in the source and the worktree. */
	match: string[];
}

export interface SeedOutcome {
	path: string;
	outcome: "cloned" | "skipped" | "failed";
	reason?: string;
	ms?: number;
}

/** Clones directory `src` to `dest` (absent, its parent exists) without ever copying data. */
export interface DirCloner {
	readonly name: string;
	clone(src: string, dest: string, signal?: AbortSignal): Promise<void>;
}

/** A large `node_modules` (640k entries) takes 85 s in pieces; the timeout only catches a hang. */
const CLONE_TIMEOUT_MS = 600_000;

function run(cmd: string, args: string[], signal: AbortSignal | undefined): Promise<void> {
	return runGroup(cmd, args, { timeoutMs: CLONE_TIMEOUT_MS, signal });
}

/**
 * The most entries (files, directories, links) one `clonefileat(2)` call may clone. APFS holds the
 * volume's write lock for a whole directory clone: one call on a 640k-entry `node_modules` took
 * 52 s, and every write on the volume (helmd's state files, the app, the user's editor) waited
 * that long. Pieces of at most 2000 entries kept the longest wait under 70 ms (85 s in total).
 */
export const CLONE_PIECE_ENTRIES = 2000;

/**
 * macOS: `clonefileat(AT_FDCWD, src, AT_FDCWD, dst, CLONE_NOFOLLOW)` (syscall 462) through the
 * system Perl, which fails (ENOTSUP, EXDEV) instead of copying. A tree of at most `$max` entries
 * is cloned in one call; a larger directory is recreated (mode and times kept) and its entries
 * cloned the same way, so no call holds the volume for long. A capped count (it stops past `$max`)
 * decides, so the walk reads each cloned piece once. `cp -c` is not used: it silently falls back
 * to a full copy.
 */
const PERL = "/usr/bin/perl";
const CLONEFILEAT_PERL = String.raw`use strict;
my ($src, $dst, $max) = @ARGV;
sub entries { my $p = shift; opendir(my $h, $p) or die "opendir $p: $!\n"; my @e = grep { $_ ne "." && $_ ne ".." } readdir $h; closedir $h; @e }
sub larger { my $p = shift; my $n = 1; my @todo = ($p);
  while (@todo) { my $d = pop @todo; for (entries($d)) { return 1 if ++$n > $max; my $q = "$d/$_"; push @todo, $q if !-l $q && -d _ } } 0 }
sub clone { my ($s, $d) = @_;
  if (!-l $s && -d _ && larger($s)) { my @st = lstat $s; mkdir $d, 0700 or die "mkdir $d: $!\n";
    clone("$s/$_", "$d/$_") for entries($s);
    chmod $st[2] & 07777, $d or die "chmod $d: $!\n"; utime $st[8], $st[9], $d; return }
  syscall(462, -2, $s, -2, $d, 1) == 0 or die "clonefileat $s: $!\n" }
clone($src, $dst);`;
export function clonefileCloner(pieceEntries = CLONE_PIECE_ENTRIES): DirCloner {
	return {
		name: "clonefile",
		clone: (src, dest, signal) => run(PERL, ["-e", CLONEFILEAT_PERL, src, dest, String(pieceEntries)], signal),
	};
}

/** Linux: GNU cp with `--reflink=always` fails where the filesystem cannot share extents. */
export const reflinkCloner: DirCloner = {
	name: "reflink",
	clone: (src, dest, signal) => run("cp", ["-a", "--reflink=always", "--", src, dest], signal),
};

/** The cloner of this platform, or undefined where Helm knows none. */
export function platformCloner(platform: NodeJS.Platform = process.platform): DirCloner | undefined {
	if (platform === "darwin") return existsSync(PERL) ? clonefileCloner() : undefined;
	if (platform === "linux") return reflinkCloner;
	return undefined;
}

/** Thrown for a malformed `.helm/worktree.json`. */
export class SeedConfigError extends Error {}

/**
 * The directories `.helm/worktree.json` asks for: undefined when the file is absent (detect),
 * [] for `"seed": false`. Entries are a path, or `{ path, match? }`; a plain `node_modules`
 * path is guarded by its lockfile as when detected.
 */
export function readSeedConfig(worktree: string, tracked: readonly string[]): SeedDir[] | undefined {
	const file = join(worktree, SEED_CONFIG_PATH);
	if (!existsSync(file)) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new SeedConfigError(`${SEED_CONFIG_PATH}: ${errorMessage(error)}`);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		throw new SeedConfigError(`${SEED_CONFIG_PATH}: expected an object`);
	const seed = (raw as { seed?: unknown }).seed;
	if (seed === undefined) return undefined;
	if (seed === false) return [];
	if (!Array.isArray(seed)) throw new SeedConfigError(`${SEED_CONFIG_PATH}: "seed" must be false or a list`);
	const lockfiles = lockfileIndex(tracked);
	return seed.map((entry, i): SeedDir => {
		const where = `${SEED_CONFIG_PATH}: seed[${i}]`;
		if (typeof entry === "string") {
			const path = safeRelative(entry, where);
			if (basename(path) !== "node_modules") return { path, match: [] };
			const lock = nearestLockfile(posix.dirname(path), lockfiles);
			return { path, match: lock ? [lock] : [] };
		}
		if (typeof entry !== "object" || entry === null) throw new SeedConfigError(`${where}: expected a path or object`);
		const { path, match } = entry as { path?: unknown; match?: unknown };
		if (typeof path !== "string") throw new SeedConfigError(`${where}: "path" must be a string`);
		if (match !== undefined && !(Array.isArray(match) && match.every((m) => typeof m === "string")))
			throw new SeedConfigError(`${where}: "match" must be a list of paths`);
		return {
			path: safeRelative(path, where),
			match: ((match as string[] | undefined) ?? []).map((m) => safeRelative(m, where)),
		};
	});
}

/**
 * The `git-twig` executable to create worktrees of `checkout` with: only when its
 * `.helm/worktree.json` says `"twig": true` and `git-twig` is on PATH. Off by default: for
 * repositories of a few MB, twig's verification costs more time than it saves disk.
 */
export function twigFor(checkout: string, path = process.env.PATH): string | undefined {
	try {
		const raw = JSON.parse(readFileSync(join(checkout, SEED_CONFIG_PATH), "utf8")) as { twig?: unknown } | null;
		return raw?.twig === true ? findOnPath("git-twig", path) : undefined;
	} catch {
		return undefined; // no file, or malformed (seeding reports that)
	}
}

function safeRelative(p: string, where: string): string {
	const norm = posix.normalize(p.replace(/\\/g, "/")).replace(/\/+$/, "");
	if (norm === "" || norm === "." || posix.isAbsolute(norm) || norm === ".." || norm.startsWith("../"))
		throw new SeedConfigError(`${where}: ${JSON.stringify(p)} is not a path inside the repository`);
	return norm;
}

/** Directory ("" for the root) -> its lockfile, for every tracked lockfile. */
function lockfileIndex(tracked: readonly string[]): Map<string, string> {
	const byDir = new Map<string, string>();
	const rank = (f: string) => LOCKFILES.indexOf(posix.basename(f) as (typeof LOCKFILES)[number]);
	for (const f of tracked) {
		if (rank(f) < 0) continue;
		const dir = posix.dirname(f) === "." ? "" : posix.dirname(f);
		const had = byDir.get(dir);
		if (had === undefined || rank(f) < rank(had)) byDir.set(dir, f);
	}
	return byDir;
}

function nearestLockfile(dir: string, lockfiles: Map<string, string>): string | undefined {
	let d = dir === "." ? "" : dir;
	for (;;) {
		const lock = lockfiles.get(d);
		if (lock) return lock;
		if (d === "") return undefined;
		d = posix.dirname(d) === "." ? "" : posix.dirname(d);
	}
}

/** The default directories, from the tracked files of the worktree. */
export function detectSeedDirs(tracked: readonly string[]): SeedDir[] {
	const lockfiles = lockfileIndex(tracked);
	const dirs: SeedDir[] = [];
	for (const f of tracked) {
		const name = posix.basename(f);
		const dir = posix.dirname(f) === "." ? "" : posix.dirname(f);
		if (name === "package.json") {
			const lock = nearestLockfile(dir, lockfiles);
			if (lock) dirs.push({ path: posix.join(dir, "node_modules"), match: [lock] });
		} else if (name === "Cargo.toml") {
			dirs.push({ path: posix.join(dir, "target"), match: [] });
		}
	}
	return dirs.sort((a, b) => a.path.localeCompare(b.path));
}

function sha256(file: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch {
		return undefined;
	}
}

function isRealDir(p: string): boolean {
	try {
		return lstatSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** The subset of `paths` git ignores in `repo`. */
async function ignoredPaths(repo: string, paths: string[]): Promise<Set<string>> {
	if (paths.length === 0) return new Set();
	try {
		const out = await git(repo, ["check-ignore", "--", ...paths]);
		return new Set(out.split("\n").filter(Boolean));
	} catch {
		return new Set(); // exit 1: none ignored (or git failed: clone nothing)
	}
}

/**
 * Clone the selected ignored directories of `source` into the new worktree `dest`. Never throws.
 * Directories missing from the source are left out of the result (nothing to say about them).
 */
export async function seedWorktree(options: {
	source: string;
	dest: string;
	cloner?: DirCloner | undefined;
	/** Ends it between and inside clones; the caller throws the worktree away. */
	signal?: AbortSignal | undefined;
}): Promise<SeedOutcome[]> {
	const { source, dest } = options;
	const cloner = "cloner" in options ? options.cloner : platformCloner();
	let dirs: SeedDir[];
	try {
		const listed = await git(dest, ["ls-files", "-z"]);
		const tracked = listed.split("\0").filter(Boolean);
		dirs = readSeedConfig(dest, tracked) ?? detectSeedDirs(tracked);
	} catch (error) {
		return [{ path: SEED_CONFIG_PATH, outcome: "failed", reason: errorMessage(error) }];
	}
	// Present in the source as real directories; an entry inside another one is covered by it.
	const present = dirs
		.filter((d) => isRealDir(join(source, d.path)))
		.filter((d, _, all) => !all.some((o) => o !== d && d.path.startsWith(`${o.path}/`)));
	if (present.length === 0) return [];
	if (!cloner) return present.map((d) => ({ path: d.path, outcome: "skipped", reason: "no clone support here" }));
	const ignored = await ignoredPaths(
		source,
		present.map((d) => d.path),
	);
	const outcomes: SeedOutcome[] = [];
	for (const d of present) {
		if (options.signal?.aborted) break;
		const target = join(dest, d.path);
		const skip = (reason: string) => outcomes.push({ path: d.path, outcome: "skipped", reason });
		if (!ignored.has(d.path)) {
			skip("not ignored by git in the source");
			continue;
		}
		if (existsSync(target)) {
			skip("already in the worktree");
			continue;
		}
		if (!isRealDir(dirname(target))) {
			skip("its parent is not in the worktree");
			continue;
		}
		const differs = d.match.find((m) => {
			const a = sha256(join(source, m));
			return a === undefined || a !== sha256(join(dest, m));
		});
		if (differs !== undefined) {
			skip(`${differs} differs from the source checkout`);
			continue;
		}
		// Clone next to the target, then rename: a failed clone never leaves a half directory under
		// the real name (a thread would take it for installed dependencies).
		const staging = join(dirname(target), `.${basename(target)}.helm-seed-${process.pid}-${Date.now()}`);
		const started = Date.now();
		try {
			await cloner.clone(join(source, d.path), staging, options.signal);
			renameSync(staging, target);
			outcomes.push({ path: d.path, outcome: "cloned", ms: Date.now() - started });
		} catch (error) {
			// Async: a half-made clone can hold many entries, and helmd's event loop must not wait on it.
			// Cancelled: the whole worktree goes, by whoever cancelled it.
			if (!options.signal?.aborted) await rm(staging, { recursive: true, force: true });
			outcomes.push({ path: d.path, outcome: "failed", reason: `${cloner.name}: ${errorMessage(error)}` });
		}
	}
	return outcomes;
}

/** One line for the log: "cloned node_modules (0.4s); skipped sidecar/target (…)". */
export function describeSeed(outcomes: SeedOutcome[]): string {
	return outcomes
		.map((o) =>
			o.outcome === "cloned"
				? `cloned ${o.path} (${((o.ms ?? 0) / 1000).toFixed(1)}s)`
				: `${o.outcome} ${o.path}: ${o.reason}`,
		)
		.join("; ");
}
