/**
 * What a change to Helm's checkout touches: helmd's code, the Pi extension's code, the app, or
 * the dependencies. helmd's and the extension's code are the import graphs from their entry
 * files (`src/daemon/main.ts`, `src/extension/index.ts`), read from the files now on disk, so a
 * change to `src/cli/` restarts nothing (every `helm` command is a fresh process) and a change to
 * `src/protocol/` restarts both. Only runtime imports count: a file reached through `import type`
 * alone is erased and loads nothing. The Drive templates are read fresh at each use, and a
 * dependency change restarts only when a package helmd or the extension loads changed (not a
 * devDependency such as Biome or TypeScript).
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { helmGitEnv } from "../../protocol/env.ts";
import type { ReloadParts } from "../../protocol/events.ts";

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** Relative imports of a module's source (static, `export … from`, and dynamic with a literal). */
export function relativeImports(source: string): string[] {
	const out: string[] = [];
	for (const match of source.matchAll(IMPORT_RE)) if (match[1]) out.push(match[1]);
	return out;
}

const STATEMENT_RE =
	/\b(?:import|export)(\s+type\b)?[^"';]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']|\bimport\s+["'](\.{1,2}\/[^"']+)["']/g;

/** Relative imports that load code at runtime: every form except `import type` / `export type … from`. */
export function runtimeImports(source: string): string[] {
	const out: string[] = [];
	for (const match of source.matchAll(STATEMENT_RE)) {
		if (match[1]) continue; // type-only: erased
		const spec = match[2] ?? match[3] ?? match[4];
		if (spec) out.push(spec);
	}
	return out;
}

/** Absolute paths of every module reachable through runtime relative imports from `entry`. */
export function importClosure(entry: string): Set<string> {
	const seen = new Set<string>();
	const stack = [resolve(entry)];
	while (stack.length > 0) {
		const file = stack.pop() as string;
		if (seen.has(file)) continue;
		let source: string;
		try {
			source = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		seen.add(file);
		for (const spec of runtimeImports(source)) stack.push(resolve(dirname(file), spec));
	}
	return seen;
}

export interface Closures {
	daemon: Set<string>;
	extension: Set<string>;
}

/** The import graphs of helmd and the extension in a checkout (the `.ts` sources). */
export function checkoutClosures(root: string): Closures {
	return {
		daemon: importClosure(join(root, "src/daemon/main.ts")),
		extension: importClosure(join(root, "src/extension/index.ts")),
	};
}

export const ALL_PARTS: ReloadParts = { daemon: true, extension: true, app: true, deps: true };

/**
 * What the installed app (blood/) is built from: its code, the protocol (its types are generated
 * from it), the pictures and sounds it shares with the Rust app, and the scripts that pack and
 * install it. Not the Rust app: nothing installs that one by itself.
 */
export function isAppFile(file: string): boolean {
	return (
		["blood/", "src/protocol/", "app/assets/", "scripts/mac-app/"].some((dir) => file.startsWith(dir)) ||
		["scripts/blood-bundle.sh", "scripts/blood-install.sh", "scripts/app-install.sh"].includes(file)
	);
}

/** The Rust app's code: new worktrees get a warm Cargo target of it (worktree-seed.ts). */
export function isRustFile(file: string): boolean {
	return file.startsWith("app/") && !file.startsWith("app/assets/");
}

/**
 * Classify changed paths (relative to the checkout root). `undefined` (the diff could not be
 * computed, e.g. history was rewritten) means everything changed.
 */
export function classifyChanges(
	files: string[] | undefined,
	root: string,
	closures: Closures,
	options: { runtimeDepsChanged?: boolean } = {},
): ReloadParts {
	if (files === undefined) return { ...ALL_PARTS };
	const parts: ReloadParts = { daemon: false, extension: false, app: false, deps: false };
	for (const file of files) {
		if (isAppFile(file)) parts.app = true;
		if (file === "package.json" || file === "package-lock.json") parts.deps = true;
		else if (file.startsWith("src/")) {
			const abs = resolve(root, file);
			// Read from disk at each use (src/store/templates.ts): the next agent created gets the new text.
			if (file.startsWith(TEMPLATES_DIR)) continue;
			if (!file.endsWith(".ts")) {
				// Assets read at runtime (Drive templates): whoever reads them may run either side.
				parts.daemon = true;
				parts.extension = true;
				continue;
			}
			if (closures.daemon.has(abs)) parts.daemon = true;
			if (closures.extension.has(abs)) parts.extension = true;
		}
	}
	// Both sides run npm dependencies (helmd and the extension: `effect`, for the protocol). Unknown
	// (`runtimeDepsChanged` not given) counts as changed.
	if (parts.deps && options.runtimeDepsChanged !== false) {
		parts.daemon = true;
		parts.extension = true;
	}
	return parts;
}

const TEMPLATES_DIR = "src/extension/agent/templates/";

/**
 * The changed files that make `classifyChanges` restart helmd (its daemon side): files in helmd's
 * import graph, runtime assets, and the package files when runtime dependencies changed.
 */
export function daemonFiles(
	files: string[],
	root: string,
	closures: Closures,
	options: { runtimeDepsChanged?: boolean } = {},
): string[] {
	return files.filter((file) => classifyChanges([file], root, closures, options).daemon);
}

interface LockEntry {
	version?: string;
	resolved?: string;
	integrity?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
}

const depNames = (e: LockEntry | undefined): string[] => [
	...Object.keys(e?.dependencies ?? {}),
	...Object.keys(e?.optionalDependencies ?? {}),
	...Object.keys(e?.peerDependencies ?? {}),
];

/**
 * The packages helmd and the extension can load at runtime, from package.json's `dependencies`,
 * `optionalDependencies` and `peerDependencies` through package-lock.json (v2/v3 `packages`), each
 * as its lock path and `version resolved integrity`. Undefined when either file does not parse.
 */
export function runtimePackages(packageJson: string, packageLock: string): Map<string, string> | undefined {
	let pkg: LockEntry;
	let packages: Record<string, LockEntry>;
	try {
		pkg = JSON.parse(packageJson) as LockEntry;
		const lock = JSON.parse(packageLock) as { packages?: Record<string, LockEntry> };
		if (!lock.packages) return undefined;
		packages = lock.packages;
	} catch {
		return undefined;
	}
	const out = new Map<string, string>();
	// Node's lookup: the nearest node_modules/<name> from the requiring package's path upwards.
	const find = (from: string, name: string): string | undefined => {
		let base = from;
		for (;;) {
			const path = `${base ? `${base}/` : ""}node_modules/${name}`;
			if (packages[path]) return path;
			if (!base) return undefined;
			const cut = base.lastIndexOf("/node_modules/");
			base = cut < 0 ? "" : base.slice(0, cut);
		}
	};
	const stack: { from: string; name: string }[] = depNames(pkg).map((name) => ({ from: "", name }));
	while (stack.length > 0) {
		const { from, name } = stack.pop() as { from: string; name: string };
		const path = find(from, name);
		if (!path) {
			out.set(`${from}>${name}`, "missing");
			continue;
		}
		if (out.has(path)) continue;
		const e = packages[path];
		out.set(path, `${e?.version ?? ""} ${e?.resolved ?? ""} ${e?.integrity ?? ""}`);
		for (const dep of depNames(e)) stack.push({ from: path, name: dep });
	}
	// package.json's own ranges and the root's lock entry (a changed range with the same resolution is harmless).
	return out;
}

function gitShow(root: string, rev: string, file: string): Promise<string | undefined> {
	return new Promise((done) => {
		execFile(
			"git",
			["-C", root, "show", `${rev}:${file}`],
			{ env: helmGitEnv(process.env), maxBuffer: 64 * 1024 * 1024 },
			(error, stdout) => done(error ? undefined : stdout),
		);
	});
}

/**
 * Whether the packages helmd and the extension load at runtime differ between two commits
 * (`runtimePackages`). True when it cannot tell (a file is missing or does not parse).
 */
export async function runtimeDepsDiffer(root: string, from: string, to: string): Promise<boolean> {
	const [pa, la, pb, lb] = await Promise.all([
		gitShow(root, from, "package.json"),
		gitShow(root, from, "package-lock.json"),
		gitShow(root, to, "package.json"),
		gitShow(root, to, "package-lock.json"),
	]);
	if (pa === undefined || la === undefined || pb === undefined || lb === undefined) return true;
	const a = runtimePackages(pa, la);
	const b = runtimePackages(pb, lb);
	if (!a || !b || a.size !== b.size) return true;
	for (const [path, id] of a) if (b.get(path) !== id) return true;
	return false;
}

/** `git diff --name-only from to` in the checkout; undefined when git fails. */
export function changedFiles(root: string, from: string, to: string): Promise<string[] | undefined> {
	return new Promise((done) => {
		execFile(
			"git",
			["-C", root, "diff", "--name-only", "--no-renames", from, to],
			{ env: helmGitEnv(process.env), maxBuffer: 16 * 1024 * 1024 },
			(error, stdout) => {
				if (error) done(undefined);
				else
					done(
						stdout
							.split("\n")
							.map((l) => l.trim())
							.filter(Boolean),
					);
			},
		);
	});
}

/** `git log from..to` in the checkout, newest first, as short hash and subject; undefined when git fails. */
export function commitLog(
	root: string,
	from: string,
	to: string,
): Promise<{ hash: string; subject: string }[] | undefined> {
	return new Promise((done) => {
		execFile(
			"git",
			["-C", root, "log", "--format=%h%x09%s", `${from}..${to}`],
			{ env: helmGitEnv(process.env), maxBuffer: 16 * 1024 * 1024 },
			(error, stdout) => {
				if (error) return done(undefined);
				done(
					stdout
						.split("\n")
						.filter(Boolean)
						.map((line) => {
							const tab = line.indexOf("\t");
							return { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
						}),
				);
			},
		);
	});
}
