/**
 * Profiles: which credentials an agent uses. A profile is a named set of Pi credentials
 * (API keys per provider, and subscription logins such as Claude Pro/Max) that an agent, its threads
 * threads, their compaction summaries and every side call they make use. "Cantrip uses the
 * Personal profile."
 *
 * Storage (helmd's `src/daemon/profiles/`, `src/store/profiles.ts`):
 * - `~/.helm/profiles/<id>.json`: the portable definition (id, name, machine policy). It travels to
 *   every machine of the state repo, so each can say which profile an agent runs under.
 * - `~/.helm/profiles/<id>.private.json`: the rest of the definition (description, secret
 *   references, logins), excluded from machines the policy does not allow. References, never values.
 * - `~/.helm/profiles/machine.local.json`: this machine's default profile and the timestamps.
 *   Never synced. (Before portable agents all of it lived in `profiles.json`, migrated on start.)
 * - `~/.helm/profiles/<id>/`: the profile's Pi agent directory. Its `auth.json` (0600) holds the
 *   profile's credentials in Pi's own format; every other entry of Pi's agent directory
 *   (settings.json, models.json, extensions, …) is a symlink to `~/.pi/agent`, so the profile shares
 *   everything but the credentials. helmd starts the profile's Pi children with
 *   `PI_CODING_AGENT_DIR` pointing there; Pi refreshes subscription tokens and writes them back to
 *   that `auth.json` itself, under its own lock.
 * - The built-in `main` profile is Pi's own agent directory (`$PI_CODING_AGENT_DIR`, default
 *   `~/.pi/agent`): today's behaviour. It cannot be removed. An agent without a profile uses
 *   `main`; Orchestrator and its router always do.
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
	{ id: "pi-sub-anthropic", label: "Claude account", login: true },
	{ id: "anthropic", label: "Anthropic", login: false },
	{ id: "openai", label: "OpenAI", login: false },
	{ id: "openai-codex", label: "ChatGPT (Codex)", login: true },
	{ id: "google", label: "Google Gemini", login: false },
	{ id: "openrouter", label: "OpenRouter", login: true },
] as const;

/**
 * Which machines may run a profile's agents (and hold their transcripts and resolve its secrets).
 * - `any` (also: no policy at all): every machine.
 * - `allow`: only the machine ids in `machines`.
 * - `local-only`: only the machine the policy was set on (`machines` holds that one id); the app
 *   shows a lock.
 */
