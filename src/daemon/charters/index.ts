/**
 * helmd plugin: charters (`charter.*`, see `src/protocol/charters.ts`). helmd owns the registry and
 * each charter's agent directory; credentials go into the charter's auth.json under Pi's lock (the
 * same read-modify-write as Settings, `../settings/pi-auth.ts`). Secret values are never logged,
 * never put in an error or an event, and never returned.
 */

import { rmSync, statSync } from "node:fs";
import {
	apiKeyProblem,
	CHARTER_ID_PATTERN,
	type CharterInfo,
	type CharterRecord,
	MAIN_CHARTER_ID,
	MAX_CHARTER_DESCRIPTION,
	MAX_CHARTER_NAME,
	PROVIDER_PATTERN,
} from "../../protocol/charters.ts";
import { ErrorCode, HelmError, invalidParams } from "../../protocol/errors.ts";
import {
	type CharterRegistry,
	charterAgentDir,
	charterAuthPath,
	charterChildEnv,
	chartersDir,
	describeCredentials,
	readCharters,
	writeCharters,
} from "../../store/charters.ts";
import { slugify } from "../../store/store.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { type LockOptions, type PiAuthData, readPiAuth, updatePiAuth } from "../settings/pi-auth.ts";

export interface ChartersPluginOptions {
	/** Environment for Pi's shared agent directory (`PI_CODING_AGENT_DIR`). Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	lock?: LockOptions;
	/** How often charter auth files are checked for changes (login in a Terminal). Default 1000. */
	watchMs?: number;
}

function text(value: unknown, what: string, max: number): string {
	if (typeof value !== "string" || value.trim() === "") throw invalidParams(`${what} is required`);
	const v = value.trim();
	if (v.length > max) throw invalidParams(`${what} is longer than ${max} characters`);
	return v;
}

