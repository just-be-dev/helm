/**
 * Charters: which credentials a captain sails under. A charter is a named set of Pi credentials
 * (API keys per provider, and subscription logins such as Claude Pro/Max) that a captain, its crew
 * threads, their compaction summaries and every side call they make use. "Cantrip sails under the
 * Personal charter."
 *
 * Storage (helmd's `src/daemon/charters/`, `src/store/charters.ts`):
 * - `~/.helm/charters/charters.json`: ids, names, descriptions and which charter is the default.
 *   No secrets.
 * - `~/.helm/charters/<id>/`: the charter's Pi agent directory. Its `auth.json` (0600) holds the
 *   charter's credentials in Pi's own format; every other entry of Pi's agent directory
 *   (settings.json, models.json, extensions, …) is a symlink to `~/.pi/agent`, so the charter shares
 *   everything but the credentials. helmd starts the charter's Pi children with
 *   `PI_CODING_AGENT_DIR` pointing there; Pi refreshes subscription tokens and writes them back to
 *   that `auth.json` itself, under its own lock.
 * - The built-in `main` charter is Pi's own agent directory (`$PI_CODING_AGENT_DIR`, default
 *   `~/.pi/agent`): today's behaviour. It cannot be removed. A captain without a charter sails
 *   under `main`; Dispatch and its router always do.
 *
 * Secret values never leave helmd: results say which providers hold a credential and of what kind.
 */

import type { ModelRef } from "./model.ts";

/** The built-in charter: Pi's own agent directory and its auth.json. */
export const MAIN_CHARTER_ID = "main";
export const MAIN_CHARTER_NAME = "Main";

/** Charter ids: lowercase letters, digits and "-", starting with a letter or digit, at most 24. */
export const CHARTER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/u;

/** Pi provider names (`anthropic`, `openai-codex`, `cloudflare-workers-ai`, …). */
export const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/** Longest accepted name and description. */
export const MAX_CHARTER_NAME = 60;
export const MAX_CHARTER_DESCRIPTION = 600;

/** Providers the Helm app offers for API keys and logins (any provider name works from the CLI). */
export const CHARTER_PROVIDERS = [
	{ id: "anthropic", label: "Anthropic", login: true },
	{ id: "openai", label: "OpenAI", login: false },
	{ id: "openai-codex", label: "ChatGPT (Codex)", login: true },
	{ id: "google", label: "Google Gemini", login: false },
	{ id: "openrouter", label: "OpenRouter", login: true },
] as const;

/** A charter as stored in charters.json (no secrets). */
export interface CharterRecord {
	id: string;
	name: string;
	/** What it is for ("personal projects", "work at Acme"): what picks it for a new captain. */
	description?: string;
	createdAt: string;
	updatedAt: string;
}

/** One stored credential, described without its value. */
export interface CharterCredentialStatus {
	provider: string;
	/** `api_key`: a key. `oauth`: a subscription login (`pi auth login`). `other`: a shape Helm does not edit. */
	kind: "api_key" | "oauth" | "other";
	/** For `oauth`: when the current access token expires (ISO). Pi refreshes it when used. */
	expiresAt?: string;
	/** For `api_key`: the last 4 characters of a key of 16 or more, so the card can say "••••1234". */
	keyHint?: string;
}

/** A charter as clients see it. */
export interface CharterInfo extends CharterRecord {
	/** New captains get it when nothing else picks one. Exactly one charter is the default. */
	default: boolean;
	/** `main`: Pi's own agent directory. */
	builtin: boolean;
	/** The Pi agent directory its children run with (`PI_CODING_AGENT_DIR`). */
	agentDir: string;
	/** Credentials stored in its auth.json, without values. */
	credentials: CharterCredentialStatus[];
	/** Captains (archived included) that sail under it. */
	captains: string[];
}

/** How a captain got its charter. */
export type CharterChoiceBy = "user" | "classifier" | "default";

/** Recorded on the captain: how its charter was chosen and why. */
export interface CharterChoice {
	by: CharterChoiceBy;
	/** Plain words, e.g. "classifier: Personal 0.86 (personal side project)". */
	reason: string;
	at: string;
}

// ---------------------------------------------------------------- methods

export type CharterListParams = Record<string, never>;
export interface CharterListResult {
	charters: CharterInfo[];
	defaultId: string;
}

export interface CharterCreateParams {
	name: string;
	/** Slug; derived from `name` when omitted. */
	id?: string;
	description?: string;
	/** Make it the default. */
	makeDefault?: boolean;
}
export interface CharterCreateResult {
	charter: CharterInfo;
}

export interface CharterUpdateParams {
	charterId: string;
	/** `null` (or "") clears the description. */
	patch: { name?: string; description?: string | null };
}
export interface CharterUpdateResult {
	charter: CharterInfo;
}

export interface CharterDeleteParams {
	charterId: string;
}
export interface CharterDeleteResult {
	deleted: true;
}

export interface CharterSetDefaultParams {
	charterId: string;
}
export interface CharterSetDefaultResult {
	charter: CharterInfo;
}

