/**
 * Relative links in markdown artifacts (`[mockup](mockup.html)`, `[shots](landing-page/)`): where
 * they point, so the app can open them (`artifact.resolveLink`, DESIGN.md "Artifacts").
 *
 * A version records its link base at publish (`ArtifactVersion.linkBase`): the published file's
 * directory, or the publisher's cwd for a body. Older versions fall back to the publishing
 * thread's cwd and worktree. Only paths relative to that base resolve: no scheme (`file:`,
 * `http:`), no absolute or home paths, nothing outside the base's root (lexically or through a
 * symlink), and the target must exist.
 */

import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { ArtifactLinkBase, ArtifactResolveLinkResult } from "../../protocol/artifacts.ts";
import { ErrorCode, forbidden, HelmError, invalidParams } from "../../protocol/errors.ts";
import type { Thread } from "../../protocol/model.ts";

/** How far a body-published document's links are looked for below its base (directories deep). */
export const LINK_SEARCH_DEPTH = 4;
/** Directories looked at, at most, in one search. */
export const LINK_SEARCH_MAX_DIRS = 3000;
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

/** Whether `path` is `root` or inside it (both absolute, normalised). */
export function isInside(path: string, root: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** The link base for a version `thread` publishes: from the file at `path`, else from its cwd. */
export function linkBaseFor(thread: Pick<Thread, "cwd" | "worktree">, path?: string): ArtifactLinkBase {
	const dir = path !== undefined ? dirname(path) : thread.cwd;
	const root =
		[thread.worktree?.path, thread.cwd].find((r): r is string => r !== undefined && r !== "" && isInside(dir, r)) ??
		dir;
	return { dir, root, from: path !== undefined ? "file" : "cwd" };
}

/**
 * The path a link names, relative to its base: the `#fragment` and `?query` dropped and
 * percent-escapes decoded. Throws for anything that is not a plain relative path.
 */
export function relativeLinkPath(href: string): string {
	const raw = href.trim();
	if (hasControl(raw)) throw invalidParams("the link has control characters");
	if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) throw invalidParams(`only relative links open from a document: ${raw}`);
	const bare = raw.replace(/[?#].*$/s, "");
	let path: string;
	try {
		path = decodeURIComponent(bare);
	} catch {
		throw invalidParams(`the link is not a valid path: ${raw}`);
	}
	if (!path) throw invalidParams(`the link names no file: ${raw}`);
	if (hasControl(path)) throw invalidParams("the link has control characters");
	if (isAbsolute(path) || path.startsWith("~") || path.startsWith("\\"))
		throw invalidParams(`only relative links open from a document: ${raw}`);
	return path;
}

/** The key of a link in a version's `images`: its relative path, normalised (`./a/../b.png` is `b.png`). */
export function documentImageKey(href: string): string {
	return posix.normalize(relativeLinkPath(href));
}

function hasControl(s: string): boolean {
	for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20 || s.charCodeAt(i) === 0x7f) return true;
	return false;
}

function realOrUndefined(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

/**
 * Where `href` points from `base`, or a HelmError: InvalidParams (not a relative path, or several
 * matches), Forbidden (outside the root), NotFound (nothing there). `searched` keeps the directories
 * of a search below the root, for a caller that resolves many links at once.
 */
export function resolveArtifactLink(
	base: ArtifactLinkBase,
	href: string,
	searched: Map<string, string[]> = new Map(),
): ArtifactResolveLinkResult {
	const rel = relativeLinkPath(href);
	const realRoot = realOrUndefined(base.root);
	if (!realRoot)
		throw new HelmError(ErrorCode.NotFound, `File not found: ${rel} (${base.root} is gone; worktree removed?)`);
	const at = (dir: string): string | undefined => {
		const lexical = resolve(dir, rel);
		if (!isInside(lexical, base.root)) return undefined;
		const real = realOrUndefined(lexical);
		if (real && !isInside(real, realRoot)) throw forbidden(`${rel} leads outside ${base.root}`);
		return real;
	};
	if (!isInside(resolve(base.dir, rel), base.root)) throw forbidden(`${rel} leads outside ${base.root}`);
	let found = at(base.dir);
	if (!found && base.from === "cwd") {
		const dirs = searched.get(base.root) ?? dirsBelow(base.root);
		searched.set(base.root, dirs);
		const matches = [...new Set(dirs.flatMap((dir) => hitIn(dir, at)))];
		if (matches.length > 1)
			throw invalidParams(
				`${rel} matches ${matches.length} files under ${base.root}: ${matches.slice(0, 3).join(", ")}`,
			);
		found = matches[0];
	}
	if (!found) throw new HelmError(ErrorCode.NotFound, `File not found: ${rel}`);
	return { path: found, kind: statSync(found).isDirectory() ? "dir" : "file" };
}

/**
 * A link base another machine recorded (its absolute paths), moved onto this machine's copy of the
 * agent's Drive (`drive`): undefined unless both its directory and its root are inside the Drive
 * (`…/agents/<agentId>/drive[/…]`). For agents that run elsewhere (`transfer.fetch`).
 */
export function rebaseOnDrive(base: ArtifactLinkBase, agentId: string, drive: string): ArtifactLinkBase | undefined {
	const marker = `/agents/${agentId}/drive`;
	const move = (path: string): string | undefined => {
		const norm = path.replaceAll("\\", "/");
		const at = norm.indexOf(marker);
		if (at < 0) return undefined;
		const rest = norm.slice(at + marker.length);
		if (rest !== "" && !rest.startsWith("/")) return undefined;
		const parts = rest.split("/").filter((p) => p !== "" && p !== ".");
		if (parts.includes("..")) return undefined;
		return resolve(drive, ...parts);
	};
	const dir = move(base.dir);
	const root = move(base.root);
	return dir && root ? { ...base, dir, root } : undefined;
}

/**
 * The Drive-relative path (`/` separators) a link names from a base inside `drive`, or undefined
 * when it leaves the base's root or the Drive. Lexical only: the holder checks the real path.
 */
export function driveLinkPath(base: ArtifactLinkBase, drive: string, href: string): string | undefined {
	const target = resolve(base.dir, relativeLinkPath(href));
	if (!isInside(target, base.root) || !isInside(target, drive) || target === drive) return undefined;
	return relative(drive, target).split(sep).join("/");
}

/** `at(dir)`, or nothing: a match that leads outside the root is no match. */
function hitIn(dir: string, at: (dir: string) => string | undefined): string[] {
	try {
		const hit = at(dir);
		return hit ? [hit] : [];
	} catch {
		return [];
	}
}

/** `root` and the directories below it, breadth first and bounded. */
function dirsBelow(root: string): string[] {
	const dirs: string[] = [];
	let level = [root];
	for (let depth = 0; depth <= LINK_SEARCH_DEPTH && level.length > 0; depth++) {
		const next: string[] = [];
		for (const dir of level) {
			if (dirs.length >= LINK_SEARCH_MAX_DIRS) return dirs;
			dirs.push(dir);
			let entries: Dirent[];
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const e of entries) {
				// Real directories only: a symlinked one could lead anywhere.
				if (e.isDirectory() && !SKIPPED_DIRS.has(e.name) && !e.name.startsWith(".")) next.push(resolve(dir, e.name));
			}
		}
		level = next.sort((a, b) => a.localeCompare(b));
	}
	return dirs;
}
