/**
 * `Helm.Cloudflare.OAuthClient`: a custom Alchemy resource for a Cloudflare OAuth client
 * (`/accounts/{account_id}/oauth_clients`). Alchemy 2.0.0-beta.87 has no built-in resource for
 * it, but its Cloudflare SDK (`@distilled.cloud/cloudflare/iam`) has the typed operations, so
 * this file only adds the lifecycle: read, reconcile (create or patch), delete.
 *
 * The client is always a private, public-client (PKCE) app: `token_endpoint_auth_method` is
 * `"none"`, so Cloudflare issues no secret, and nothing here ever changes `visibility` (making a
 * client public is permanent).
 *
 * See https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/
 */

import { CloudflareEnvironment } from "@alchemy.run/cloudflare";
import * as iam from "@distilled.cloud/cloudflare/iam";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Providers } from "./Providers.ts";

const TypeId = "Helm.Cloudflare.OAuthClient" as const;
type TypeId = typeof TypeId;

export type GrantType = "authorization_code" | "refresh_token";

export interface OAuthClientProps {
	/** Name shown on Cloudflare's consent screen. Also how a lost-state deploy finds the client again. */
	clientName: string;
	/** Exact redirect URIs the authorization server may send the user back to. */
	redirectUris: string[];
	/** Scope IDs the client may request (from `GET /client/v4/oauth/scopes`). */
	scopes: string[];
	/** Scopes the user may decline at consent; each must also be in `scopes`. */
	optionalScopes?: string[];
	/**
	 * `authorization_code` is required; add `refresh_token` to get refresh tokens.
	 * @default ["authorization_code"]
	 */
	grantTypes?: GrantType[];
	logoUri?: string;
	clientUri?: string;
	policyUri?: string;
	tosUri?: string;
	allowedCorsOrigins?: string[];
}

export interface OAuthClientAttributes {
	/** The OAuth `client_id` Helm's login sends. Not a secret. */
	clientId: string;
	accountId: string;
	clientName: string;
	redirectUris: string[];
	scopes: string[];
	optionalScopes: string[];
	grantTypes: string[];
	/** Always `"private"` for a client this resource created. */
	visibility: "public" | "private";
	createdAt: string | undefined;
}

export type OAuthClient = Resource<TypeId, OAuthClientProps, OAuthClientAttributes, never, Providers>;

/**
 * A Cloudflare OAuth client (Authorization Code + PKCE, no client secret).
 *
 * ```ts
 * const client = yield* OAuthClient("HelmOAuthClient", {
 *   clientName: "Helm",
 *   redirectUris: ["http://localhost:8971/oauth/callback"],
 *   scopes: ["ai.read", "ai.write", "offline_access"],
 *   grantTypes: ["authorization_code", "refresh_token"],
 * });
 * return { clientId: client.clientId };
 * ```
 */
export const OAuthClient = Resource<OAuthClient>(TypeId);

/** Fixed for every client: a public client that proves possession with PKCE, not a secret. */
export const TOKEN_ENDPOINT_AUTH_METHOD = "none";
export const RESPONSE_TYPES = ["code"];
export const DEFAULT_GRANT_TYPES: GrantType[] = ["authorization_code"];

/**
 * Protocol scopes Cloudflare may add by itself (from `grant_types`/`response_types`). An extra one
 * on the live client that was not asked for is not drift; one that was asked for (e.g.
 * `offline_access`) is always sent and must be present live.
 */
const PROTOCOL_SCOPES = new Set(["openid", "offline", "offline_access"]);

type ObservedClient = iam.GetOauthClientResponse | iam.CreateOauthClientResponse | iam.OauthClientsListResultItem;

export const OAuthClientProvider = () =>
	Provider.succeed(OAuthClient, {
		stables: ["clientId", "accountId", "createdAt"],

		read: Effect.fn(function* ({ output, olds }) {
			const { accountId } = yield* yield* CloudflareEnvironment;
			const acct = output?.accountId ?? accountId;
			if (output?.clientId) {
				const observed = yield* getClient(acct, output.clientId);
				return observed ? toAttributes(observed, acct) : undefined;
			}
			// Cold read (state lost after a create): match by name. A client carries no ownership
			// marker, so a match is branded Unowned and taking it over needs `--adopt`.
			if (olds?.clientName) {
				const match = yield* findByName(acct, olds.clientName);
				if (match) return Unowned(toAttributes(match, acct));
			}
			return undefined;
		}),

		reconcile: Effect.fn(function* ({ news, output }) {
			const { accountId } = yield* yield* CloudflareEnvironment;
			return yield* reconcileClient(accountId, news, output);
		}),

		delete: Effect.fn(function* ({ output }) {
			yield* deleteClient(output.accountId, output.clientId);
		}),
	});

/**
 * Create the client when `output` names none (or it is gone), else patch the fields that drifted.
 * Exported for tests.
 */
