/**
 * Profiles: which credentials a captain uses. A profile is a named set of Pi credentials
 * (API keys per provider, and subscription logins such as Claude Pro/Max) that a captain, its crew
 * threads, their compaction summaries and every side call they make use. "Cantrip uses the
 * Personal profile."
 *
 * Storage (helmd's `src/daemon/profiles/`, `src/store/profiles.ts`):
 * - `~/.helm/profiles/profiles.json`: ids, names, descriptions and which profile is the default.
 *   No secrets.
 * - `~/.helm/profiles/<id>/`: the profile's Pi agent directory. Its `auth.json` (0600) holds the
 *   profile's credentials in Pi's own format; every other entry of Pi's agent directory
 *   (settings.json, models.json, extensions, …) is a symlink to `~/.pi/agent`, so the profile shares
 *   everything but the credentials. helmd starts the profile's Pi children with
 *   `PI_CODING_AGENT_DIR` pointing there; Pi refreshes subscription tokens and writes them back to
 *   that `auth.json` itself, under its own lock.
 * - The built-in `main` profile is Pi's own agent directory (`$PI_CODING_AGENT_DIR`, default
 *   `~/.pi/agent`): today's behaviour. It cannot be removed. A captain without a profile uses
 *   `main`; Dispatch and its router always do.
 *
 * Secret values never leave helmd: results say which providers hold a credential and of what kind.
 */

import * as Schema from "effect/Schema";
import { ProfileChoice, ProfileChoiceBy, type ModelRef } from "./model.ts";
import { MutableStruct } from "./schema.ts";

export { ProfileChoice, ProfileChoiceBy };

/** The built-in profile: Pi's own agent directory and its auth.json. */
export const MAIN_PROFILE_ID = "main";
export const MAIN_PROFILE_NAME = "Main";

/** Profile ids: lowercase letters, digits and "-", starting with a letter or digit, at most 24. */
export const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/u;

/** Pi provider names (`anthropic`, `openai-codex`, `cloudflare-workers-ai`, …). */
export const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/** Longest accepted name and description. */
export const MAX_PROFILE_NAME = 60;
export const MAX_PROFILE_DESCRIPTION = 600;

/** Providers the Helm app offers for API keys and logins (any provider name works from the CLI). */
export const PROFILE_PROVIDERS = [
	{ id: "anthropic", label: "Anthropic", login: true },
	{ id: "openai", label: "OpenAI", login: false },
	{ id: "openai-codex", label: "ChatGPT (Codex)", login: true },
	{ id: "google", label: "Google Gemini", login: false },
	{ id: "openrouter", label: "OpenRouter", login: true },
] as const;

/** A profile as stored in profiles.json (no secrets). */
export const ProfileRecord = MutableStruct({
	id: Schema.String,
	name: Schema.String,
	/** What it is for ("personal projects", "work at Acme"): what picks it for a new captain. */
	description: Schema.optionalKey(Schema.String),
	createdAt: Schema.String,
	updatedAt: Schema.String,
}).annotate({ identifier: "ProfileRecord" });
export interface ProfileRecord extends Schema.Schema.Type<typeof ProfileRecord> {}

