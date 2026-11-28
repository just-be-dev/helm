/**
 * Project directories: the projects root and creating a captain's missing `projectDir`.
 * Node built-ins only.
 */

import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** `~` and `~/…` mean the user's home directory (helmd runs as the user). */
export function expandHome(path: string): string {
	if (path === "~") return homedir();
	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The projects root in effect: `projects.root` (with `~` expanded), else `~/Code` when it exists. */
export function effectiveProjectsRoot(configured: string): string | undefined {
	if (configured.trim()) return resolve(expandHome(configured.trim()));
	const fallback = join(homedir(), "Code");
	return isDir(fallback) ? fallback : undefined;
}

/**
 * Turn a `projectDir` into an absolute path and create it when missing. A bare or relative path
 * ("shell", "work/shell") resolves under the projects root. Throws a plain Error (message for the
 * user) for: no root to resolve under, a path through an existing non-directory, a failed mkdir.
 */
export async function ensureProjectDir(
	value: string,
	name: string,
	configuredRoot: string,
): Promise<{ dir: string; created: boolean }> {
	let path = expandHome(value.trim());
	if (!path) throw new Error(`${name} is empty`);
	if (!isAbsolute(path)) {
		const root = effectiveProjectsRoot(configuredRoot);
		if (!root)
			throw new Error(
				`${name} "${value}" is relative and there is no projects root: set projects.root in config.json, or give an absolute path`,
			);
		path = join(root, path);
	}
	const dir = resolve(path);
	if (isDir(dir)) return { dir, created: false };
	// The nearest existing ancestor must be a directory; an existing file at `dir` itself is refused too.
	let probe = dir;
	for (;;) {
		let exists = true;
		try {
			statSync(probe);
		} catch {
			exists = false;
		}
		if (exists) {
			if (!isDir(probe)) throw new Error(`${name} ${dir}: ${probe} exists and is not a directory`);
			break;
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}
	try {
		await mkdir(dir, { recursive: true });
	} catch (error) {
		throw new Error(`could not create ${name} ${dir}: ${(error as Error).message}`);
	}
	return { dir, created: true };
}
