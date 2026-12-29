/**
 * Per-machine model providers. Synced settings (`config.json`, agent settings, thread kinds) name a
 * neutral provider such as `anthropic/claude-sonnet-5-5`; `config.local.json` (never synced) says
 * which provider runs it on this machine (`providers: { "anthropic": "pi-sub-anthropic" }`). The
 * mapping is applied whenever Helm starts a Pi child with a model, so each machine rewrites the same
 * synced ref its own way. Pure: no I/O.
 *
 * Claude needs no map: a profile signed in with an account runs `anthropic/…` on `pi-sub-anthropic`,
 * one with an API key on `anthropic` (`profileProviderMap` in `src/store/profiles.ts` adds that entry).
 * An explicit `anthropic` entry here still wins.
 *
 * Model ids can differ between providers. A mapped ref keeps its id when the target provider has it;
 * otherwise `modelIds` (`"pi-sub-anthropic/claude-haiku-5-5": "claude-haiku-4-5"`) names one, else
 * the newest model of the same family (`claude-haiku`) in the target provider's `pi --list-models`.
 */

import type { ModelRef } from "./model.ts";

export interface ProviderMap {
	/** Source provider to the provider that runs its models on this machine. */
	providers?: Record<string, string>;
	/** Mapped "provider/id" to the id to use instead (when the target provider names it differently). */
	modelIds?: Record<string, string>;
}

export interface MappedModel {
	ref: ModelRef;
	/** Set when the id changed: a line for the log, e.g. "anthropic/x → pi-sub-anthropic/y (…)". */
	substitution?: string;
}

/** Claude's provider in stored settings and wherever a model is shown; Pi's built-in one, which takes API keys. */
export const CLAUDE_PROVIDER = "anthropic";
/** The provider (a Pi extension) that runs Claude for a profile signed in with an account. */
export const CLAUDE_ACCOUNT_PROVIDER = "pi-sub-anthropic";

/** The provider name settings and lists use: both Claude providers are `anthropic`. */
export function neutralProvider(provider: string): string {
	return provider === CLAUDE_ACCOUNT_PROVIDER ? CLAUDE_PROVIDER : provider;
}

/** `neutralProvider` for a "provider/id". */
export function neutralModel(model: string): string {
	return model.startsWith(`${CLAUDE_ACCOUNT_PROVIDER}/`)
		? `${CLAUDE_PROVIDER}${model.slice(CLAUDE_ACCOUNT_PROVIDER.length)}`
		: model;
}

/** The family of a model id: the id without its trailing version (`claude-haiku-5-5` → `claude-haiku`). */
export function modelFamily(id: string): string {
	return id.replace(/(-\d+)+(-\d{8})?$/, "");
}

function versionKey(id: string): number[] {
	return (id.match(/\d+/g) ?? []).map(Number);
}

function compareVersions(a: string, b: string): number {
	const va = versionKey(a);
	const vb = versionKey(b);
	for (let i = 0; i < Math.max(va.length, vb.length); i++) {
		const d = (va[i] ?? -1) - (vb[i] ?? -1);
		if (d !== 0) return d;
	}
	return 0;
}

/**
 * The closest model of `provider` to `id` among `available` ("provider/id" strings): the newest of
 * the same family, preferring undated ids. `undefined` when the provider has none of that family.
 */
export function closestModel(provider: string, id: string, available: Iterable<string>): string | undefined {
	const family = modelFamily(id);
	const candidates: string[] = [];
	for (const entry of available) {
		const slash = entry.indexOf("/");
		if (entry.slice(0, slash) !== provider) continue;
		const candidate = entry.slice(slash + 1);
		if (modelFamily(candidate) === family) candidates.push(candidate);
	}
	if (candidates.length === 0) return undefined;
	const dated = (c: string): boolean => /-\d{8}$/.test(c);
	candidates.sort((a, b) => Number(dated(a)) - Number(dated(b)) || compareVersions(b, a));
	return candidates[0];
}

/**
 * Apply this machine's provider map to a model ref. `available` is the cached `pi --list-models`
 * ("provider/id"); without it the id is kept unless `modelIds` names another.
 */
export function mapModelRef(ref: ModelRef, map: ProviderMap | undefined, available?: Iterable<string>): MappedModel {
	const target = map?.providers?.[ref.provider];
	if (!target || target === ref.provider) return { ref };
	const original = `${ref.provider}/${ref.id}`;
	const explicit = map?.modelIds?.[`${target}/${ref.id}`];
	if (explicit)
		return { ref: { provider: target, id: explicit }, substitution: `${original} → ${target}/${explicit} (modelIds)` };
	if (available) {
		const list = [...available];
		if (list.includes(`${target}/${ref.id}`)) return { ref: { provider: target, id: ref.id } };
		const closest = closestModel(target, ref.id, list);
		if (closest)
			return {
				ref: { provider: target, id: closest },
				substitution: `${original} → ${target}/${closest} (${target} has no ${ref.id}; closest ${modelFamily(ref.id)})`,
			};
	}
	return { ref: { provider: target, id: ref.id } };
}

/** Map a "provider/id" string; anything that is not a model ref is returned as is. */
export function mapModelString(value: string, map: ProviderMap | undefined, available?: Iterable<string>): string {
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) return value;
	const mapped = mapModelRef({ provider: value.slice(0, slash), id: value.slice(slash + 1) }, map, available).ref;
	return `${mapped.provider}/${mapped.id}`;
}

const AUTH_ERROR =
	/oauth|refresh token|refresh failed|no api key|api key (is )?(missing|not set|required)|no credentials|not logged in|unauthori[sz]ed|authentication|\b401\b|invalid x-api-key/i;

/** Whether a model error looks like a missing or expired login. */
export function isAuthError(message: string): boolean {
	return AUTH_ERROR.test(message);
}

/**
 * A model error with a hint when it is a login problem: which provider and how to log in. For Claude
 * the hint is Helm's own sign-in; for others also that Helm can run the provider's models through
 * another one on this machine. Other errors pass unchanged.
 */
export function explainModelError(message: string, provider: string | undefined): string {
	if (!provider || !isAuthError(message) || message.includes("helm config providers")) return message;
	if (message.includes("helm profile login")) return message;
	const firstLine = message.split("\n")[0]?.trim() ?? message;
	const start = `${firstLine} — no working login for provider "${provider}" on this machine. `;
	if (neutralProvider(provider) === CLAUDE_PROVIDER)
		return (
			`${start}Sign the profile in to Claude: Settings → Profiles, or \`helm profile login <profile>\`` +
			`${provider === CLAUDE_PROVIDER ? " (or give it an API key)" : ""}.`
		);
	return (
		`${start}Log in with /login in pi (or \`pi\` → /login → ${provider}), ` +
		`or run its models through another provider here: \`helm config providers set ${provider} <provider>\`.`
	);
}
