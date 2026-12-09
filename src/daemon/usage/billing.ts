/**
 * Billing mode of a model call: whether its provider ran on a subscription login, an API key, or
 * neither, read from the `auth.json` of the profile the call ran under (Pi's own for Orchestrator, the
 * router and agents of `main`). helmd tags each ledger row when it records it; rows written
 * before the tag existed are resolved the same way when a summary reads them.
 */

import { readFileSync, statSync } from "node:fs";
import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import type { UsageBilling } from "../../protocol/usage.ts";
import type { HelmPaths } from "../../store/paths.ts";
import { profileAuthPath } from "../../store/profiles.ts";

/**
 * Providers whose `pi auth login` is not a subscription: the login mints a key that is billed
 * per call (OpenRouter's OAuth flow).
 */
const METERED_LOGINS = new Set(["openrouter"]);

/** The billing mode of `provider` given an auth.json object. Pure. */
export function billingOf(auth: Record<string, unknown> | undefined, provider: string): UsageBilling {
	const entry = auth?.[provider];
	if (!entry || typeof entry !== "object") return "other";
	const type = (entry as { type?: unknown }).type;
	if (type === "api_key") return "api";
	if (type === "oauth") return METERED_LOGINS.has(provider) ? "api" : "subscription";
	return "other";
}

/** "anthropic" from "anthropic/claude-opus-5-5". */
export function providerOf(model: string): string {
	const i = model.indexOf("/");
	return i < 0 ? model : model.slice(0, i);
}

/** Read an auth.json for its credential types only; `undefined` when missing or unreadable. */
function readAuthTypes(path: string): Record<string, unknown> | undefined {
	try {
		const data = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, "")) as unknown;
		if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
		// Keep the types, drop the secrets.
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
			if (v && typeof v === "object") out[k] = { type: (v as { type?: unknown }).type };
		}
		return out;
	} catch {
		return undefined;
	}
}

/** Resolves billing modes, re-reading a profile's auth.json only when it changed. */
export class BillingResolver {
	private readonly paths: HelmPaths;
	private readonly env: NodeJS.ProcessEnv;
	private readonly profileOf: (agentId: string) => string | undefined;
	private readonly cache = new Map<
		string,
		{ mtimeMs: number; size: number; auth: Record<string, unknown> | undefined }
	>();

	constructor(paths: HelmPaths, env: NodeJS.ProcessEnv, profileOf: (agentId: string) => string | undefined) {
		this.paths = paths;
		this.env = env;
		this.profileOf = profileOf;
	}

	private auth(profileId: string): Record<string, unknown> | undefined {
		const path = profileAuthPath(this.paths, profileId, this.env);
		let st: { mtimeMs: number; size: number } | undefined;
		try {
			st = statSync(path);
		} catch {
			st = undefined;
		}
		if (!st) {
			this.cache.delete(path);
			return undefined;
		}
		const have = this.cache.get(path);
		if (have && have.mtimeMs === st.mtimeMs && have.size === st.size) return have.auth;
		const auth = readAuthTypes(path);
		this.cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, auth });
		return auth;
	}

	/** The profile a source's calls run under: its agent's, `main` for Orchestrator and the router. */
	profile(agentId: string | undefined): string {
		return (agentId !== undefined ? this.profileOf(agentId) : undefined) ?? MAIN_PROFILE_ID;
	}

	/**
	 * Billing mode of a call of `model` by a source of `agentId` (none: Orchestrator, the router), on
	 * `profileId`'s login when the call was recorded with one, else the agent's profile now.
	 */
	billing(agentId: string | undefined, model: string, profileId?: string): UsageBilling {
		return billingOf(this.auth(profileId ?? this.profile(agentId)), providerOf(model));
	}
}
