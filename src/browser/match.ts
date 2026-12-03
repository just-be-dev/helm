/**
 * Which captain owns the page in a browser tab (DESIGN.md "Browser extension").
 *
 * In order of strength:
 * 1. `deployment`: the page's origin is one of the captain's `digest.deployments` URLs (a longer
 *    matching path prefix wins, so `user.github.io/a/` and `user.github.io/b/` stay apart).
 * 2. `worktree`: a local dev server (localhost) runs from one of the captain's crew worktrees
 *    (`<HELM_HOME>/worktrees/<captain>/…`).
 * 3. `projectDir`: a local dev server runs from inside the captain's project directory (the
 *    deepest project dir wins), or a `file://` page lives there.
 * 4. `projectParent`: a local dev server runs from a directory that contains the project dir
 *    (a monorepo root); weakest.
 *
 * Pure: the native host looks up the dev server's directory (`ports.ts`) and passes it in.
 */

import { isAbsolute, relative, sep } from "node:path";

export interface MatchCaptain {
	id: string;
	name: string;
	projectDir?: string;
	deployments?: ReadonlyArray<{ url: string; label?: string }>;
}

/** The process listening on a localhost page's port, when the host could find it. */
export interface LocalServer {
	port: number;
	pid?: number;
	command?: string;
	cwd?: string;
}

export const MatchReason = {
	deployment: "deployment",
	worktree: "worktree",
	projectDir: "projectDir",
	projectParent: "projectParent",
} as const;
export type MatchReason = (typeof MatchReason)[keyof typeof MatchReason];

export interface MatchCandidate {
	captainId: string;
	reason: MatchReason;
	/** One line for the panel, e.g. "prod: https://example.com" or "dev server in ~/Code/site". */
	detail: string;
	/**
	 * Why it matched, for the `[browser]` block's captain hint (`context-block.ts`), with absolute
	 * paths: "deployment URL https://example.com", "dev server cwd /path (port 5173)", "crew
	 * worktree: dev server cwd …", "monorepo parent: dev server cwd …", "file in /path".
	 */
	why: string;
	score: number;
}

export interface MatchResult {
	/** The best candidate's captain; absent when nothing matched. */
	captainId?: string;
	reason?: MatchReason;
	detail?: string;
	/** Every captain that matched, best first (one entry per captain). */
	candidates: MatchCandidate[];
	/** The page is a local dev server (its port is in `localPort`). */
	local: boolean;
	localPort?: number;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/** Whether a hostname is this machine (a dev server). */
export function isLocalHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	return LOCAL_HOSTS.has(h) || h.endsWith(".localhost");
}

/** The port of a local http(s) URL (80/443 when the URL has none); undefined for other URLs. */
export function localPort(url: string): number | undefined {
	const u = parseUrl(url);
	if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || !isLocalHost(u.hostname)) return undefined;
	if (u.port) return Number(u.port);
	return u.protocol === "https:" ? 443 : 80;
}

function parseUrl(url: string): URL | undefined {
	try {
		return new URL(url);
	} catch {
		return undefined;
	}
}

function bareHost(hostname: string): string {
	const h = hostname.toLowerCase();
	return h.startsWith("www.") ? h.slice(4) : h;
}

function effectivePort(u: URL): string {
	if (u.port) return u.port;
	return u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "";
}