export const reconcileClient = Effect.fn(function* (
	accountId: string,
	news: OAuthClientProps,
	output: OAuthClientAttributes | undefined,
) {
	const desired = desiredFields(news);
	const observed = output?.clientId ? yield* getClient(accountId, output.clientId) : undefined;

	if (!observed) {
		const created = yield* iam.createOauthClient({
			accountId,
			...desired,
			tokenEndpointAuthMethod: TOKEN_ENDPOINT_AUTH_METHOD,
		});
		// A public client gets no secret; if Cloudflare ever returns one it is dropped here, so it
		// never reaches Alchemy's state.
		return toAttributes(created, accountId);
	}

	if (!needsPatch(observed, desired)) return toAttributes(observed, accountId);

	// PATCH sends only fields we own; `visibility` is never part of it.
	const patched = yield* iam.patchOauthClient({
		accountId,
		oauthClientId: observed.clientId,
		...desired,
		tokenEndpointAuthMethod: TOKEN_ENDPOINT_AUTH_METHOD,
	});
	return toAttributes(patched, accountId);
});

/** Delete the client; already gone counts as done. Exported for tests. */
export const deleteClient = (accountId: string, clientId: string) =>
	iam.deleteOauthClient({ accountId, oauthClientId: clientId }).pipe(
		Effect.asVoid,
		Effect.catchIf(isNotFound, () => Effect.void),
	);

/** Cloudflare's 404 surfaces as `NotFound` (the SDK's HTTP-status error), or as a `CloudflareError` with status 404. */
const isNotFound = (e: unknown) =>
	typeof e === "object" &&
	e !== null &&
	"_tag" in e &&
	(e._tag === "NotFound" || (e._tag === "CloudflareError" && "status" in e && e.status === 404));

const getClient = (accountId: string, clientId: string) =>
	iam.getOauthClient({ accountId, oauthClientId: clientId }).pipe(
		Effect.map((c): ObservedClient | undefined => c),
		Effect.catchIf(isNotFound, () => Effect.undefined),
	);

const findByName = (accountId: string, clientName: string) =>
	iam.listOauthClients.items({ accountId }).pipe(
		Stream.runCollect,
		Effect.map((chunk) => Array.from(chunk).find((c) => c.clientName === clientName)),
	);

/** The request fields this resource manages, with defaults filled in. */
export const desiredFields = (props: OAuthClientProps) => ({
	clientName: props.clientName,
	redirectUris: [...props.redirectUris],
	scopes: [...props.scopes],
	responseTypes: [...RESPONSE_TYPES],
	grantTypes: [...(props.grantTypes ?? DEFAULT_GRANT_TYPES)],
	...(props.optionalScopes ? { optionalScopes: [...props.optionalScopes] } : {}),
	...(props.logoUri ? { logoUri: props.logoUri } : {}),
	...(props.clientUri ? { clientUri: props.clientUri } : {}),
	...(props.policyUri ? { policyUri: props.policyUri } : {}),
	...(props.tosUri ? { tosUri: props.tosUri } : {}),
	...(props.allowedCorsOrigins ? { allowedCorsOrigins: [...props.allowedCorsOrigins] } : {}),
});

type DesiredFields = ReturnType<typeof desiredFields>;

const sameSet = (a: readonly string[] | null | undefined, b: readonly string[] | null | undefined) => {
	const x = [...new Set(a ?? [])].sort();
	const y = [...new Set(b ?? [])].sort();
	return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** Live scopes minus protocol scopes Cloudflare added that `desired` does not ask for. */
const comparableScopes = (observed: readonly string[] | null | undefined, desired: readonly string[]) =>
	(observed ?? []).filter((s) => !PROTOCOL_SCOPES.has(s) || desired.includes(s));

/** Whether the live client differs from the desired fields. Exported for tests. */
export const needsPatch = (observed: ObservedClient, desired: DesiredFields) =>
	observed.clientName !== desired.clientName ||
	!sameSet(observed.redirectUris, desired.redirectUris) ||
	!sameSet(comparableScopes(observed.scopes, desired.scopes), desired.scopes) ||
	!sameSet(observed.optionalScopes, desired.optionalScopes) ||
	!sameSet(observed.grantTypes, desired.grantTypes) ||
	!sameSet(observed.responseTypes, desired.responseTypes) ||
	(observed.tokenEndpointAuthMethod ?? TOKEN_ENDPOINT_AUTH_METHOD) !== TOKEN_ENDPOINT_AUTH_METHOD ||
	(desired.logoUri !== undefined && observed.logoUri !== desired.logoUri) ||
	(desired.clientUri !== undefined && observed.clientUri !== desired.clientUri) ||
	(desired.policyUri !== undefined && observed.policyUri !== desired.policyUri) ||
	(desired.tosUri !== undefined && observed.tosUri !== desired.tosUri) ||
	(desired.allowedCorsOrigins !== undefined && !sameSet(observed.allowedCorsOrigins, desired.allowedCorsOrigins));

const toAttributes = (client: ObservedClient, accountId: string): OAuthClientAttributes => ({
	clientId: client.clientId,
	accountId,
	clientName: client.clientName ?? "",
	redirectUris: [...(client.redirectUris ?? [])],
	scopes: [...(client.scopes ?? [])],
	optionalScopes: [...(client.optionalScopes ?? [])],
	grantTypes: [...(client.grantTypes ?? [])],
	visibility: client.visibility,
	createdAt: client.createdAt ?? undefined,
});
