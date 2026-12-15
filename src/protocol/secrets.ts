/**
 * Secrets (`secrets.*`): pluggable providers that resolve `<provider>://<path>` references
 * (docs: portable agents §4.2). Profiles carry references only; values are resolved inside helmd,
 * held in memory, and never cross the socket, the log or the event stream.
 *
 * Providers are enabled per machine in `config.local.json` (`secrets.providers`), since sign-in
 * differs between machines. `env://` is always available; `file://` (dev/test) and `op://` need an
 * entry there.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** Why a provider is not ready. `not-configured`: no entry in `config.local.json`. */
export const SECRET_UNAVAILABLE_REASONS = [
	"not-installed",
	"signed-out",
	"locked",
	"not-found",
	"not-configured",
	"invalid-ref",
	"error",
] as const;
export const SecretUnavailableReason = Schema.Literals(SECRET_UNAVAILABLE_REASONS).annotate({
	identifier: "SecretUnavailableReason",
});
export type SecretUnavailableReason = typeof SecretUnavailableReason.Type;

export const ProviderStatus = MutableStruct({
	/** The provider id, which is also its reference scheme (`op`, `env`, `file`). */
	id: Schema.String,
	ready: Schema.Boolean,
	account: Schema.optionalKey(Schema.String),
	reason: Schema.optionalKey(SecretUnavailableReason),
	/** A human-readable hint for fixing `reason` ("unlock 1Password"). */
	message: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ProviderStatus" });
export interface ProviderStatus extends Schema.Schema.Type<typeof ProviderStatus> {}

/** One secret a provider can resolve: its reference and a display name. Never a value. */
export const SecretListing = MutableStruct({
	ref: Schema.String,
	name: Schema.String,
	provider: Schema.String,
}).annotate({ identifier: "SecretListing" });
export interface SecretListing extends Schema.Schema.Type<typeof SecretListing> {}

export const SecretsStatusParams = MutableStruct({}).annotate({ identifier: "SecretsStatusParams" });
export interface SecretsStatusParams extends Schema.Schema.Type<typeof SecretsStatusParams> {}
export const SecretsStatusResult = MutableStruct({
	providers: Schema.mutable(Schema.Array(ProviderStatus)),
}).annotate({ identifier: "SecretsStatusResult" });
export interface SecretsStatusResult extends Schema.Schema.Type<typeof SecretsStatusResult> {}

export const SecretsListParams = MutableStruct({
	/** Only this provider (default: every enabled provider). */
	provider: Schema.optionalKey(Schema.String),
	/** Provider-specific narrowing: a vault for `op`, a name prefix for `env`, a directory for `file`. */
	scope: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "SecretsListParams" });
export interface SecretsListParams extends Schema.Schema.Type<typeof SecretsListParams> {}
export const SecretsListResult = MutableStruct({
	secrets: Schema.mutable(Schema.Array(SecretListing)),
}).annotate({ identifier: "SecretsListResult" });
export interface SecretsListResult extends Schema.Schema.Type<typeof SecretsListResult> {}

/**
 * Check that a reference resolves. The value stays in helmd: the result says only whether it
 * resolved and how long it is (`helm secrets test`). Failures are `SecretUnavailable` errors whose
 * `data` is `{ provider, reason }`.
 */
export const SecretsResolveParams = MutableStruct({
	ref: Schema.String,
}).annotate({ identifier: "SecretsResolveParams" });
export interface SecretsResolveParams extends Schema.Schema.Type<typeof SecretsResolveParams> {}
export const SecretsResolveResult = MutableStruct({
	ref: Schema.String,
	provider: Schema.String,
	ok: Schema.Boolean,
	length: Schema.Finite,
}).annotate({ identifier: "SecretsResolveResult" });
export interface SecretsResolveResult extends Schema.Schema.Type<typeof SecretsResolveResult> {}

/** One provider's machine-local settings. Provider-specific keys are kept as they are. */
export const SecretsProviderConfig = Schema.Record(Schema.String, Schema.Unknown).annotate({
	identifier: "SecretsProviderConfig",
});
export type SecretsProviderConfig = typeof SecretsProviderConfig.Type;

/** The `secrets` section of `config.local.json` (never synced). */
export const SecretsLocalConfig = MutableStruct({
	providers: Schema.optionalKey(Schema.Record(Schema.String, SecretsProviderConfig)),
}).annotate({ identifier: "SecretsLocalConfig" });
export interface SecretsLocalConfig extends Schema.Schema.Type<typeof SecretsLocalConfig> {}

/** `config.local.json`: machine-specific settings (never synced, in the state repo's `.gitignore`). */
export const LocalConfig = MutableStruct({
	secrets: Schema.optionalKey(SecretsLocalConfig),
	/**
	 * Project map: normalized git remote (`host/owner/repo`, see `normalizeRemote` in
	 * `src/daemon/projects.ts`) to this machine's checkout path (`~` allowed).
	 */
	projects: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	/**
	 * Model provider map (`src/protocol/provider-map.ts`): a provider named in synced settings to the
	 * provider that runs its models on this machine, e.g. `{ "anthropic": "pi-sub-anthropic" }`.
	 */
	providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	/** Mapped "provider/id" to the id that provider uses instead, e.g. `{ "pi-sub-anthropic/claude-haiku-5-5": "claude-haiku-4-5" }`. */
	modelIds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}).annotate({ identifier: "LocalConfig" });
export interface LocalConfig extends Schema.Schema.Type<typeof LocalConfig> {}
