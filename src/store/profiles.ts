/**
 * Profiles on disk (see `src/protocol/profiles.ts`): the definitions `profiles/<id>.json` (portable:
 * id, name, machine policy) and `profiles/<id>.private.json` (description, secret references,
 * logins), this machine's `profiles/machine.local.json` (default id, timestamps), and each
 * profile's Pi agent directory `profiles/<id>/`. helmd writes them; the CLI only reads the
 * registry (doctor, `helm open`). The single `profiles/profiles.json` of before is still read, and
 * the first write (or `migrateProfilesSplit` at start) splits it and renames it `profiles.json.v1`.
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
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type ProfileCredentialStatus,
	type ProfileMachinePolicy,
	type ProfileRecord,
	MAIN_PROFILE_ID,
	MAIN_PROFILE_NAME,
	PROFILE_ID_PATTERN,
	PROFILE_POLICY_MODES,
} from "../protocol/profiles.ts";
import { readJson, writeJsonAtomic } from "./fs.ts";
import type { HelmPaths } from "./paths.ts";
import { CLAUDE_ACCOUNT_PROVIDER, CLAUDE_PROVIDER, type ProviderMap } from "../protocol/provider-map.ts";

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

/** Every profile with this machine's default; read from the files above. */
export interface ProfileRegistry {
	version: 2;
	defaultId: string;
	profiles: ProfileRecord[];
	/** Set (not stored) when a profile file exists but cannot be read: helmd then refuses changes. */
	problem?: string;
}

export function profilesDir(paths: HelmPaths): string {
	return join(paths.home, "profiles");
}

/** The single registry of before the split (legacy, read until migrated). */
export function profilesJsonPath(paths: HelmPaths): string {
	return join(profilesDir(paths), "profiles.json");
}

/** A profile's portable definition. */
export function profilePublicPath(paths: HelmPaths, profileId: string): string {
	return join(profilesDir(paths), `${profileId}.json`);
}

/** The part of a definition machines outside its policy never get. */
export function profilePrivatePath(paths: HelmPaths, profileId: string): string {
	return join(profilesDir(paths), `${profileId}.private.json`);
}

/** This machine's default profile and timestamps; never synced. */
export function profilesLocalPath(paths: HelmPaths): string {
	return join(profilesDir(paths), PROFILES_LOCAL_FILE);
}

export const PROFILES_LOCAL_FILE = "machine.local.json";

/** Ids a profile may not take: their `<id>.json` is another file. */
export const RESERVED_PROFILE_IDS: readonly string[] = ["profiles"];

/** machine.local.json. */
interface LocalProfiles {
	version: 2;
	defaultId: string;
	profiles: Record<string, { createdAt: string; updatedAt: string }>;
}

/** profiles/<id>.json. */
interface PublicProfile {
	id: string;
	name: string;
	machinePolicy?: ProfileMachinePolicy;
}