export const PROFILE_POLICY_MODES = ["any", "allow", "local-only"] as const;
export const ProfileMachinePolicy = MutableStruct({
	mode: Schema.Literals(PROFILE_POLICY_MODES),
	/** Machine ids (`machine.get`). Set for `allow` and `local-only`. */
	machines: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ProfileMachinePolicy" });
export interface ProfileMachinePolicy extends Schema.Schema.Type<typeof ProfileMachinePolicy> {}

/** A profile's definition (no secret values). */
export const ProfileRecord = MutableStruct({
	id: Schema.String,
	name: Schema.String,
	/** What it is for ("personal projects", "work at Acme"): what picks it for a new agent. */
	description: Schema.optionalKey(Schema.String),
	/** This machine's: when it was created here (or first seen), and last changed here. */
	createdAt: Schema.String,
	updatedAt: Schema.String,
	/** Which machines may run it. Absent: any machine. */
	machinePolicy: Schema.optionalKey(ProfileMachinePolicy),
	/**
	 * Secrets its children get, by name (an environment variable name such as `ANTHROPIC_API_KEY`):
	 * a provider reference `<scheme>://<path>` (`op://Work/Anthropic/credential`), never a value.
	 */
	secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.mutableKey(Schema.String))),
	/** Providers that need a login on each machine (`anthropic`, `openai-codex`); logins never travel. */
	logins: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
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

/**
 * A provider login that failed on a model call: what helmd saw last. Set when a call on the profile
 * and provider fails with an auth error; cleared when a later call succeeds, or when the profile's
 * auth.json changes to a credential that looks good (a new login), or when nothing on the profile
 * uses the provider any more. Held in helmd's memory.
 * - `expired`: a subscription login whose refresh failed (`invalid_grant`, "Refresh token expired").
 * - `missing`: no credential for the provider ("no working login", "has no login for").
 * - `rejected`: the provider refused the credential (401, "invalid x-api-key").
 * - `moved`: nothing failed, but the login still works the old way: a Claude account signed in through
 *   Pi's built-in `anthropic`. Account logins go through `pi-sub-anthropic` now; calls use the old one
 *   until the user signs in again.
 *
 * A Claude account's problem names the provider to sign in to, `pi-sub-anthropic`.
 */
export const PROFILE_AUTH_PROBLEM_KINDS = ["expired", "missing", "rejected", "moved"] as const;
export const ProfileAuthProblem = MutableStruct({
	provider: Schema.String,
	kind: Schema.Literals(PROFILE_AUTH_PROBLEM_KINDS),
	/** The first line of the provider's error, as the model call reported it. */
	message: Schema.String,
	/** When it first failed (ISO). Kept while it keeps failing. */
	since: Schema.String,
	/** Threads (archived excluded) on this profile whose last run failed on it. */
	threads: Schema.mutable(Schema.Array(Schema.String)),
	/** What on the profile still uses the provider, as short names ("warp thread defaults (coding)"). */
	users: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "ProfileAuthProblem" });
export interface ProfileAuthProblem extends Schema.Schema.Type<typeof ProfileAuthProblem> {}

export const PROFILE_CLAUDE_LOGINS = ["account", "api_key", "old_account"] as const;

/** A profile as clients see it. */
export const ProfileInfo = MutableStruct({
	...ProfileRecord.fields,
	/** New agents get it when nothing else picks one. Exactly one profile is the default. */
	default: Schema.Boolean,
	/** `main`: Pi's own agent directory. */
	builtin: Schema.Boolean,
	/** The Pi agent directory its children run with (`PI_CODING_AGENT_DIR`). */
	agentDir: Schema.String,
	/** Credentials stored in its auth.json, without values. */
	credentials: Schema.mutable(Schema.Array(ProfileCredentialStatus)),
	/**
	 * What its Claude models run on: a Claude account (`pi-sub-anthropic`; wins when both are there), an
	 * API key, or an account signed in the old way (Pi's built-in `anthropic`). Absent: no Claude login.
	 */
	claude: Schema.optionalKey(Schema.Literals(PROFILE_CLAUDE_LOGINS)),
	/** Agents (archived included) that use it. */
	agents: Schema.mutable(Schema.Array(Schema.String)),
	/** Logins that failed on a model call and have not worked since. Absent: none known. */
	authProblems: Schema.optionalKey(Schema.mutable(Schema.Array(ProfileAuthProblem))),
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
		/**
		 * Replaces the policy; `null` clears it (any machine). For `local-only` helmd fills in this
		 * machine's id (`machines` is ignored). `allow` needs at least one machine.
		 */
		machinePolicy: Schema.optionalKey(Schema.NullOr(ProfileMachinePolicy)),
		/** Replaces the secret references; `null` (or `{}`) clears them. */
		secrets: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.mutableKey(Schema.String)))),
		/** Replaces the per-machine logins; `null` (or `[]`) clears them. */
		logins: Schema.optionalKey(Schema.NullOr(Schema.mutable(Schema.Array(Schema.String)))),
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
	/** Default Claude (`pi-sub-anthropic`; `anthropic` means the same here: an account login). */
	provider: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ProfileLoginParams" });
export interface ProfileLoginParams extends Schema.Schema.Type<typeof ProfileLoginParams> {}
/**
 * What to run in a terminal to log the profile in: Pi's own `pi auth login <provider>`, or for Claude
 * Pi with the plugin and Helm's sign-in extension (`src/extension/claude-login`), with `env` added (Pi's login needs an interactive terminal, so helmd cannot run it). helmd has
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

/**
 * `profile.retry`: restart the threads (agents' own included) of the profile whose last run failed
 * on its login, after the user signed in again. Each gets a short note and goes on. Threads that
 * are not in `error` are left alone.
 */
export const ProfileRetryParams = MutableStruct({
	profileId: Schema.String,
}).annotate({ identifier: "ProfileRetryParams" });
export interface ProfileRetryParams extends Schema.Schema.Type<typeof ProfileRetryParams> {}
export const ProfileRetryResult = MutableStruct({
	/** Threads restarted. */
	resumed: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "ProfileRetryResult" });
export interface ProfileRetryResult extends Schema.Schema.Type<typeof ProfileRetryResult> {}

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

/** Machine ids as `machine.json` makes them (a hostname slug, maybe suffixed). */
export const MACHINE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** Secret names: environment variable names. */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** Secret references: `<scheme>://<provider-specific path>`; a bare name is not one. */
export const SECRET_REF_PATTERN = /^[a-z][a-z0-9+.-]{0,31}:\/\/\S.*$/u;

/** Why a secret name/reference pair is not valid, or undefined. Never echoes the reference itself. */
export function secretRefProblem(name: string, ref: string): string | undefined {
	if (!SECRET_NAME_PATTERN.test(name)) return `"${name}" is not a secret name (use an environment variable name)`;
	if (ref.length > 1024) return `the reference of ${name} is longer than 1024 characters`;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
	if (/[\u0000-\u001f\u007f]/u.test(ref)) return `the reference of ${name} may not contain control characters`;
	if (!SECRET_REF_PATTERN.test(ref))
		return `the reference of ${name} must look like <provider>://<path> (op://vault/item/field), not a value`;
	return undefined;
}

/**
 * May `machineId` run agents of `profile` (hold their transcripts, resolve its secrets)? Fails
 * closed: a missing profile (its record has not reached this machine) or a policy Helm does not
 * understand is a no. No policy, or `any`, is a yes. Pure.
 */
export function canRunOn(
	profile: { machinePolicy?: { mode: string; machines?: readonly string[] } } | undefined,
	machineId: string,
): boolean {
	if (!profile) return false;
	const policy = profile.machinePolicy;
	if (policy === undefined) return true;
	switch (policy.mode) {
		case "any":
			return true;
		case "allow":
		case "local-only":
			return Array.isArray(policy.machines) && policy.machines.includes(machineId);
		default:
			return false;
	}
}

/** "any machine", "only on work-mbp, retro", "only on work-mbp (local)". Pure. */
export function describeMachinePolicy(policy: ProfileMachinePolicy | undefined): string {
	if (policy === undefined || policy.mode === "any") return "any machine";
	const list = (policy.machines ?? []).join(", ") || "no machine";
	return policy.mode === "local-only" ? `only on ${list} (local)` : `only on ${list}`;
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

/** The providers an agent's models need (its own model and its thread models), without duplicates. */
export function agentProviders(agent: { model: ModelRef; threadModels: Record<string, ModelRef> }): string[] {
	const out: string[] = [];
	for (const ref of [agent.model, ...Object.values(agent.threadModels)])
		if (!out.includes(ref.provider)) out.push(ref.provider);
	return out;
}

/**
 * The first step of choosing a profile for a new agent, without a model call. Pure.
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