export function chartersPlugin(options: ChartersPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const paths = ctx.paths;

		const info = (registry: CharterRegistry, record: CharterRecord): CharterInfo => {
			let credentials: CharterInfo["credentials"] = [];
			try {
				credentials = describeCredentials(readPiAuth(charterAuthPath(paths, record.id, env)));
			} catch {
				// unreadable auth.json: report none; doctor says why
			}
			return {
				...record,
				default: registry.defaultId === record.id,
				builtin: record.id === MAIN_CHARTER_ID,
				agentDir: charterAgentDir(paths, record.id, env),
				credentials,
				captains: ctx.store
					.listCaptains({ includeArchived: true })
					.filter((c) => (c.charter ?? MAIN_CHARTER_ID) === record.id)
					.map((c) => c.id),
			};
		};
		const find = (registry: CharterRegistry, id: unknown): CharterRecord => {
			if (typeof id !== "string" || id === "") throw invalidParams("charterId is required");
			const record = registry.charters.find((c) => c.id === id);
			if (!record) throw new HelmError(ErrorCode.NotFound, `no charter ${id}`);
			return record;
		};
		/** The registry, for a change: refused while charters.json cannot be read (it would be overwritten). */
		const writable = (): CharterRegistry => {
			const registry = readCharters(paths);
			if (registry.problem) throw new HelmError(ErrorCode.InvalidState, registry.problem);
			return registry;
		};
		const changed = (what: string): void => {
			ctx.publish({ type: "settings.changed", fields: [`charter:${what}`] });
		};

		ctx.handlers.register("charter.list", () => {
			const registry = readCharters(paths);
			return { charters: registry.charters.map((c) => info(registry, c)), defaultId: registry.defaultId };
		});

		ctx.handlers.register("charter.create", (params) => {
			const registry = writable();
			const name = text(params.name, "name", MAX_CHARTER_NAME);
			const id = params.id !== undefined ? text(params.id, "id", 24).toLowerCase() : slugify(name, 24);
			if (!CHARTER_ID_PATTERN.test(id))
				throw invalidParams(
					"id may hold lowercase letters, digits and - (at most 24), starting with a letter or digit",
				);
			if (registry.charters.some((c) => c.id === id)) throw new HelmError(ErrorCode.Conflict, `charter ${id} exists`);
			if (registry.charters.some((c) => c.name.toLowerCase() === name.toLowerCase()))
				throw new HelmError(ErrorCode.Conflict, `a charter is already named ${name}`);
			const now = new Date().toISOString();
			const record: CharterRecord = { id, name, createdAt: now, updatedAt: now };
			if (params.description !== undefined && params.description !== null && params.description.trim() !== "")
				record.description = text(params.description, "description", MAX_CHARTER_DESCRIPTION);
			registry.charters.push(record);
			if (params.makeDefault === true) registry.defaultId = id;
			// The directory first: a charter in the registry always has one.
			charterChildEnv(paths, id, env);
			writeCharters(paths, registry);
			ctx.log.info(`charters: created ${id}`);
			changed(id);
			return { charter: info(registry, record) };
		});

		ctx.handlers.register("charter.update", (params) => {
			const registry = writable();
			const record = find(registry, params.charterId);
			const patch = params.patch;
			if (!patch || typeof patch !== "object") throw invalidParams("patch is required");
			if (patch.name !== undefined) {
				const name = text(patch.name, "name", MAX_CHARTER_NAME);
				if (registry.charters.some((c) => c.id !== record.id && c.name.toLowerCase() === name.toLowerCase()))
					throw new HelmError(ErrorCode.Conflict, `a charter is already named ${name}`);
				record.name = name;
			}
			if (patch.description === null || patch.description === "") delete record.description;
			else if (patch.description !== undefined)
				record.description = text(patch.description, "description", MAX_CHARTER_DESCRIPTION);
			record.updatedAt = new Date().toISOString();
			writeCharters(paths, registry);
			changed(record.id);
			return { charter: info(registry, record) };
		});

		ctx.handlers.register("charter.delete", (params) => {
			const registry = writable();
			const record = find(registry, params.charterId);
			if (record.id === MAIN_CHARTER_ID)
				throw new HelmError(ErrorCode.InvalidState, "main is Pi's own login and cannot be removed");
			if (registry.defaultId === record.id)
				throw new HelmError(
					ErrorCode.InvalidState,
					`${record.id} is the default charter; make another the default first`,
				);
			const users = ctx.store
				.listCaptains({ includeArchived: true })
				.filter((c) => c.charter === record.id)
				.map((c) => c.id);
			if (users.length > 0)
				throw new HelmError(
					ErrorCode.InvalidState,
					`captains sail under ${record.id}: ${users.join(", ")}; move them first (helm captain set <captain> --charter <id>)`,
				);
			registry.charters = registry.charters.filter((c) => c.id !== record.id);
			writeCharters(paths, registry);
			// Its credentials go with it.
			rmSync(charterAgentDir(paths, record.id, env), { recursive: true, force: true });
			ctx.log.info(`charters: removed ${record.id}`);
			changed(record.id);
			return { deleted: true as const };
		});

		ctx.handlers.register("charter.setDefault", (params) => {
			const registry = writable();
			const record = find(registry, params.charterId);
			registry.defaultId = record.id;
			writeCharters(paths, registry);
			changed(record.id);
			return { charter: info(registry, record) };
		});

		ctx.handlers.register("charter.setCredentials", async (params) => {
			const registry = readCharters(paths);
			const record = find(registry, params.charterId);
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
			charterChildEnv(paths, record.id, env);
			const path = charterAuthPath(paths, record.id, env);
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
				ctx.log.info(`charters: credentials of ${record.id} changed (${result.join(", ")})`);
				changed(record.id);
			}
			return { charter: info(registry, record), changed: result };
		});

		ctx.handlers.register("charter.login", (params) => {
			const registry = readCharters(paths);
			const record = find(registry, params.charterId);
			const provider = params.provider === undefined ? "anthropic" : params.provider;
			if (typeof provider !== "string" || !PROVIDER_PATTERN.test(provider))
				throw invalidParams(`"${String(provider)}" is not a provider name`);
			return {
				charter: info(registry, record),
				provider,
				env: charterChildEnv(paths, record.id, env),
				args: ["auth", "login", provider],
			};
		});

		ensureLayout(ctx, env);

		// A login happens in a Terminal, outside helmd: watch every charter's auth.json (mtime and
		// size, never its content) and say which charter changed, so the app shows it at once.
		const signatures = new Map<string, string>();
		let primed = false;
		const watch = (): void => {
			try {
				const registry = readCharters(paths);
				const seen = new Set<string>();
				for (const c of registry.charters) {
					seen.add(c.id);
					let signature = "none";
					try {
						const st = statSync(charterAuthPath(paths, c.id, env));
						signature = `${st.mtimeMs}:${st.size}`;
					} catch {
						// no auth.json yet
					}
					// A charter first seen after the first pass started without an auth.json.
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

/** At start: refresh every charter's links (an extension installed meanwhile), quietly. */
function ensureLayout(ctx: DaemonContext, env: NodeJS.ProcessEnv): void {
	const registry = readCharters(ctx.paths);
	if (registry.charters.length <= 1) return;
	for (const c of registry.charters) {
		try {
			charterChildEnv(ctx.paths, c.id, env);
		} catch (error) {
			ctx.log.warn(`charters: preparing ${chartersDir(ctx.paths)}/${c.id} failed: ${(error as Error).message}`);
		}
	}
}

export const defaultChartersPlugin: DaemonPlugin = chartersPlugin();
