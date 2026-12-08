/**
 * Profiles on disk (see `src/protocol/profiles.ts`): the registry `profiles/profiles.json` and each
 * profile's Pi agent directory `profiles/<id>/`. helmd writes them; the CLI only reads the
 * registry (doctor, `helm open`).
 *
 * A profile's agent directory holds its own `auth.json` (0600) and a symlink to every other entry of
 * Pi's shared agent directory (`~/.pi/agent`): settings, models, extensions, MCP config and the
 * like stay shared, only the credentials differ. `prepareProfileAgentDir` refreshes the links each
 * time a child starts, so an extension installed later is picked up too.
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	renameSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type ProfileCredentialStatus,
	type ProfileRecord,
	MAIN_PROFILE_ID,
	MAIN_PROFILE_NAME,
} from "../protocol/profiles.ts";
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

/** profiles.json. */
export interface ProfileRegistry {
	version: 1;
	defaultId: string;
	profiles: ProfileRecord[];
	/** Set (not stored) when profiles.json exists but cannot be read: helmd then refuses changes. */
	problem?: string;
}

export function profilesDir(paths: HelmPaths): string {
	return join(paths.home, "profiles");
}

export function profilesJsonPath(paths: HelmPaths): string {
	return join(profilesDir(paths), "profiles.json");
}

/**
 * Compat: profiles were called charters, kept in `charters/charters.json` with a `charters` list.
 * helmd moves `charters/` to `profiles/` on start (the per-id agent directories go with it; their
 * links point into `~/.pi/agent` by absolute path, so they stay valid), renames the registry file
 * and rewrites its list key. Nothing happens when `profiles/` already exists or there is nothing
 * to move. Returns what it did, for the log.
 */
export function migrateLegacyProfiles(paths: HelmPaths): string | undefined {
	const legacyDir = join(paths.home, "charters");
	const dir = profilesDir(paths);
	if (existsSync(dir) || !existsSync(legacyDir)) return undefined;
	renameSync(legacyDir, dir);
	const legacyJson = join(dir, "charters.json");
	if (existsSync(legacyJson) && !existsSync(profilesJsonPath(paths))) {
		renameSync(legacyJson, profilesJsonPath(paths));
		const registry = readProfiles(paths);
		if (!registry.problem) writeProfiles(paths, registry);
	}
	return `moved ${legacyDir} to ${dir}`;
}

function mainRecord(): ProfileRecord {
	const at = new Date(0).toISOString();
	return { id: MAIN_PROFILE_ID, name: MAIN_PROFILE_NAME, createdAt: at, updatedAt: at };
}

/**
 * The registry, with `main` always first and present, and a default that exists. A missing or
 * unreadable file is the registry of today's behaviour: only `main`, the default.
 */
export function readProfiles(paths: HelmPaths): ProfileRegistry {
	let raw: Partial<ProfileRegistry> | undefined;
	let problem: string | undefined;
	try {
		raw = readJson<Partial<ProfileRegistry>>(profilesJsonPath(paths));
	} catch (error) {
		problem = `${profilesJsonPath(paths)} cannot be read (${(error as Error).message}); fix or move it`;
	}
	const profiles: ProfileRecord[] = [];
	const seen = new Set<string>();
	// Compat: a registry written before the rename lists them under `charters`.
	const legacy = (raw as { charters?: unknown } | undefined)?.charters;
	const list = Array.isArray(raw?.profiles) ? raw.profiles : Array.isArray(legacy) ? (legacy as ProfileRecord[]) : [];
	for (const c of list) {
		if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.name !== "string" || seen.has(c.id))
			continue;
		seen.add(c.id);
		const record: ProfileRecord = {
			id: c.id,
			name: c.name,
			createdAt: typeof c.createdAt === "string" ? c.createdAt : new Date(0).toISOString(),
			updatedAt: typeof c.updatedAt === "string" ? c.updatedAt : new Date(0).toISOString(),
		};
		if (typeof c.description === "string" && c.description.trim()) record.description = c.description;
		profiles.push(record);
	}
	if (!seen.has(MAIN_PROFILE_ID)) profiles.unshift(mainRecord());
	else profiles.sort((a, b) => (a.id === MAIN_PROFILE_ID ? -1 : b.id === MAIN_PROFILE_ID ? 1 : 0));
	const defaultId = typeof raw?.defaultId === "string" && seen.has(raw.defaultId) ? raw.defaultId : MAIN_PROFILE_ID;
	return problem ? { version: 1, defaultId, profiles, problem } : { version: 1, defaultId, profiles };
}

