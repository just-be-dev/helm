/**
 * helmd plugin: profiles (`profile.*`, see `src/protocol/profiles.ts`). helmd owns the registry and
 * each profile's agent directory; credentials go into the profile's auth.json under Pi's lock (the
 * same read-modify-write as Settings, `../settings/pi-auth.ts`). Secret values are never logged,
 * never put in an error or an event, and never returned.
 */

import { rmSync, statSync } from "node:fs";
import {
	apiKeyProblem,
	canRunOn,
	MACHINE_ID_PATTERN,
	PROFILE_ID_PATTERN,
	type ProfileMachinePolicy,
	type ProfileInfo,
	type ProfileRecord,
	MAIN_PROFILE_ID,
	MAX_PROFILE_DESCRIPTION,
	MAX_PROFILE_NAME,
	PROVIDER_PATTERN,
	secretRefProblem,
	type ProfileAuthProblem,
} from "../../protocol/profiles.ts";
import { ErrorCode, HelmError, invalidParams } from "../../protocol/errors.ts";
import {
	type ProfileRegistry,
	profileAgentDir,
	profileAuthPath,
	profileChildEnv,
	profilesDir,
	describeCredentials,
	readProfiles,
	RESERVED_PROFILE_IDS,
	writeProfiles,
	type ClaudeLogin,
	claudeLogin,
	claudeProvider,
	requireClaudePlugin,
} from "../../store/profiles.ts";
import { ensureMachine } from "../../store/machine.ts";
import { slugify } from "../../store/store.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { authHealthFor } from "./auth-health.ts";
import { providerUsers } from "./provider-users.ts";
import { type LockOptions, type PiAuthData, readPiAuth, updatePiAuth } from "../settings/pi-auth.ts";
import { basename, dirname, join } from "node:path";
import { extensionEntryPath } from "../../client/ensure-daemon.ts";
import { ENV } from "../../protocol/env.ts";
import { CLAUDE_ACCOUNT_PROVIDER, CLAUDE_PROVIDER } from "../../protocol/provider-map.ts";
import { loadProviderMap } from "../../store/config.ts";

export interface ProfilesPluginOptions {
	/** Environment for Pi's shared agent directory (`PI_CODING_AGENT_DIR`). Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	lock?: LockOptions;
	/** How often profile auth files are checked for changes (login in a Terminal). Default 1000. */
	watchMs?: number;
}

function text(value: unknown, what: string, max: number): string {
	if (typeof value !== "string" || value.trim() === "") throw invalidParams(`${what} is required`);
	const v = value.trim();
	if (v.length > max) throw invalidParams(`${what} is longer than ${max} characters`);
	return v;
}

/** A policy from `profile.update`, checked; `local-only` pins this machine. */
function machinePolicy(raw: unknown, here: string): ProfileMachinePolicy {
	if (!raw || typeof raw !== "object") throw invalidParams("machinePolicy must be an object or null");
	const { mode, machines } = raw as { mode?: unknown; machines?: unknown };
	if (mode === "any") return { mode };
	if (mode === "local-only") return { mode, machines: [here] };
	if (mode !== "allow") throw invalidParams('machinePolicy.mode must be "any", "allow" or "local-only"');
	if (!Array.isArray(machines) || machines.length === 0)
		throw invalidParams("machinePolicy allow needs at least one machine id");
	const ids: string[] = [];
	for (const m of machines) {
		if (typeof m !== "string" || !MACHINE_ID_PATTERN.test(m)) throw invalidParams(`"${String(m)}" is not a machine id`);
		if (!ids.includes(m)) ids.push(m);
	}
	return { mode, machines: ids };
}

/** Secret references from `profile.update`, checked (names and the `<scheme>://` form; never values). */
function secretRefs(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidParams("secrets must be an object or null");
	const out: Record<string, string> = {};
	for (const [name, ref] of Object.entries(raw)) {
		if (typeof ref !== "string") throw invalidParams(`the reference of ${name} must be a string`);
		const problem = secretRefProblem(name, ref.trim());
		if (problem) throw invalidParams(problem);
		out[name] = ref.trim();
	}
	return out;
}