export interface CharterSetCredentialsParams {
	charterId: string;
	/** API keys to store, by provider. Trimmed; an empty value is an error (use `clear`). */
	set?: Record<string, string>;
	/** Providers whose stored credential (key or login) is removed. */
	clear?: string[];
}
export interface CharterSetCredentialsResult {
	charter: CharterInfo;
	/** Providers whose stored credential changed. */
	changed: string[];
}

export interface CharterLoginParams {
	charterId: string;
	/** Default `anthropic`. */
	provider?: string;
}
/**
 * What to run in a terminal to log the charter in: Pi's own `pi auth login <provider>` with
 * `env` added (Pi's login needs an interactive terminal, so helmd cannot run it). helmd has
 * prepared the agent directory.
 */
export interface CharterLoginResult {
	charter: CharterInfo;
	provider: string;
	/** Environment to add (`PI_CODING_AGENT_DIR`; empty for `main`). */
	env: Record<string, string>;
	/** Arguments after the pi command. */
	args: string[];
}

// ---------------------------------------------------------------- pure helpers

/** Why a value is not a valid API key, or undefined. Same rules as Settings' credentials. */
export function apiKeyProblem(provider: string, value: string): string | undefined {
	if (value.length === 0) return `the ${provider} key is empty (clear it instead)`;
	if (value.length > 4096) return `the ${provider} key is longer than 4096 characters`;
	if (value.startsWith("!")) return `the ${provider} key may not start with "!" (Pi would run it as a command)`;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
	if (/[\s\u0000-\u001f\u007f]/u.test(value))
		return `the ${provider} key may not contain spaces, line breaks or control characters`;
	return undefined;
}

/** Normalize a charter reference for lookup (case-insensitive id or name). */
export function findCharter<T extends { id: string; name: string }>(
	charters: readonly T[],
	ref: string,
): T | undefined {
	const want = ref.trim().toLowerCase();
	return (
		charters.find((c) => c.id === want) ??
		charters.find((c) => c.name.toLowerCase() === want) ??
		charters.find((c) => c.id.startsWith(want) || c.name.toLowerCase().startsWith(want))
	);
}

/** The providers a captain's models need (its own model and its crew models), without duplicates. */
export function captainProviders(captain: { model: ModelRef; crewModels: Record<string, ModelRef> }): string[] {
	const out: string[] = [];
	for (const ref of [captain.model, ...Object.values(captain.crewModels)])
		if (!out.includes(ref.provider)) out.push(ref.provider);
	return out;
}

/**
 * The first step of choosing a charter for a new captain, without a model call. Pure.
 *
 * 1. An explicit choice wins (it must exist).
 * 2. With more than one charter that has a description, a classifier decides (`classify`).
 * 3. Otherwise the default charter.
 */
export type CharterDecision =
	| { kind: "explicit"; charterId: string }
	| { kind: "classify"; candidates: Array<{ id: string; name: string; description: string }> }
	| { kind: "default"; charterId: string; reason: string };

export function decideCharter(
	list: { charters: ReadonlyArray<{ id: string; name: string; description?: string }>; defaultId: string },
	explicit?: string,
): CharterDecision {
	if (explicit !== undefined && explicit.trim() !== "") {
		const found = findCharter(list.charters, explicit);
		if (!found) {
			const names = list.charters.map((c) => c.id).join(", ");
			throw new Error(`no charter "${explicit}" (charters: ${names})`);
		}
		return { kind: "explicit", charterId: found.id };
	}
	const described = list.charters.filter((c) => (c.description ?? "").trim() !== "");
	if (described.length > 1)
		return {
			kind: "classify",
			candidates: described.map((c) => ({ id: c.id, name: c.name, description: (c.description ?? "").trim() })),
		};
	return {
		kind: "default",
		charterId: list.defaultId,
		reason:
			list.charters.length <= 1
				? "the only charter"
				: "the default charter (fewer than two charters have a description to choose by)",
	};
}

/** Below this probability the classifier's pick is not trusted and the default is used. */
export const CHARTER_MIN_PROBABILITY = 0.5;

/**
 * Turn classifier probabilities over charter ids into a choice. The top charter wins when it
 * reaches `CHARTER_MIN_PROBABILITY`; otherwise the default, saying why. Pure.
 */
export function pickCharter(
	probabilities: Record<string, number> | undefined,
	candidates: ReadonlyArray<{ id: string; name: string }>,
	defaultId: string,
	why?: string,
): { charterId: string; by: "classifier" | "default"; reason: string } {
	if (!probabilities)
		return { charterId: defaultId, by: "default", reason: `the default charter (${why ?? "no classifier answer"})` };
	let best: { id: string; p: number } | undefined;
	for (const c of candidates) {
		const p = probabilities[c.id];
		if (typeof p === "number" && (!best || p > best.p)) best = { id: c.id, p };
	}
	const name = (id: string) => candidates.find((c) => c.id === id)?.name ?? id;
	if (!best || best.p < CHARTER_MIN_PROBABILITY)
		return {
			charterId: defaultId,
			by: "default",
			reason: `the default charter (classifier unsure${best ? `: ${name(best.id)} ${best.p.toFixed(2)}` : ""})`,
		};
	return { charterId: best.id, by: "classifier", reason: `classifier: ${name(best.id)} ${best.p.toFixed(2)}` };
}
