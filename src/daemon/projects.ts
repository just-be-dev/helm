/**
 * Project directories: the projects root and creating an agent's missing `projectDir`.
 * Node built-ins only.
 */

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { helmGitEnv } from "../protocol/env.ts";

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

/**
 * Project identity across machines: the normalized git remote, `host/path` lowercased host, no
 * scheme, user, port, `.git` or trailing slash. `git@github.com:a/b.git`,
 * `https://github.com/a/b`, and `ssh://git@github.com/a/b.git` all give `github.com/a/b`.
 * Returns undefined for something that is not a remote URL (a local path, empty).
 */
export function normalizeRemote(url: string): string | undefined {
	let s = url.trim();
	if (!s) return undefined;
	let host: string;
	let path: string;
	const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(s);
	if (scheme) {
		const proto = scheme[1]?.toLowerCase();
		if (proto === "file") return undefined;
		const rest = scheme[2] ?? "";
		const slash = rest.indexOf("/");
		if (slash < 0) return undefined;
		host = rest.slice(0, slash);
		path = rest.slice(slash + 1);
		host = host.replace(/^[^@]*@/, "").replace(/:\d*$/, "");
	} else {
		// scp-like: [user@]host:path (not a Windows drive or a local path).
		const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(s);
		if (!scp || (scp[1] ?? "").length < 2) return undefined;
		host = scp[1] ?? "";
		path = scp[2] ?? "";
	}
	s = path
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	if (!host || !s) return undefined;
	return `${host.toLowerCase()}/${s}`;
}

/**
 * The `origin` remote of a checkout (else the first remote), normalized; undefined when none. The
 * URL as configured, before `url.<base>.insteadOf` rewriting: that is machine-local, the project's
 * identity is what the remote is called.
 */
export function projectRemoteOf(dir: string): string | undefined {
	const git = (args: string[]): string | undefined => {
		try {
			return execFileSync("git", ["-C", dir, ...args], {
				env: helmGitEnv(process.env),
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 5000,
			}).trim();
		} catch {
			return undefined;
		}
	};
	const urlOf = (name: string): string | undefined =>
		git(["config", "--get", `remote.${name}.url`]) ?? git(["remote", "get-url", name]);
	const origin = urlOf("origin");
	if (origin) return normalizeRemote(origin);
	const first = git(["remote"])?.split("\n")[0]?.trim();
	return first ? normalizeRemote(urlOf(first) ?? "") : undefined;
}

/** Where an agent's project lives on this machine. */
export type ProjectResolution =
	/** Found: `dir` is the local checkout. `source`: from the map, or the agent's own `projectDir`. */
	| { status: "ok"; dir: string; remote?: string; source: "map" | "projectDir" }
	/** The project has a remote but no checkout here: map an existing path or clone. */
	| { status: "missing"; remote: string; cloneUrl: string; suggestedDir?: string; message: string }
	/** The project has no git remote, so it cannot be found on another machine. */
	| { status: "no-remote"; dir?: string; message: string }
	/** The agent has no project at all. */
	| { status: "none" };

export interface ResolveProjectInput {
	/** The agent's `projectDir` as stored (may be another machine's path). */
	projectDir?: string;
	/** The project's remote (raw or normalized), when known; else read from `projectDir`. */
	remote?: string;
	/** `config.local.json` `projects`. */
	projects?: Record<string, string>;
	/** `projects.root` from config.json, for the suggested clone location. */
	projectsRoot?: string;
}

/**
 * Resolve an agent's project on this machine: the local map for its remote first, then its
 * `projectDir` when that is a checkout of the same remote (or of no remote). Never touches disk
 * other than reading; mapping and cloning are the caller's (prompted) steps.
 */
export function resolveProject(input: ResolveProjectInput): ProjectResolution {
	const stored = input.projectDir?.trim() ? resolve(expandHome(input.projectDir.trim())) : undefined;
	const localRemote = stored && isDir(stored) ? projectRemoteOf(stored) : undefined;
	const remote = (input.remote ? (normalizeRemote(input.remote) ?? input.remote) : undefined) ?? localRemote;
	if (!remote) {
		if (!stored) return { status: "none" };
		return {
			status: "no-remote",
			...(isDir(stored) ? { dir: stored } : {}),
			message: `project ${stored} has no git remote: it works on this machine only; add a remote (git remote add origin …) and push to use it on other machines`,
		};
	}
	const mapped = input.projects?.[remote];
	if (mapped) {
		const dir = resolve(expandHome(mapped));
		if (isDir(dir)) return { status: "ok", dir, remote, source: "map" };
	}
	if (stored && isDir(stored) && localRemote === remote)
		return { status: "ok", dir: stored, remote, source: "projectDir" };
	const root = effectiveProjectsRoot(input.projectsRoot ?? "");
	const name = remote.split("/").pop() ?? "project";
	const suggestedDir = root ? join(root, name) : undefined;
	return {
		status: "missing",
		remote,
		cloneUrl: `https://${remote}.git`,
		...(suggestedDir ? { suggestedDir } : {}),
		message: `project ${remote} is not on this machine: map an existing checkout to it in config.local.json (projects["${remote}"]) or clone it${suggestedDir ? ` to ${suggestedDir}` : ""}`,
	};
}