function loginProviders(raw: unknown): string[] {
	if (!Array.isArray(raw)) throw invalidParams("logins must be a list of provider names or null");
	const out: string[] = [];
	for (const p of raw) {
		if (typeof p !== "string" || !PROVIDER_PATTERN.test(p))
			throw invalidParams(`"${String(p)}" is not a provider name`);
		if (!out.includes(p)) out.push(p);
	}
	return out;
}

/** Pi for the Claude sign-in: only the plugin and Helm's `claude-login`, and no session. */
const CLAUDE_LOGIN_PI_ARGS: readonly string[] = [
	"--no-session",
	"--no-extensions",
	"--no-mcp",
	"--no-skills",
	"--no-prompt-templates",
	"--no-context-files",
	"--no-themes",
];

function claudeLoginEntryPath(): string {
	return join(dirname(extensionEntryPath()), "claude-login", basename(extensionEntryPath()));
}

export function profilesPlugin(options: ProfilesPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const paths = ctx.paths;

		const health = authHealthFor(ctx);
		health.attach({
			readCredential: (profileId, provider) => {
				const auth = readPiAuth(profileAuthPath(paths, profileId, env));
				if (provider !== CLAUDE_PROVIDER) return auth[provider];
				return auth[claudeProvider(paths, profileId, loadProviderMap(paths.configLocal), env)];
			},
			users: (profileId, providers, missing) => providerUsers(ctx, env, profileId, providers, missing),
			now: () => Date.now(),
			changed: (profileId) => ctx.publish({ type: "settings.changed", fields: [`profile:${profileId}`] }),
		});
		// A model, thread default, profile or helper model changed, or a thread or task ended.
		const offEvents = ctx.onEvent((event) => {
			if (PRUNE_ON.has(event.type)) health.prune();
		});
		const liveThread = (id: string): boolean => {
			const t = ctx.store.getThread(id);
			return t !== undefined && t.state === "error";
		};

		/**
		 * A profile's problems with Claude's named by what to sign in to: an account (`pi-sub-anthropic`)
		 * unless the profile uses an API key. A login that still works the old way is one too (`moved`).
		 */
		const claudeProblems = (
			record: ProfileRecord,
			claude: ClaudeLogin,
			problems: ProfileAuthProblem[],
		): ProfileAuthProblem[] => {
			// A machine map that names `anthropic` is the user's own choice of login.
			if (loadProviderMap(paths.configLocal).providers?.[CLAUDE_PROVIDER]) return problems;
			const out = problems.map((p) =>
				p.provider === CLAUDE_PROVIDER && claude !== "api_key" ? { ...p, provider: CLAUDE_ACCOUNT_PROVIDER } : p,
			);
			if (claude !== "old_account" || out.some((p) => p.provider === CLAUDE_ACCOUNT_PROVIDER)) return out;
			const users = providerUsers(ctx, env, record.id, new Set([CLAUDE_PROVIDER]), false);
			if (record.id === MAIN_PROFILE_ID) users.unshift("Orchestrator");
			if (users.length === 0) return out;
			out.push({
				provider: CLAUDE_ACCOUNT_PROVIDER,
				kind: "moved",
				message:
					"Claude account logins go through pi-sub-anthropic now. The old login is used until you sign in again.",
				since: record.updatedAt,
				threads: [],
				users,
			});
			return out;
		};

		const info = (registry: ProfileRegistry, record: ProfileRecord): ProfileInfo => {
			let credentials: ProfileInfo["credentials"] = [];
			try {
				credentials = describeCredentials(readPiAuth(profileAuthPath(paths, record.id, env)));
			} catch {
				// unreadable auth.json: report none; doctor says why
			}
			const claude = claudeLogin(paths, record.id, env);
			const authProblems = claudeProblems(record, claude, health.problems(record.id, liveThread));
			return {
				...record,
				...(authProblems.length > 0 ? { authProblems } : {}),
				...(claude !== "none" ? { claude } : {}),
				default: registry.defaultId === record.id,
				builtin: record.id === MAIN_PROFILE_ID,
				agentDir: profileAgentDir(paths, record.id, env),
				credentials,
				agents: ctx.store
					.listAgents({ includeArchived: true })
					.filter((c) => (c.profile ?? MAIN_PROFILE_ID) === record.id)
					.map((c) => c.id),
			};
		};
		const find = (registry: ProfileRegistry, id: unknown): ProfileRecord => {
			if (typeof id !== "string" || id === "") throw invalidParams("profileId is required");
			const record = registry.profiles.find((c) => c.id === id);
			if (!record) throw new HelmError(ErrorCode.NotFound, `no profile ${id}`);
			return record;
		};
		/** The registry, for a change: refused while profiles.json cannot be read (it would be overwritten). */
		const writable = (): ProfileRegistry => {
			const registry = readProfiles(paths);
			if (registry.problem) throw new HelmError(ErrorCode.InvalidState, registry.problem);
			return registry;
		};
		const changed = (what: string): void => {
			ctx.publish({ type: "settings.changed", fields: [`profile:${what}`] });
		};

		ctx.handlers.register("profile.list", () => {
			const registry = readProfiles(paths);
			return { profiles: registry.profiles.map((c) => info(registry, c)), defaultId: registry.defaultId };
		});

		ctx.handlers.register("profile.create", (params) => {
			const registry = writable();
			const name = text(params.name, "name", MAX_PROFILE_NAME);
			const id = params.id !== undefined ? text(params.id, "id", 24).toLowerCase() : slugify(name, 24);
			if (!PROFILE_ID_PATTERN.test(id))
				throw invalidParams(
					"id may hold lowercase letters, digits and - (at most 24), starting with a letter or digit",
				);
			if (RESERVED_PROFILE_IDS.includes(id)) throw invalidParams(`${id} is reserved; pick another id`);
			if (registry.profiles.some((c) => c.id === id)) throw new HelmError(ErrorCode.Conflict, `profile ${id} exists`);
			if (registry.profiles.some((c) => c.name.toLowerCase() === name.toLowerCase()))
				throw new HelmError(ErrorCode.Conflict, `a profile is already named ${name}`);
			const now = new Date().toISOString();
			const record: ProfileRecord = { id, name, createdAt: now, updatedAt: now };
			if (params.description !== undefined && params.description !== null && params.description.trim() !== "")
				record.description = text(params.description, "description", MAX_PROFILE_DESCRIPTION);
			registry.profiles.push(record);
			if (params.makeDefault === true) registry.defaultId = id;
			// The directory first: a profile in the registry always has one.
			profileChildEnv(paths, id, env);
			writeProfiles(paths, registry);
			ctx.log.info(`profiles: created ${id}`);
			changed(id);
			return { profile: info(registry, record) };
		});

		ctx.handlers.register("profile.update", (params) => {
			const registry = writable();
			const record = find(registry, params.profileId);
			const patch = params.patch;
			if (!patch || typeof patch !== "object") throw invalidParams("patch is required");
			if (patch.name !== undefined) {
				const name = text(patch.name, "name", MAX_PROFILE_NAME);
				if (registry.profiles.some((c) => c.id !== record.id && c.name.toLowerCase() === name.toLowerCase()))
					throw new HelmError(ErrorCode.Conflict, `a profile is already named ${name}`);
				record.name = name;
			}
			// The private fields stay off machines the policy excludes (their file is not synced there).
			const here = ensureMachine(paths.machine).id;
			const privateChange =
				patch.description !== undefined || patch.secrets !== undefined || patch.logins !== undefined;
			if (privateChange && !canRunOn(record, here))
				throw new HelmError(
					ErrorCode.InvalidState,
					`${record.id} may not run on this machine (${here}); change its description, secrets and logins on a machine it allows`,
				);
			if (patch.description === null || patch.description === "") delete record.description;
			else if (patch.description !== undefined)
				record.description = text(patch.description, "description", MAX_PROFILE_DESCRIPTION);
			if (patch.machinePolicy === null) delete record.machinePolicy;
			else if (patch.machinePolicy !== undefined) record.machinePolicy = machinePolicy(patch.machinePolicy, here);
			if (patch.secrets === null) delete record.secrets;
			else if (patch.secrets !== undefined) {
				const secrets = secretRefs(patch.secrets);
				if (Object.keys(secrets).length > 0) record.secrets = secrets;
				else delete record.secrets;
			}
			if (patch.logins === null) delete record.logins;
			else if (patch.logins !== undefined) {
				const logins = loginProviders(patch.logins);
				if (logins.length > 0) record.logins = logins;
				else delete record.logins;
			}
			record.updatedAt = new Date().toISOString();
			writeProfiles(paths, registry);
			changed(record.id);
			return { profile: info(registry, record) };
		});

		ctx.handlers.register("profile.delete", (params) => {
			const registry = writable();
			const record = find(registry, params.profileId);
			if (record.id === MAIN_PROFILE_ID)
				throw new HelmError(ErrorCode.InvalidState, "main is Pi's own login and cannot be removed");
			if (registry.defaultId === record.id)
				throw new HelmError(
					ErrorCode.InvalidState,
					`${record.id} is the default profile; make another the default first`,
				);
			const users = ctx.store
				.listAgents({ includeArchived: true })
				.filter((c) => c.profile === record.id)
				.map((c) => c.id);
			if (users.length > 0)
				throw new HelmError(
					ErrorCode.InvalidState,
					`agents use ${record.id}: ${users.join(", ")}; move them first (helm agent set <agent> --profile <id>)`,
				);
			registry.profiles = registry.profiles.filter((c) => c.id !== record.id);
			writeProfiles(paths, registry);
			// Its credentials go with it.
			rmSync(profileAgentDir(paths, record.id, env), { recursive: true, force: true });
			ctx.log.info(`profiles: removed ${record.id}`);
			changed(record.id);
			return { deleted: true as const };
		});

		ctx.handlers.register("profile.setDefault", (params) => {
			const registry = writable();
			const record = find(registry, params.profileId);
			registry.defaultId = record.id;
			writeProfiles(paths, registry);
			changed(record.id);
			return { profile: info(registry, record) };
		});

		ctx.handlers.register("profile.setCredentials", async (params) => {
			const registry = readProfiles(paths);
			const record = find(registry, params.profileId);
			const set: Record<string, string> = {};
			for (const [provider, value] of Object.entries(params.set ?? {})) {
				if (!PROVIDER_PATTERN.test(provider)) throw invalidParams(`"${provider}" is not a provider name`);
				if (typeof value !== "string") throw invalidParams(`the ${provider} key must be a string`);
				const problem = apiKeyProblem(provider, value.trim());
				if (problem) throw invalidParams(problem);
				set[provider] = value.trim();
			}
			const clear = Array.isArray(params.clear) ? params.clear : [];
			for (const provider of clear)
				if (typeof provider !== "string" || !PROVIDER_PATTERN.test(provider))
					throw invalidParams(`"${String(provider)}" is not a provider name`);
			if (Object.keys(set).length === 0 && clear.length === 0) throw invalidParams("nothing to change");
			profileChildEnv(paths, record.id, env);
			const path = profileAuthPath(paths, record.id, env);
			const result = await updatePiAuth(
				path,
				(current) => {
					const next: PiAuthData = { ...current };
					const touched: string[] = [];
					for (const provider of clear) {
						if (next[provider] === undefined) continue;
						delete next[provider];
						touched.push(provider);
					}
					for (const [provider, key] of Object.entries(set)) {
						const old = next[provider];
						if (old?.type === "api_key" && old.key === key) continue;
						// Keep what Pi stored beside the key (an `env` object), unless it was a login.
						next[provider] = old?.type === "api_key" ? { ...old, key } : { type: "api_key", key };
						if (!touched.includes(provider)) touched.push(provider);
					}
					return touched.length > 0 ? { data: next, result: touched } : { result: touched };
				},
				options.lock,
			);
			if (result.length > 0) {
				// Provider names only: values never reach the log or the event stream.
				ctx.log.info(`profiles: credentials of ${record.id} changed (${result.join(", ")})`);
				changed(record.id);
			}
			return { profile: info(registry, record), changed: result };
		});

		ctx.handlers.register("profile.login", (params) => {
			const registry = readProfiles(paths);
			const record = find(registry, params.profileId);
			const asked = params.provider === undefined ? CLAUDE_PROVIDER : params.provider;
			if (typeof asked !== "string" || !PROVIDER_PATTERN.test(asked))
				throw invalidParams(`"${String(asked)}" is not a provider name`);
			// An account login to Claude is always the plugin's, never Pi's built-in one.
			const provider = asked === CLAUDE_PROVIDER ? CLAUDE_ACCOUNT_PROVIDER : asked;
			if (provider === CLAUDE_ACCOUNT_PROVIDER) {
				let plugin: string;
				try {
					plugin = requireClaudePlugin(env);
				} catch (error) {
					throw new HelmError(ErrorCode.InvalidState, (error as Error).message);
				}
				return {
					profile: info(registry, record),
					provider,
					env: { ...profileChildEnv(paths, record.id, env), [ENV.role]: "" },
					args: [...CLAUDE_LOGIN_PI_ARGS, "-e", plugin, "-e", claudeLoginEntryPath()],
				};
			}
			return {
				profile: info(registry, record),
				provider,
				env: profileChildEnv(paths, record.id, env),
				args: ["auth", "login", provider],
			};
		});

		ensureLayout(ctx, env);

		// A login happens in a Terminal, outside helmd: watch every profile's auth.json (mtime and
		// size, never its content) and say which profile changed, so the app shows it at once.
		const signatures = new Map<string, string>();
		let primed = false;
		const watch = (): void => {
			try {
				const registry = readProfiles(paths);
				const seen = new Set<string>();
				for (const c of registry.profiles) {
					seen.add(c.id);
					let signature = "none";
					try {
						const st = statSync(profileAuthPath(paths, c.id, env));
						signature = `${st.mtimeMs}:${st.size}`;
					} catch {
						// no auth.json yet
					}
					// A profile first seen after the first pass started without an auth.json.
					const before = signatures.get(c.id) ?? (primed ? "none" : undefined);
					signatures.set(c.id, signature);
					if (before !== undefined && before !== signature) {
						health.recheck(c.id);
						changed(c.id);
					}
				}
				for (const id of signatures.keys()) if (!seen.has(id)) signatures.delete(id);
			} catch {
				// unreadable registry: the next tick looks again
			}
		};
		watch();
		primed = true;
		const timer = setInterval(watch, options.watchMs ?? AUTH_WATCH_MS);
		timer.unref();
		return () => {
			offEvents();
			clearInterval(timer);
		};
	};
}

const AUTH_WATCH_MS = 1000;

/** Events after which a login problem may have lost its last user. */
const PRUNE_ON: ReadonlySet<string> = new Set([
	"agent.changed",
	"settings.changed",
	"task.changed",
	"thread.archived",
	"thread.state",
]);

/** At start: refresh every profile's links (an extension installed meanwhile), quietly. */
function ensureLayout(ctx: DaemonContext, env: NodeJS.ProcessEnv): void {
	const registry = readProfiles(ctx.paths);
	if (registry.profiles.length <= 1) return;
	for (const c of registry.profiles) {
		try {
			profileChildEnv(ctx.paths, c.id, env);
		} catch (error) {
			ctx.log.warn(`profiles: preparing ${profilesDir(ctx.paths)}/${c.id} failed: ${(error as Error).message}`);
		}
	}
}

export const defaultProfilesPlugin: DaemonPlugin = profilesPlugin();
export { apiKeyProvider, materializeProfileSecrets, profileReadiness } from "./secrets.ts";
