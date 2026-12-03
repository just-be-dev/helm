/**
 * helmd plugin: profiles (`profile.*`, see `src/protocol/profiles.ts`). helmd owns the registry and
 * each profile's agent directory; credentials go into the profile's auth.json under Pi's lock (the
 * same read-modify-write as Settings, `../settings/pi-auth.ts`). Secret values are never logged,
 * never put in an error or an event, and never returned.
 */

import { rmSync, statSync } from "node:fs";
import {
	apiKeyProblem,
	PROFILE_ID_PATTERN,
	type ProfileInfo,
	type ProfileRecord,
	MAIN_PROFILE_ID,
	MAX_PROFILE_DESCRIPTION,
	MAX_PROFILE_NAME,
	PROVIDER_PATTERN,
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
	writeProfiles,
} from "../../store/profiles.ts";
import { slugify } from "../../store/store.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { type LockOptions, type PiAuthData, readPiAuth, updatePiAuth } from "../settings/pi-auth.ts";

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

export function profilesPlugin(options: ProfilesPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const paths = ctx.paths;

		const info = (registry: ProfileRegistry, record: ProfileRecord): ProfileInfo => {
			let credentials: ProfileInfo["credentials"] = [];
			try {
				credentials = describeCredentials(readPiAuth(profileAuthPath(paths, record.id, env)));
			} catch {
				// unreadable auth.json: report none; doctor says why
			}
			return {
				...record,
				default: registry.defaultId === record.id,
				builtin: record.id === MAIN_PROFILE_ID,
				agentDir: profileAgentDir(paths, record.id, env),
				credentials,
				captains: ctx.store
					.listCaptains({ includeArchived: true })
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
			if (patch.description === null || patch.description === "") delete record.description;
			else if (patch.description !== undefined)
				record.description = text(patch.description, "description", MAX_PROFILE_DESCRIPTION);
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
				.listCaptains({ includeArchived: true })
				.filter((c) => c.profile === record.id)
				.map((c) => c.id);
			if (users.length > 0)
				throw new HelmError(
					ErrorCode.InvalidState,
					`captains use ${record.id}: ${users.join(", ")}; move them first (helm captain set <captain> --profile <id>)`,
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
			const provider = params.provider === undefined ? "anthropic" : params.provider;
			if (typeof provider !== "string" || !PROVIDER_PATTERN.test(provider))
				throw invalidParams(`"${String(provider)}" is not a provider name`);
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
					if (before !== undefined && before !== signature) changed(c.id);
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
		return () => clearInterval(timer);
	};
}

const AUTH_WATCH_MS = 1000;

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
