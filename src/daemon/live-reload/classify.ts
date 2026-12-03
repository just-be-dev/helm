/**
 * What a change to Helm's checkout touches: helmd's code, the Pi extension's code, the app, or
 * the dependencies. helmd's and the extension's code are the import graphs from their entry
 * files (`src/daemon/main.ts`, `src/extension/index.ts`), read from the files now on disk, so a
 * change to `src/cli/` restarts nothing (every `helm` command is a fresh process) and a change to
 * `src/protocol/` restarts both.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { withoutGitRepoEnv } from "../../protocol/env.ts";
import type { ReloadParts } from "../../protocol/events.ts";

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** Relative imports of a module's source (static, `export … from`, and dynamic with a literal). */
export function relativeImports(source: string): string[] {
	const out: string[] = [];
	for (const match of source.matchAll(IMPORT_RE)) if (match[1]) out.push(match[1]);
	return out;
}

/** Absolute paths of every module reachable through relative imports from `entry`. */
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
		for (const spec of relativeImports(source)) stack.push(resolve(dirname(file), spec));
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
 * Classify changed paths (relative to the checkout root). `undefined` (the diff could not be
 * computed, e.g. history was rewritten) means everything changed.
 */
export function classifyChanges(files: string[] | undefined, root: string, closures: Closures): ReloadParts {
	if (files === undefined) return { ...ALL_PARTS };
	const parts: ReloadParts = { daemon: false, extension: false, app: false, deps: false };
	for (const file of files) {
		if (file.startsWith("app/")) parts.app = true;
		else if (file === "package.json" || file === "package-lock.json") parts.deps = true;
		else if (file.startsWith("src/")) {
			const abs = resolve(root, file);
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
	// Both sides run npm dependencies (helmd and the extension: `effect`, for the protocol).
	if (parts.deps) {
		parts.daemon = true;
		parts.extension = true;
	}
	return parts;
}

/** `git diff --name-only from to` in the checkout; undefined when git fails. */
export function changedFiles(root: string, from: string, to: string): Promise<string[] | undefined> {
	return new Promise((done) => {
		execFile(
			"git",
			["-C", root, "diff", "--name-only", "--no-renames", from, to],
			{ env: withoutGitRepoEnv(process.env), maxBuffer: 16 * 1024 * 1024 },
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