/** profiles/<id>.private.json. */
interface PrivateProfile {
	description?: string;
	secrets?: Record<string, string>;
	logins?: string[];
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

const EPOCH = new Date(0).toISOString();

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * A stored policy as Helm understands it. Anything else (an unknown mode, a broken list) reads as
 * "allow no machine": a policy that cannot be read must not open a profile to every machine.
 */
function readPolicy(raw: unknown): ProfileMachinePolicy | undefined {
	if (raw === undefined) return undefined;
	const closed: ProfileMachinePolicy = { mode: "allow", machines: [] };
	if (!isRecord(raw) || !(PROFILE_POLICY_MODES as readonly unknown[]).includes(raw.mode)) return closed;
	const mode = raw.mode as ProfileMachinePolicy["mode"];
	if (mode === "any") return { mode };
	if (!Array.isArray(raw.machines) || raw.machines.some((m) => typeof m !== "string")) return closed;
	return { mode, machines: [...new Set(raw.machines as string[])] };
}

function readSecrets(raw: unknown): Record<string, string> | undefined {
	if (!isRecord(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [name, ref] of Object.entries(raw)) if (typeof ref === "string") out[name] = ref;
	return Object.keys(out).length > 0 ? out : undefined;
}

function readLogins(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out = [...new Set(raw.filter((p): p is string => typeof p === "string"))];
	return out.length > 0 ? out : undefined;
}

/** The private fields of a record, when it has any. */
function privatePart(record: ProfileRecord): PrivateProfile | undefined {
	const out: PrivateProfile = {};
	if (record.description !== undefined && record.description.trim() !== "") out.description = record.description;
	if (record.secrets && Object.keys(record.secrets).length > 0) out.secrets = { ...record.secrets };
	if (record.logins && record.logins.length > 0) out.logins = [...record.logins];
	return Object.keys(out).length > 0 ? out : undefined;
}

function publicPart(record: ProfileRecord): PublicProfile {
	const out: PublicProfile = { id: record.id, name: record.name };
	if (record.machinePolicy !== undefined) out.machinePolicy = record.machinePolicy;
	return out;
}

/** The ids with a definition file in `profiles/`. */
function definitionIds(dir: string): string[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const ids: string[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const id = name.slice(0, -".json".length);
		if (PROFILE_ID_PATTERN.test(id) && !RESERVED_PROFILE_IDS.includes(id)) ids.push(id);
	}
	return ids.sort();
}

/** Is this parsed profiles.json the single registry of before the split? */
function isLegacyRegistry(raw: unknown): raw is { defaultId?: unknown; profiles?: unknown; charters?: unknown } {
	return isRecord(raw) && (Array.isArray(raw.profiles) || Array.isArray(raw.charters));
}

/**
 * The registry, with `main` always first and present, and a default that exists. Without any file
 * it is the registry of today's behaviour: only `main`, the default. Definitions in
 * `<id>.json`/`<id>.private.json` win over the legacy `profiles.json`; this machine's default and
 * timestamps come from `machine.local.json` (else the legacy file; else the epoch). A profile
 * whose private file is not here (its policy excludes this machine) reads without description,
 * secrets and logins.
 */
export function readProfiles(paths: HelmPaths): ProfileRegistry {
	const problems: string[] = [];
	const read = (path: string): unknown => {
		try {
			return readJson<unknown>(path);
		} catch (error) {
			problems.push(`${path} cannot be read (${(error as Error).message}); fix or move it`);
			return undefined;
		}
	};
	const byId = new Map<string, ProfileRecord>();
	const order: string[] = [];
	const put = (record: ProfileRecord): void => {
		if (!byId.has(record.id)) order.push(record.id);
		byId.set(record.id, record);
	};

	// Legacy: the one registry of before the split (lists under `charters` before the rename).
	const legacy = read(profilesJsonPath(paths));
	let defaultId: unknown;
	if (isLegacyRegistry(legacy)) {
		defaultId = legacy.defaultId;
		const list = Array.isArray(legacy.profiles) ? legacy.profiles : (legacy.charters as unknown[]);
		for (const c of list) {
			if (!isRecord(c) || typeof c.id !== "string" || typeof c.name !== "string" || byId.has(c.id)) continue;
			const record: ProfileRecord = {
				id: c.id,
				name: c.name,
				createdAt: typeof c.createdAt === "string" ? c.createdAt : EPOCH,
				updatedAt: typeof c.updatedAt === "string" ? c.updatedAt : EPOCH,
			};
			if (typeof c.description === "string" && c.description.trim()) record.description = c.description;
			put(record);
		}
	}

	const rawLocal = read(profilesLocalPath(paths));
	const local = isRecord(rawLocal) ? rawLocal : undefined;
	if (local && typeof local.defaultId === "string") defaultId = local.defaultId;
	const stamps = local && isRecord(local.profiles) ? local.profiles : {};

	for (const id of definitionIds(profilesDir(paths))) {
		const pub = read(profilePublicPath(paths, id));
		if (pub === undefined) continue;
		if (!isRecord(pub) || pub.id !== id || typeof pub.name !== "string") {
			problems.push(
				`${profilePublicPath(paths, id)} is not a profile definition (id ${id} and a name); fix or move it`,
			);
			continue;
		}
		const before = byId.get(id);
		const record: ProfileRecord = {
			id,
			name: pub.name,
			createdAt: before?.createdAt ?? EPOCH,
			updatedAt: before?.updatedAt ?? EPOCH,
		};
		const policy = readPolicy(pub.machinePolicy);
		if (policy) record.machinePolicy = policy;
		const priv = read(profilePrivatePath(paths, id));
		if (isRecord(priv)) {
			if (typeof priv.description === "string" && priv.description.trim()) record.description = priv.description;
			const secrets = readSecrets(priv.secrets);
			if (secrets) record.secrets = secrets;
			const logins = readLogins(priv.logins);
			if (logins) record.logins = logins;
		} else if (priv === undefined && before?.description !== undefined) record.description = before.description;
		put(record);
	}

	for (const id of order) {
		const stamp = stamps[id];
		const record = byId.get(id);
		if (!record || !isRecord(stamp)) continue;
		if (typeof stamp.createdAt === "string") record.createdAt = stamp.createdAt;
		if (typeof stamp.updatedAt === "string") record.updatedAt = stamp.updatedAt;
	}

	const profiles = order.map((id) => byId.get(id) as ProfileRecord);
	if (!byId.has(MAIN_PROFILE_ID)) profiles.unshift(mainRecord());
	else profiles.sort((a, b) => (a.id === MAIN_PROFILE_ID ? -1 : b.id === MAIN_PROFILE_ID ? 1 : 0));
	const def = typeof defaultId === "string" && byId.has(defaultId) ? defaultId : MAIN_PROFILE_ID;
	const registry: ProfileRegistry = { version: 2, defaultId: def, profiles };
	if (problems.length > 0) registry.problem = problems.join("; ");
	return registry;
}

/** Write JSON only when it changed, so a state repo sees no churn. */
function writeIfChanged(path: string, value: unknown): void {
	const next = `${JSON.stringify(value, null, 2)}\n`;
	try {
		if (readFileSync(path, "utf8") === next) return;
	} catch {
		// missing: write it
	}
	writeJsonAtomic(path, value, { mode: 0o600 });
}

/**
 * helmd only. Writes each profile's definition files (the private one only when the profile has
 * private fields, and removed when it no longer does), this machine's `machine.local.json`, and
 * removes the files of profiles no longer in the registry. Retires a legacy `profiles.json` to
 * `profiles.json.v1`.
 */
export function writeProfiles(paths: HelmPaths, registry: ProfileRegistry): void {
	const dir = profilesDir(paths);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const ids = new Set<string>();
	const local: LocalProfiles = { version: 2, defaultId: registry.defaultId, profiles: {} };
	for (const record of registry.profiles) {
		ids.add(record.id);
		local.profiles[record.id] = { createdAt: record.createdAt, updatedAt: record.updatedAt };
		// `main` as Pi left it needs no file; one with a policy (or renamed) gets one like the rest.
		const pub = publicPart(record);
		const plainMain =
			record.id === MAIN_PROFILE_ID &&
			pub.machinePolicy === undefined &&
			pub.name === MAIN_PROFILE_NAME &&
			!existsSync(profilePublicPath(paths, record.id));
		if (!plainMain) writeIfChanged(profilePublicPath(paths, record.id), pub);
		const priv = privatePart(record);
		if (priv) writeIfChanged(profilePrivatePath(paths, record.id), priv);
		else rmSync(profilePrivatePath(paths, record.id), { force: true });
	}
	for (const id of definitionIds(dir)) {
		if (ids.has(id)) continue;
		rmSync(profilePublicPath(paths, id), { force: true });
		rmSync(profilePrivatePath(paths, id), { force: true });
	}
	writeIfChanged(profilesLocalPath(paths), local);
	const legacy = profilesJsonPath(paths);
	if (existsSync(legacy)) renameSync(legacy, `${legacy}.v1`);
}

/**
 * Split the legacy `profiles/profiles.json` into the per-profile files and `machine.local.json`
 * (helmd, at start). Existing profiles get no machine policy, i.e. any machine. Nothing happens
 * without a legacy file, or when it cannot be read (it stays, and changes are refused until fixed).
 * Returns what it did, for the log.
 */
export function migrateProfilesSplit(paths: HelmPaths): string | undefined {
	if (!existsSync(profilesJsonPath(paths))) return undefined;
	const registry = readProfiles(paths);
	if (registry.problem) return undefined;
	writeProfiles(paths, registry);
	return `split profiles.json into ${registry.profiles.map((p) => `${p.id}.json`).join(", ")} and ${PROFILES_LOCAL_FILE}`;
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

/**
 * Why a profile's Pi cannot call `provider`, or `undefined` when it can. A profile other than
 * `main` must hold its own credential: an entry in its auth.json, an `apiKey` for the provider in
 * its models.json, or `<PROVIDER>_API_KEY` in the environment. Pi does not borrow another
 * profile's login, but its own error ("No API key found") does not say which profile lacks it.
 * `main` is Pi's own directory and is not checked. A profile secret named `<PROVIDER>_API_KEY`
 * also counts (`secretNames`, default the profile's own): helmd materializes it at child start.
 * helmd only.
 */
export function missingLogin(
	paths: HelmPaths,
	profileId: string | undefined,
	provider: string,
	env: NodeJS.ProcessEnv = process.env,
	secretNames?: ReadonlySet<string>,
): string | undefined {
	if (profileId === undefined || profileId === MAIN_PROFILE_ID) return undefined;
	const envName = `${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
	const names =
		secretNames ?? new Set(Object.keys(readProfiles(paths).profiles.find((p) => p.id === profileId)?.secrets ?? {}));
	if (names.has(envName)) return undefined;
	const dir = profileAgentDir(paths, profileId, env);
	const read = (name: string): Record<string, unknown> | undefined => {
		try {
			const data: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
			return data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
		} catch {
			return undefined;
		}
	};
	if (read("auth.json")?.[provider] !== undefined) return undefined;
	const providers = read("models.json")?.providers;
	const custom =
		providers && typeof providers === "object" ? (providers as Record<string, unknown>)[provider] : undefined;
	if (custom && typeof custom === "object" && "apiKey" in custom) return undefined;
	if (env[envName]) return undefined;
	const name = readProfiles(paths).profiles.find((p) => p.id === profileId)?.name ?? profileId;
	return `${name} has no login for ${provider}: helm profile login ${profileId} ${provider}, or pick a model ${name} has a login for`;
}

/** How a profile is signed in to Claude (`claudeLogin`). */
export type ClaudeLogin =
	/** An account, through `pi-sub-anthropic`. Wins over anything else the profile holds. */
	| "account"
	/** An API key, on Pi's built-in `anthropic`. */
	| "api_key"
	/** An account signed in through Pi's built-in `anthropic`, from before account logins moved. */
	| "old_account"
	| "none";

/**
 * How a profile is signed in to Claude, from the credential types in its auth.json; an API key also
 * counts from its models.json, its secrets or the environment. No credential is kept or returned.
 */
export function claudeLogin(
	paths: HelmPaths,
	profileId: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): ClaudeLogin {
	const id = profileId ?? MAIN_PROFILE_ID;
	const auth = readObject(profileAuthPath(paths, id, env));
	const typeOf = (provider: string): unknown => (auth?.[provider] as { type?: unknown } | null | undefined)?.type;
	if (typeOf(CLAUDE_ACCOUNT_PROVIDER) === "oauth") return "account";
	// Pi takes the stored credential before the environment.
	if (typeOf(CLAUDE_PROVIDER) === "oauth") return "old_account";
	if (typeOf(CLAUDE_PROVIDER) !== undefined) return "api_key";
	if (id === MAIN_PROFILE_ID) return env.ANTHROPIC_API_KEY ? "api_key" : "none";
	return missingLogin(paths, id, CLAUDE_PROVIDER, env) === undefined ? "api_key" : "none";
}

/**
 * The provider map as it applies to one profile's Pi children. The machine's map
 * (config.local.json) is for this machine's own Pi login (`main`); a profile with its own credential
 * for a provider (`missingLogin` finds one) runs that provider itself, so the provider is left out of
 * the map. A profile without one still gets the machine's mapping. Then Claude: a profile signed in
 * with an account runs it on `pi-sub-anthropic`, unless the machine's map names `anthropic` itself.
 * helmd only.
 */
export function profileProviderMap(
	paths: HelmPaths,
	profileId: string | undefined,
	map: ProviderMap,
	env: NodeJS.ProcessEnv = process.env,
): ProviderMap {
	const account = claudeLogin(paths, profileId, env) === "account";
	const own = profileId !== undefined && profileId !== MAIN_PROFILE_ID;
	if (!map.providers && !account) return map;
	const providers = Object.fromEntries(
		Object.entries(map.providers ?? {}).filter(
			([from]) =>
				!own || (from === CLAUDE_PROVIDER && account) || missingLogin(paths, profileId, from, env) !== undefined,
		),
	);
	if (account) providers[CLAUDE_PROVIDER] ??= CLAUDE_ACCOUNT_PROVIDER;
	return { ...map, providers };
}

/**
 * `missingLogin` for a model's provider after the profile's provider map (`profileProviderMap`): a
 * profile without its own login for `provider` can still run it through the provider the map names,
 * if it has a login for that one. helmd only.
 */
export function missingModelLogin(
	paths: HelmPaths,
	profileId: string | undefined,
	provider: string,
	map: ProviderMap,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const missing = missingLogin(paths, profileId, provider, env);
	const target = profileProviderMap(paths, profileId, map, env).providers?.[provider];
	if (!missing || !target || target === provider) return missing;
	return missingLogin(paths, profileId, target, env) === undefined ? undefined : missing;
}

/** The provider a profile's Claude models run on, after the machine's map. */
export function claudeProvider(
	paths: HelmPaths,
	profileId: string | undefined,
	map: ProviderMap,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return profileProviderMap(paths, profileId, map, env).providers?.[CLAUDE_PROVIDER] ?? CLAUDE_PROVIDER;
}

/**
 * Where the `pi-sub-anthropic` extension is on this machine: in Pi's `extensions/` (a directory or a
 * link to one), else installed as a Pi package. Pi loads it once even when it also finds it by itself.
 */
export function claudePluginPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const dir = piAgentDir(env);
	return [
		join(dir, "extensions", CLAUDE_ACCOUNT_PROVIDER),
		join(dir, "npm", "node_modules", CLAUDE_ACCOUNT_PROVIDER),
	].find((path) => existsSync(path));
}

/** `claudePluginPath`, or the error that says what is missing: a Claude account never falls back to another login. */
export function requireClaudePlugin(env: NodeJS.ProcessEnv = process.env): string {
	const path = claudePluginPath(env);
	if (path) return path;
	throw new Error(
		`Claude account logins run on the ${CLAUDE_ACCOUNT_PROVIDER} Pi extension, which is not installed: ` +
			`expected it at ${join(piAgentDir(env), "extensions", CLAUDE_ACCOUNT_PROVIDER)}. ` +
			"Helm does not use another Claude login instead.",
	);
}

function readObject(path: string): Record<string, unknown> | undefined {
	try {
		const data: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
		return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The profile whose logins a Pi child with this extra environment uses, from its
 * `PI_CODING_AGENT_DIR`: a profile's own directory, or a generated directory (`pi-dirs.ts`) whose
 * `auth.json` links into one. `undefined` for `main` (Pi's own directory). Pure but for reading links.
 */
export function childProfileId(paths: HelmPaths, childEnv: Record<string, string> | undefined): string | undefined {
	const dir = childEnv?.[PI_AGENT_DIR_ENV];
	if (!dir) return undefined;
	const root = resolve(profilesDir(paths));
	const owner = (d: string): string | undefined => (dirname(resolve(d)) === root ? basename(d) : undefined);
	const own = owner(dir);
	if (own) return own;
	try {
		const auth = join(dir, "auth.json");
		if (!lstatSync(auth).isSymbolicLink()) return undefined;
		return owner(dirname(resolve(dir, readlinkSync(auth))));
	} catch {
		return undefined;
	}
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