/** helmd only. */
export function writeProfiles(paths: HelmPaths, registry: ProfileRegistry): void {
	mkdirSync(profilesDir(paths), { recursive: true, mode: 0o700 });
	const { problem: _problem, ...stored } = registry;
	writeJsonAtomic(profilesJsonPath(paths), stored, { mode: 0o600 });
}

/** The agent directory of a profile: Pi's own for `main`, else `profiles/<id>/`. */
export function profileAgentDir(paths: HelmPaths, profileId: string, env: NodeJS.ProcessEnv = process.env): string {
	return profileId === MAIN_PROFILE_ID ? piAgentDir(env) : join(profilesDir(paths), profileId);
}

export function profileAuthPath(paths: HelmPaths, profileId: string, env: NodeJS.ProcessEnv = process.env): string {
	return join(profileAgentDir(paths, profileId, env), "auth.json");
}

/** Entries of the shared agent directory a profile keeps its own copy of (never linked). */
function ownEntry(name: string): boolean {
	return name === "auth.json" || name.startsWith("auth.json.") || name === "sessions";
}

/**
 * Create a profile's agent directory (0700) and link every shared entry into it, except its own
 * `auth.json`. Existing real files and directories are left alone (Pi may have created them);
 * links that point elsewhere or at nothing are replaced or removed. Idempotent. helmd only.
 */
export function prepareProfileAgentDir(dir: string, sharedDir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	linkSharedEntries(dir, sharedDir, ownEntry);
}

/**
 * Link every entry of `sharedDir` into `dir` except those `skip` names. Existing real files and
 * directories are left alone (Pi may have created them); links that point elsewhere or at nothing
 * are replaced or removed. Idempotent. Also used for the generated agent directories
 * (`src/store/pi-dirs.ts`).
 */
export function linkSharedEntries(dir: string, sharedDir: string, skip: (name: string) => boolean): void {
	const shared = existsSync(sharedDir) ? readdirSync(sharedDir) : [];
	for (const name of shared) {
		if (skip(name)) continue;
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
 * The environment a profile's Pi children need: `PI_CODING_AGENT_DIR` for a profile of its own
 * (after preparing the directory), nothing for `main` (children inherit helmd's). helmd only.
 */
export function profileChildEnv(
	paths: HelmPaths,
	profileId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	if (profileId === undefined || profileId === MAIN_PROFILE_ID) return {};
	const dir = profileAgentDir(paths, profileId, env);
	prepareProfileAgentDir(dir, piAgentDir(env));
	return { [PI_AGENT_DIR_ENV]: dir };
}

/** Describe the credentials in auth.json data, without values. Pure. */
export function describeCredentials(data: Record<string, unknown>): ProfileCredentialStatus[] {
	const out: ProfileCredentialStatus[] = [];
	for (const [provider, entry] of Object.entries(data)) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as { type?: unknown; expires?: unknown; key?: unknown };
		const kind = e.type === "api_key" ? "api_key" : e.type === "oauth" ? "oauth" : "other";
		const status: ProfileCredentialStatus = { provider, kind };
		if (kind === "oauth" && typeof e.expires === "number" && Number.isFinite(e.expires))
			status.expiresAt = new Date(e.expires).toISOString();
		// Only the last 4 characters, and only of a key long enough that they reveal little.
		if (kind === "api_key" && typeof e.key === "string" && e.key.trim().length >= 16)
			status.keyHint = e.key.trim().slice(-4);
		out.push(status);
	}
	return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

/**
 * Compat: agent records written before profiles were renamed hold `charter` and `charterChoice`.
 * Read them as `profile`/`profileChoice`; the next write stores the new names. Also applied to the
 * agent of old `agent.changed` lines in events.jsonl, which stay as written.
 */
export function renameLegacyProfileFields(raw: Record<string, unknown>): Record<string, unknown> {
	if (!("charter" in raw) && !("charterChoice" in raw)) return raw;
	const { charter, charterChoice, ...rest } = raw;
	return {
		...(charter !== undefined ? { profile: charter } : {}),
		...(charterChoice !== undefined ? { profileChoice: charterChoice } : {}),
		...rest,
	};
}