/** One stored credential, described without its value. */
export const ProfileCredentialStatus = MutableStruct({
	provider: Schema.String,
	/** `api_key`: a key. `oauth`: a subscription login (`pi auth login`). `other`: a shape Helm does not edit. */
	kind: Schema.Literals(["api_key", "oauth", "other"]),
	/** For `oauth`: when the current access token expires (ISO). Pi refreshes it when used. */
	expiresAt: Schema.optionalKey(Schema.String),
	/** For `api_key`: the last 4 characters of a key of 16 or more, so the card can say "••••1234". */
	keyHint: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ProfileCredentialStatus" });
export interface ProfileCredentialStatus extends Schema.Schema.Type<typeof ProfileCredentialStatus> {}

/** A profile as clients see it. */
export const ProfileInfo = MutableStruct({
	...ProfileRecord.fields,
	/** New captains get it when nothing else picks one. Exactly one profile is the default. */
	default: Schema.Boolean,
	/** `main`: Pi's own agent directory. */
	builtin: Schema.Boolean,
	/** The Pi agent directory its children run with (`PI_CODING_AGENT_DIR`). */
	agentDir: Schema.String,
	/** Credentials stored in its auth.json, without values. */
	credentials: Schema.mutable(Schema.Array(ProfileCredentialStatus)),
	/** Captains (archived included) that use it. */
	captains: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ProfileInfo" });
export interface ProfileInfo extends Schema.Schema.Type<typeof ProfileInfo> {}

// ---------------------------------------------------------------- methods

export const ProfileListParams = MutableStruct({}).annotate({ identifier: "ProfileListParams" });
export type ProfileListParams = typeof ProfileListParams.Type;
export const ProfileListResult = MutableStruct({
	profiles: Schema.mutable(Schema.Array(ProfileInfo)),
	defaultId: Schema.String,
}).annotate({ identifier: "ProfileListResult" });
export interface ProfileListResult extends Schema.Schema.Type<typeof ProfileListResult> {}

export const ProfileCreateParams = MutableStruct({
	name: Schema.String,
	/** Slug; derived from `name` when omitted. */
	id: Schema.optionalKey(Schema.String),
	description: Schema.optionalKey(Schema.String),
	/** Make it the default. */
	makeDefault: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "ProfileCreateParams" });
export interface ProfileCreateParams extends Schema.Schema.Type<typeof ProfileCreateParams> {}
export const ProfileCreateResult = MutableStruct({
	profile: ProfileInfo,
}).annotate({ identifier: "ProfileCreateResult" });
export interface ProfileCreateResult extends Schema.Schema.Type<typeof ProfileCreateResult> {}

export const ProfileUpdateParams = MutableStruct({
	profileId: Schema.String,
	/** `null` (or "") clears the description. */
	patch: MutableStruct({
		name: Schema.optionalKey(Schema.String),
		description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
}).annotate({ identifier: "ProfileUpdateParams" });
export interface ProfileUpdateParams extends Schema.Schema.Type<typeof ProfileUpdateParams> {}
export const ProfileUpdateResult = MutableStruct({
	profile: ProfileInfo,
}).annotate({ identifier: "ProfileUpdateResult" });
export interface ProfileUpdateResult extends Schema.Schema.Type<typeof ProfileUpdateResult> {}

export const ProfileDeleteParams = MutableStruct({
	profileId: Schema.String,
}).annotate({ identifier: "ProfileDeleteParams" });
export interface ProfileDeleteParams extends Schema.Schema.Type<typeof ProfileDeleteParams> {}
export const ProfileDeleteResult = MutableStruct({
	deleted: Schema.Literal(true),
}).annotate({ identifier: "ProfileDeleteResult" });
export interface ProfileDeleteResult extends Schema.Schema.Type<typeof ProfileDeleteResult> {}

export const ProfileSetDefaultParams = MutableStruct({
	profileId: Schema.String,
}).annotate({ identifier: "ProfileSetDefaultParams" });
export interface ProfileSetDefaultParams extends Schema.Schema.Type<typeof ProfileSetDefaultParams> {}
export const ProfileSetDefaultResult = MutableStruct({
	profile: ProfileInfo,
}).annotate({ identifier: "ProfileSetDefaultResult" });
export interface ProfileSetDefaultResult extends Schema.Schema.Type<typeof ProfileSetDefaultResult> {}

export const ProfileSetCredentialsParams = MutableStruct({
	profileId: Schema.String,
	/** API keys to store, by provider. Trimmed; an empty value is an error (use `clear`). */
	set: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
	/** Providers whose stored credential (key or login) is removed. */
	clear: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ProfileSetCredentialsParams" });
export interface ProfileSetCredentialsParams extends Schema.Schema.Type<typeof ProfileSetCredentialsParams> {}
export const ProfileSetCredentialsResult = MutableStruct({
	profile: ProfileInfo,
	/** Providers whose stored credential changed. */
	changed: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ProfileSetCredentialsResult" });
export interface ProfileSetCredentialsResult extends Schema.Schema.Type<typeof ProfileSetCredentialsResult> {}

export const ProfileLoginParams = MutableStruct({
	profileId: Schema.String,
	/** Default `anthropic`. */
	provider: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ProfileLoginParams" });
export interface ProfileLoginParams extends Schema.Schema.Type<typeof ProfileLoginParams> {}
/**
 * What to run in a terminal to log the profile in: Pi's own `pi auth login <provider>` with
 * `env` added (Pi's login needs an interactive terminal, so helmd cannot run it). helmd has
 * prepared the agent directory.
 */
export const ProfileLoginResult = MutableStruct({
	profile: ProfileInfo,
	provider: Schema.String,
	/** Environment to add (`PI_CODING_AGENT_DIR`; empty for `main`). */
	env: Schema.Record(Schema.String, Schema.mutableKey(Schema.String)),
	/** Arguments after the pi command. */
	args: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ProfileLoginResult" });
export interface ProfileLoginResult extends Schema.Schema.Type<typeof ProfileLoginResult> {}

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

/** Normalize a profile reference for lookup (case-insensitive id or name). */
export function findProfile<T extends { id: string; name: string }>(
	profiles: readonly T[],
	ref: string,
): T | undefined {
	const want = ref.trim().toLowerCase();
	return (
		profiles.find((c) => c.id === want) ??
		profiles.find((c) => c.name.toLowerCase() === want) ??
		profiles.find((c) => c.id.startsWith(want) || c.name.toLowerCase().startsWith(want))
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
 * The first step of choosing a profile for a new captain, without a model call. Pure.
 *
 * 1. An explicit choice wins (it must exist).
 * 2. With more than one profile that has a description, a classifier decides (`classify`).
 * 3. Otherwise the default profile.
 */
export const ProfileDecision = Schema.Union([
	MutableStruct({
		kind: Schema.Literal("explicit"),
		profileId: Schema.String,
	}),
	MutableStruct({
		kind: Schema.Literal("classify"),
		candidates: Schema.mutable(
			Schema.Array(
				MutableStruct({
					id: Schema.String,
					name: Schema.String,
					description: Schema.String,
				}),
			),
		),
	}),
	MutableStruct({
		kind: Schema.Literal("default"),
		profileId: Schema.String,
		reason: Schema.String,
	}),
]).annotate({ identifier: "ProfileDecision" });
export type ProfileDecision = typeof ProfileDecision.Type;

export function decideProfile(
	list: { profiles: ReadonlyArray<{ id: string; name: string; description?: string }>; defaultId: string },
	explicit?: string,
): ProfileDecision {
	if (explicit !== undefined && explicit.trim() !== "") {
		const found = findProfile(list.profiles, explicit);
		if (!found) {
			const names = list.profiles.map((c) => c.id).join(", ");
			throw new Error(`no profile "${explicit}" (profiles: ${names})`);
		}
		return { kind: "explicit", profileId: found.id };
	}
	const described = list.profiles.filter((c) => (c.description ?? "").trim() !== "");
	if (described.length > 1)
		return {
			kind: "classify",
			candidates: described.map((c) => ({ id: c.id, name: c.name, description: (c.description ?? "").trim() })),
		};
	return {
		kind: "default",
		profileId: list.defaultId,
		reason:
			list.profiles.length <= 1
				? "the only profile"
				: "the default profile (fewer than two profiles have a description to choose by)",
	};
}

/** Below this probability the classifier's pick is not trusted and the default is used. */
export const PROFILE_MIN_PROBABILITY = 0.5;

/**
 * Turn classifier probabilities over profile ids into a choice. The top profile wins when it
 * reaches `PROFILE_MIN_PROBABILITY`; otherwise the default, saying why. Pure.
 */
export function pickProfile(
	probabilities: Record<string, number> | undefined,
	candidates: ReadonlyArray<{ id: string; name: string }>,
	defaultId: string,
	why?: string,
): { profileId: string; by: "classifier" | "default"; reason: string } {
	if (!probabilities)
		return { profileId: defaultId, by: "default", reason: `the default profile (${why ?? "no classifier answer"})` };
	let best: { id: string; p: number } | undefined;
	for (const c of candidates) {
		const p = probabilities[c.id];
		if (typeof p === "number" && (!best || p > best.p)) best = { id: c.id, p };
	}
	const name = (id: string) => candidates.find((c) => c.id === id)?.name ?? id;
	if (!best || best.p < PROFILE_MIN_PROBABILITY)
		return {
			profileId: defaultId,
			by: "default",
			reason: `the default profile (classifier unsure${best ? `: ${name(best.id)} ${best.p.toFixed(2)}` : ""})`,
		};
	return { profileId: best.id, by: "classifier", reason: `classifier: ${name(best.id)} ${best.p.toFixed(2)}` };
}
