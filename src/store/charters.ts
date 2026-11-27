/**
 * Charters on disk (see `src/protocol/charters.ts`): the registry `charters/charters.json` and each
 * charter's Pi agent directory `charters/<id>/`. helmd writes them; the CLI only reads the
 * registry (doctor, `helm open`).
 *
 * A charter's agent directory holds its own `auth.json` (0600) and a symlink to every other entry of
 * Pi's shared agent directory (`~/.pi/agent`): settings, models, extensions, MCP config and the
 * like stay shared, only the credentials differ. `prepareCharterAgentDir` refreshes the links each
 * time a child starts, so an extension installed later is picked up too.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type CharterCredentialStatus,
	type CharterRecord,
	MAIN_CHARTER_ID,
	MAIN_CHARTER_NAME,
} from "../protocol/charters.ts";
import { readJson, writeJsonAtomic } from "./fs.ts";
import type { HelmPaths } from "./paths.ts";

/** Pi's agent directory: `$PI_CODING_AGENT_DIR` (with `~` expanded), else `~/.pi/agent`. */
export function piAgentDir(env: NodeJS.ProcessEnv): string {
	const dir = env.PI_CODING_AGENT_DIR;
	if (dir) {
		if (dir === "~") return homedir();
		if (dir.startsWith("~/")) return join(homedir(), dir.slice(2));
		return dir;
	}
	return join(homedir(), ".pi", "agent");
}

/** The environment variable Pi reads its agent directory from. */
export const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** charters.json. */
export interface CharterRegistry {
	version: 1;
	defaultId: string;
	charters: CharterRecord[];
	/** Set (not stored) when charters.json exists but cannot be read: helmd then refuses changes. */
	problem?: string;
}

export function chartersDir(paths: HelmPaths): string {
	return join(paths.home, "charters");
}

export function chartersJsonPath(paths: HelmPaths): string {
	return join(chartersDir(paths), "charters.json");
}

function mainRecord(): CharterRecord {
	const at = new Date(0).toISOString();
	return { id: MAIN_CHARTER_ID, name: MAIN_CHARTER_NAME, createdAt: at, updatedAt: at };
}

/**
 * The registry, with `main` always first and present, and a default that exists. A missing or
 * unreadable file is the registry of today's behaviour: only `main`, the default.
 */
export function readCharters(paths: HelmPaths): CharterRegistry {
	let raw: Partial<CharterRegistry> | undefined;
	let problem: string | undefined;
	try {
		raw = readJson<Partial<CharterRegistry>>(chartersJsonPath(paths));
	} catch (error) {
		problem = `${chartersJsonPath(paths)} cannot be read (${(error as Error).message}); fix or move it`;
	}
	const charters: CharterRecord[] = [];
	const seen = new Set<string>();
	for (const c of Array.isArray(raw?.charters) ? raw.charters : []) {
		if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.name !== "string" || seen.has(c.id))
			continue;
		seen.add(c.id);
		const record: CharterRecord = {
			id: c.id,
			name: c.name,
			createdAt: typeof c.createdAt === "string" ? c.createdAt : new Date(0).toISOString(),
			updatedAt: typeof c.updatedAt === "string" ? c.updatedAt : new Date(0).toISOString(),
		};
		if (typeof c.description === "string" && c.description.trim()) record.description = c.description;
		charters.push(record);
	}
	if (!seen.has(MAIN_CHARTER_ID)) charters.unshift(mainRecord());
	else charters.sort((a, b) => (a.id === MAIN_CHARTER_ID ? -1 : b.id === MAIN_CHARTER_ID ? 1 : 0));
	const defaultId = typeof raw?.defaultId === "string" && seen.has(raw.defaultId) ? raw.defaultId : MAIN_CHARTER_ID;
	return problem ? { version: 1, defaultId, charters, problem } : { version: 1, defaultId, charters };
}

/** helmd only. */
export function writeCharters(paths: HelmPaths, registry: CharterRegistry): void {
	mkdirSync(chartersDir(paths), { recursive: true, mode: 0o700 });
	const { problem: _problem, ...stored } = registry;
	writeJsonAtomic(chartersJsonPath(paths), stored, { mode: 0o600 });
}

/** The agent directory of a charter: Pi's own for `main`, else `charters/<id>/`. */
export function charterAgentDir(paths: HelmPaths, charterId: string, env: NodeJS.ProcessEnv = process.env): string {
	return charterId === MAIN_CHARTER_ID ? piAgentDir(env) : join(chartersDir(paths), charterId);
}

export function charterAuthPath(paths: HelmPaths, charterId: string, env: NodeJS.ProcessEnv = process.env): string {
	return join(charterAgentDir(paths, charterId, env), "auth.json");
}

/** Entries of the shared agent directory a charter keeps its own copy of (never linked). */
function ownEntry(name: string): boolean {
	return name === "auth.json" || name.startsWith("auth.json.") || name === "sessions";
}

/**
 * Create a charter's agent directory (0700) and link every shared entry into it, except its own
 * `auth.json`. Existing real files and directories are left alone (Pi may have created them);
 * links that point elsewhere or at nothing are replaced or removed. Idempotent. helmd only.
 */
export function prepareCharterAgentDir(dir: string, sharedDir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const shared = existsSync(sharedDir) ? readdirSync(sharedDir) : [];
	for (const name of shared) {
		if (ownEntry(name)) continue;
		const link = join(dir, name);
		const target = join(sharedDir, name);
		let stat: ReturnType<typeof lstatSync> | undefined;
		try {
			stat = lstatSync(link);
		} catch {
			stat = undefined;
		}
		if (stat && !stat.isSymbolicLink()) continue;
		if (stat) {
			if (readlinkSync(link) === target) continue;
			unlinkSync(link);
		}
		symlinkSync(target, link);
	}
	// Links to entries the shared directory no longer has.
	for (const name of readdirSync(dir)) {
		const link = join(dir, name);
		try {
			if (lstatSync(link).isSymbolicLink() && !existsSync(link)) unlinkSync(link);
		} catch {
			// gone meanwhile
		}
	}
}

/**
 * The environment a charter's Pi children need: `PI_CODING_AGENT_DIR` for a charter of its own
 * (after preparing the directory), nothing for `main` (children inherit helmd's). helmd only.
 */
export function charterChildEnv(
	paths: HelmPaths,
	charterId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	if (charterId === undefined || charterId === MAIN_CHARTER_ID) return {};
	const dir = charterAgentDir(paths, charterId, env);
	prepareCharterAgentDir(dir, piAgentDir(env));
	return { [PI_AGENT_DIR_ENV]: dir };
}

/** Describe the credentials in auth.json data, without values. Pure. */
export function describeCredentials(data: Record<string, unknown>): CharterCredentialStatus[] {
	const out: CharterCredentialStatus[] = [];
	for (const [provider, entry] of Object.entries(data)) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as { type?: unknown; expires?: unknown; key?: unknown };
		const kind = e.type === "api_key" ? "api_key" : e.type === "oauth" ? "oauth" : "other";
		const status: CharterCredentialStatus = { provider, kind };
		if (kind === "oauth" && typeof e.expires === "number" && Number.isFinite(e.expires))
			status.expiresAt = new Date(e.expires).toISOString();
		// Only the last 4 characters, and only of a key long enough that they reveal little.
		if (kind === "api_key" && typeof e.key === "string" && e.key.trim().length >= 16)
			status.keyHint = e.key.trim().slice(-4);
		out.push(status);
	}
	return out.sort((a, b) => a.provider.localeCompare(b.provider));
}