/** The path with a trailing slash, so `/a` does not prefix `/ab`. */
function dirPath(pathname: string): string {
	return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

/**
 * How well a deployment URL covers a page URL: undefined when it does not; otherwise higher for
 * an exact scheme and port and a longer shared path.
 */
export function deploymentScore(pageUrl: string, deploymentUrl: string): number | undefined {
	const page = parseUrl(pageUrl);
	const dep = parseUrl(deploymentUrl);
	if (!page || !dep) return undefined;
	if (bareHost(page.hostname) !== bareHost(dep.hostname)) return undefined;
	const samePort = effectivePort(page) === effectivePort(dep);
	const sameScheme = page.protocol === dep.protocol;
	// http and https on their default ports are the same site; other port differences are not.
	const defaultPortsAcrossSchemes = !sameScheme && u80u443(page, dep);
	if (!samePort && !defaultPortsAcrossSchemes) return undefined;
	const depPath = dirPath(dep.pathname);
	if (depPath !== "/" && !dirPath(page.pathname).startsWith(depPath)) return undefined;
	return 1000 + depPath.length + (sameScheme ? 1 : 0);
}

function u80u443(a: URL, b: URL): boolean {
	const ports = new Set([effectivePort(a), effectivePort(b)]);
	return ports.has("80") && ports.has("443") && ports.size === 2;
}

/** Whether `child` is `parent` or inside it (absolute paths). */
export function isWithin(child: string, parent: string): boolean {
	const rel = relative(stripSlash(parent), stripSlash(child));
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function stripSlash(path: string): string {
	return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

function tildify(path: string, home: string | undefined): string {
	return home && isWithin(path, home) ? `~${path.slice(stripSlash(home).length)}` : path;
}

export interface MatchInput {
	url: string;
	captains: readonly MatchCaptain[];
	/** The dev server behind a localhost URL, when found. */
	server?: LocalServer;
	/** `<HELM_HOME>/worktrees`: a dev server running in a crew worktree belongs to its captain. */
	worktreesDir?: string;
	/** For shorter paths in `detail`. */
	homeDir?: string;
}

/** Match a page to the captains (see the module comment for the rules). */
export function matchTab(input: MatchInput): MatchResult {
	const { url, captains, server, worktreesDir, homeDir } = input;
	const port = localPort(url);
	const best = new Map<string, MatchCandidate>();
	const offer = (c: MatchCandidate): void => {
		const prev = best.get(c.captainId);
		if (!prev || c.score > prev.score) best.set(c.captainId, c);
	};

	for (const captain of captains) {
		for (const dep of captain.deployments ?? []) {
			const score = deploymentScore(url, dep.url);
			if (score === undefined) continue;
			offer({
				captainId: captain.id,
				reason: MatchReason.deployment,
				detail: dep.label ? `${dep.label}: ${dep.url}` : dep.url,
				why: `deployment URL ${dep.url}${dep.label ? ` (${dep.label})` : ""}`,
				score,
			});
		}
	}

	const page = parseUrl(url);
	const dir = server?.cwd ?? (page?.protocol === "file:" ? decodeURIComponent(page.pathname) : undefined);
	if (dir && isAbsolute(dir)) {
		const where = server ? `dev server on :${server.port} in ${tildify(dir, homeDir)}` : tildify(dir, homeDir);
		const at = server ? `dev server cwd ${dir} (port ${server.port})` : `file in ${dir}`;
		if (worktreesDir && isWithin(dir, worktreesDir)) {
			const [captainId] = relative(worktreesDir, dir).split(sep);
			const captain = captains.find((c) => c.id === captainId);
			if (captain)
				offer({
					captainId: captain.id,
					reason: MatchReason.worktree,
					detail: where,
					why: `crew worktree: ${at}`,
					score: 900,
				});
		}
		for (const captain of captains) {
			if (!captain.projectDir) continue;
			if (isWithin(dir, captain.projectDir)) {
				offer({
					captainId: captain.id,
					reason: MatchReason.projectDir,
					detail: where,
					why: at,
					score: 500 + stripSlash(captain.projectDir).length,
				});
			} else if (server && isWithin(captain.projectDir, dir)) {
				offer({
					captainId: captain.id,
					reason: MatchReason.projectParent,
					detail: where,
					why: `monorepo parent: ${at}`,
					score: 100 - Math.min(99, relative(dir, captain.projectDir).split(sep).length),
				});
			}
		}
	}

	const candidates = [...best.values()].sort((a, b) => b.score - a.score || a.captainId.localeCompare(b.captainId));
	const top = candidates[0];
	const result: MatchResult = { candidates, local: port !== undefined };
	if (port !== undefined) result.localPort = port;
	if (top) {
		result.captainId = top.captainId;
		result.reason = top.reason;
		result.detail = top.detail;
	}
	return result;
}
