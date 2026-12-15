/**
 * Profile secret materialization (portable agents P0-7). At child start helmd resolves the
 * profile's secret references (`profile.secrets`: env var name -> `<scheme>://...`) through the
 * secrets registry and passes the values as environment variables. A `<PROVIDER>_API_KEY` secret
 * of a profile with its own agent directory is also written into that directory's `auth.json`
 * (0600, under Pi's lock) as an `api_key` credential, so Pi and `missingLogin` see the login. An
 * OAuth login already there is never replaced, and `main` (Pi's own directory) is never written.
 *
 * Values never go into logs, errors or events: the registry registers each one for redaction,
 * and errors name only the variable and the reference.
 */

import { MAIN_PROFILE_ID, type ProfileRecord } from "../../protocol/profiles.ts";
import { missingLogin, profileAuthPath, readProfiles } from "../../store/profiles.ts";
import type { DaemonContext } from "../context.ts";
import { tryParseSecretRef } from "../secrets/ref.ts";
import type { SecretsRegistry } from "../secrets/registry.ts";
import { type LockOptions, updatePiAuth } from "../settings/pi-auth.ts";
import { errorMessage } from "../supervisor/util.ts";

/** `ANTHROPIC_API_KEY` -> `anthropic`, `OPENAI_CODEX_API_KEY` -> `openai-codex`; else undefined. */
export function apiKeyProvider(name: string): string | undefined {
	const m = /^([A-Z0-9]+(?:_[A-Z0-9]+)*)_API_KEY$/.exec(name);
	return m?.[1] ? m[1].toLowerCase().replace(/_/g, "-") : undefined;
}

export interface MaterializeOptions {
	env?: NodeJS.ProcessEnv;
	lock?: LockOptions;
}

/**
 * Resolve a profile's secrets and return the environment its children get. Throws (naming the
 * variable and reference, never a value) when a reference cannot be resolved, so the child does
 * not start on missing credentials. No secrets: `{}`, without touching the registry.
 */
export async function materializeProfileSecrets(
	ctx: Pick<DaemonContext, "paths">,
	registry: SecretsRegistry | undefined,
	profileId: string | undefined,
	options: MaterializeOptions = {},
): Promise<Record<string, string>> {
	const id = profileId ?? MAIN_PROFILE_ID;
	const record = readProfiles(ctx.paths).profiles.find((p) => p.id === id);
	const secrets = record?.secrets;
	if (!secrets || Object.keys(secrets).length === 0) return {};
	if (!registry) throw new Error(`profile ${id} has secrets but no secret providers are loaded`);
	const out: Record<string, string> = {};
	for (const [name, ref] of Object.entries(secrets)) {
		try {
			out[name] = (await registry.resolve(ref)).value;
		} catch (error) {
			throw new Error(`profile ${id}: cannot resolve ${name} (${ref}): ${errorMessage(error)}`);
		}
	}
	if (id !== MAIN_PROFILE_ID) {
		const keys = Object.entries(out).flatMap(([name, value]) => {
			const provider = apiKeyProvider(name);
			return provider ? [[provider, value] as const] : [];
		});
		if (keys.length > 0) {
			await updatePiAuth(
				profileAuthPath(ctx.paths, id, options.env ?? process.env),
				(data) => {
					let changed = false;
					for (const [provider, key] of keys) {
						const existing = data[provider];
						if (existing && existing.type !== "api_key") continue; // keep an OAuth login
						if (existing?.key === key) continue;
						data[provider] = { type: "api_key", key };
						changed = true;
					}
					return changed ? { data, result: undefined } : { result: undefined };
				},
				options.lock,
			);
		}
	}
	return out;
}

/**
 * What to fix on this machine before `profile` can run here (empty when nothing): secret
 * providers its references need that are not ready ("unlock 1Password"), and per-machine logins
 * it lists that this machine lacks. For handover ("log in on this machine") and `helm doctor`.
 */
export async function profileReadiness(
	ctx: Pick<DaemonContext, "paths">,
	registry: SecretsRegistry | undefined,
	profile: ProfileRecord,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
	const problems: string[] = [];
	const schemes = new Set<string>();
	for (const ref of Object.values(profile.secrets ?? {})) {
		const parsed = tryParseSecretRef(ref);
		if (parsed) schemes.add(parsed.provider);
	}
	if (schemes.size > 0) {
		const statuses = registry ? await registry.status() : [];
		for (const scheme of [...schemes].sort()) {
			const status = statuses.find((s) => s.id === scheme);
			if (!status)
				problems.push(`secret provider ${scheme} is not enabled on this machine (secrets.providers.${scheme})`);
			else if (!status.ready)
				problems.push(`secret provider ${scheme} is not ready: ${status.message ?? status.reason ?? "unavailable"}`);
		}
	}
	const secretNames = new Set(Object.keys(profile.secrets ?? {}));
	for (const provider of profile.logins ?? []) {
		const missing = missingLogin(ctx.paths, profile.id, provider, env, secretNames);
		if (missing) problems.push(missing);
	}
	return problems;
}
