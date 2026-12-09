/**
 * Cloudflare OAuth login for the Orchestrator classifier: Authorization Code with PKCE (S256), a
 * public client (token endpoint auth method `none`, no client secret), a loopback redirect.
 *
 * - `helm cloudflare login` (src/cli/cloudflare.ts) runs the browser flow, finds the account
 *   with `GET /accounts`, and stores the result in Pi's auth.json under `helm-cloudflare-oauth`.
 * - Orchestrator's classifier (`PiRegistryClassifier`, option `cloudflareOAuth`) asks
 *   `freshCloudflareToken` for a token before each Workers AI call and passes it to Pi as the
 *   request's API key with the account id in `env`; Pi's Workers AI transport sends it as
 *   `Authorization: Bearer …`, which is what an OAuth access token needs. The stored API key
 *   (`cloudflare-workers-ai`) stays as the fallback and is never touched here.
 * - Refresh: an access token lasts about an hour. `freshCloudflareToken` refreshes it under Pi's
 *   auth.json lock (the same lock helmd's Settings take), re-checking under the lock, so two
 *   processes refresh once. A rotated refresh token is stored; a failed refresh leaves the entry
 *   alone and the classifier falls back to the API key.
 *
 * The auth.json entry is a valid Pi `oauth` credential (`access`, `refresh`, `expires` are what Pi's
 * auth storage checks; `refresh` is "" when Cloudflare issued none) plus Helm's own fields. No Pi
 * provider has this id, so Pi keeps it and never uses it.
 *
 * Node built-ins only (it runs in the CLI, in helmd and inside Pi). HTTP goes through an injected
 * `fetch` so tests need no network. Tokens never reach a log, an error message or a result.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { HelmConfig } from "../../protocol/config.ts";
import { networkErrorLine } from "../../protocol/network.ts";
import { CLOUDFLARE_OAUTH_ENTRY, type LockOptions, type PiAuthData, readPiAuth, updatePiAuth } from "./pi-auth.ts";

export { CLOUDFLARE_OAUTH_ENTRY };
export const AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
export const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
export const REVOKE_URL = "https://dash.cloudflare.com/oauth2/revoke";
export const API_BASE = "https://api.cloudflare.com/client/v4";

/**
 * The Client ID of Helm's own OAuth client, once there is one. Until then it comes from config
 * (`cloudflare.oauth.clientId`) or `HELM_CLOUDFLARE_CLIENT_ID`.
 */
export const DEFAULT_CLIENT_ID = "";
export const CLIENT_ID_ENV = "HELM_CLOUDFLARE_CLIENT_ID";
/** Registered as the client's redirect URL. Not wrangler's 8976, so both can log in at once. */
export const DEFAULT_REDIRECT_URI = "http://localhost:8971/oauth/callback";
/**
 * `account-settings.read` lists the accounts (`GET /accounts`), `ai.read` and `ai.write` run a
 * Workers AI model (`POST /accounts/{id}/ai/run`; Write too, in case Read alone is refused),
 * `offline_access` asks for a refresh token (Cloudflare adds it to a client that has the
 * `refresh_token` grant type). The same set as the client definition the user registers.
 */
export const DEFAULT_SCOPES: readonly string[] = ["account-settings.read", "ai.read", "ai.write", "offline_access"];

/** Refresh when less than this is left. */
export const MIN_VALIDITY_MS = 5 * 60_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface CloudflareAccount {
	id: string;
	name: string;
}

/** The auth.json entry. A type alias (not an interface) so it fits `PiAuthData`'s index signature. */
export type CloudflareOAuthCredential = {
	type: "oauth";
	access: string;
	/** "" when Cloudflare issued no refresh token (then a login is needed after `expires`). */
	refresh: string;
	/** Epoch ms when `access` expires. */
	expires: number;
	clientId: string;
	/** Scopes granted (from the token response), else the ones asked for. */
	scopes: string[];
	/** The account the classifier uses; unset until one is chosen (`helm cloudflare account`). */
	accountId?: string;
	accountName?: string;
	/** The accounts the login can see, for choosing one later. */
	accounts?: CloudflareAccount[];
	/** Epoch ms of the login. */
	loggedInAt?: number;
};

export interface OAuthSettings {
	clientId: string;
	scopes: string[];
	redirectUri: string;
}

/** Client ID, scopes and redirect URL in effect: env, then config, then the constants. */
export function oauthSettings(config: Pick<HelmConfig, "cloudflare">, env: NodeJS.ProcessEnv): OAuthSettings {
	const oauth = config.cloudflare.oauth;
	return {
		clientId: env[CLIENT_ID_ENV]?.trim() || oauth.clientId || DEFAULT_CLIENT_ID,
		scopes: oauth.scopes.length > 0 ? [...oauth.scopes] : [...DEFAULT_SCOPES],
		redirectUri: oauth.redirectUri || DEFAULT_REDIRECT_URI,
	};
}

// ---------------------------------------------------------------- PKCE and URLs

function base64url(bytes: Buffer): string {
	return bytes.toString("base64url");
}

export interface Pkce {
	verifier: string;
	challenge: string;
	state: string;
}

/** A fresh code verifier (43 chars), its S256 challenge, and a state value. */
export function createPkce(random: (n: number) => Buffer = randomBytes): Pkce {
	const verifier = base64url(random(32));
	return {
		verifier,
		challenge: base64url(createHash("sha256").update(verifier).digest()),
		state: base64url(random(16)),
	};
}

export function authorizeUrl(settings: OAuthSettings, pkce: Pkce): string {
	const url = new URL(AUTHORIZE_URL);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", settings.clientId);
	url.searchParams.set("redirect_uri", settings.redirectUri);
	url.searchParams.set("scope", settings.scopes.join(" "));
	url.searchParams.set("state", pkce.state);
	url.searchParams.set("code_challenge", pkce.challenge);
	url.searchParams.set("code_challenge_method", "S256");
	return url.toString();
}

// ---------------------------------------------------------------- HTTP

export class CloudflareOAuthError extends Error {
	/** The OAuth error code (`invalid_grant`, …) or the HTTP status, when there is one. */
	readonly code: string | undefined;
	constructor(message: string, code?: string) {
		super(message);
		this.name = "CloudflareOAuthError";
		this.code = code;
	}
}

export interface TokenSet {
	access: string;
	refresh: string | undefined;
	expires: number;
	scopes: string[] | undefined;
}

async function tokenRequest(fetchFn: FetchLike, form: Record<string, string>, now: number): Promise<TokenSet> {
	let response: Response;
	try {
		response = await fetchFn(TOKEN_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
			body: new URLSearchParams(form).toString(),
			signal: AbortSignal.timeout(15_000),
		});
	} catch (error) {
		throw new CloudflareOAuthError(`token request failed: ${networkErrorLine(error, 300)}`);
	}
	let body: Record<string, unknown> = {};
	try {
		body = (await response.json()) as Record<string, unknown>;
	} catch {
		// not JSON
	}
	if (!response.ok) {
		const code = typeof body.error === "string" ? body.error : String(response.status);
		const description = typeof body.error_description === "string" ? `: ${body.error_description}` : "";
		throw new CloudflareOAuthError(`token endpoint answered ${response.status} ${code}${description}`, code);
	}
	const access = body.access_token;
	if (typeof access !== "string" || !access) throw new CloudflareOAuthError("token response has no access_token");
	const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
	return {
		access,
		refresh: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined,
		expires: now + expiresIn * 1000,
		scopes: typeof body.scope === "string" && body.scope.trim() ? body.scope.trim().split(/\s+/u) : undefined,
	};
}

export function exchangeCode(
	fetchFn: FetchLike,
	input: { clientId: string; code: string; verifier: string; redirectUri: string },
	now = Date.now(),
): Promise<TokenSet> {
	return tokenRequest(
		fetchFn,
		{
			grant_type: "authorization_code",
			client_id: input.clientId,
			code: input.code,
			code_verifier: input.verifier,
			redirect_uri: input.redirectUri,
		},
		now,
	);
}

export function refreshTokens(
	fetchFn: FetchLike,
	input: { clientId: string; refresh: string },
	now = Date.now(),
): Promise<TokenSet> {
	return tokenRequest(
		fetchFn,
		{ grant_type: "refresh_token", client_id: input.clientId, refresh_token: input.refresh },
		now,
	);
}

/** Revoke a token (RFC 7009). Best effort: false when Cloudflare did not confirm. */
export async function revokeToken(fetchFn: FetchLike, input: { clientId: string; token: string }): Promise<boolean> {
	try {
		const response = await fetchFn(REVOKE_URL, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: input.clientId, token: input.token }).toString(),
			signal: AbortSignal.timeout(10_000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

/** `GET /accounts`, every page. */
export async function listAccounts(fetchFn: FetchLike, token: string): Promise<CloudflareAccount[]> {
	const out: CloudflareAccount[] = [];
	for (let page = 1; page <= 20; page++) {
		let response: Response;
		try {
			response = await fetchFn(`${API_BASE}/accounts?per_page=50&page=${page}`, {
				headers: { authorization: `Bearer ${token}`, accept: "application/json" },
				signal: AbortSignal.timeout(15_000),
			});
		} catch (error) {
			throw new CloudflareOAuthError(`GET /accounts failed: ${networkErrorLine(error, 300)}`);
		}
		let body: {
			success?: boolean;
			result?: Array<{ id?: unknown; name?: unknown }>;
			errors?: Array<{ message?: string }>;
			result_info?: { total_pages?: number };
		} = {};
		try {
			body = (await response.json()) as typeof body;
		} catch {
			// not JSON
		}
		if (!response.ok || body.success === false) {
			const message = body.errors?.map((e) => e.message).join("; ") || "";
			throw new CloudflareOAuthError(
				`GET /accounts answered ${response.status}${message ? `: ${message}` : ""}`,
				String(response.status),
			);
		}
		for (const account of body.result ?? []) {
			if (typeof account.id === "string" && account.id)
				out.push({ id: account.id, name: typeof account.name === "string" ? account.name : account.id });
		}
		const pages = body.result_info?.total_pages ?? 1;
		if (page >= pages || (body.result ?? []).length === 0) break;
	}
	return out;
}

/**
 * The account to use: the one named by `wanted` (id, or name case-insensitively), else the only
 * one, else `preferred` (an account id already configured) when it is among them. Undefined when
 * the choice is the user's. Throws when `wanted` matches none, or more than one name. Pure.
 */
export function chooseAccount(
	accounts: readonly CloudflareAccount[],
	wanted?: string,
	preferred?: string,
): CloudflareAccount | undefined {
	if (wanted) {
		const byId = accounts.find((a) => a.id === wanted);
		if (byId) return byId;
		const byName = accounts.filter((a) => a.name.toLowerCase() === wanted.toLowerCase());
		if (byName.length === 1) return byName[0];
		if (byName.length > 1) throw new CloudflareOAuthError(`more than one account is named "${wanted}"; use its id`);
		throw new CloudflareOAuthError(`no account "${wanted}" among: ${accountList(accounts)}`);
	}
	if (accounts.length === 1) return accounts[0];
	return preferred ? accounts.find((a) => a.id === preferred) : undefined;
}

export function accountList(accounts: readonly CloudflareAccount[]): string {
	return accounts.length > 0 ? accounts.map((a) => `${a.name} (${a.id})`).join(", ") : "none";
}

// ---------------------------------------------------------------- the auth.json entry

/** The stored login, when there is a well-formed one. Pure. */
export function readCloudflareOAuth(data: PiAuthData): CloudflareOAuthCredential | undefined {
	const entry = data[CLOUDFLARE_OAUTH_ENTRY] as Partial<CloudflareOAuthCredential> | undefined;
	if (!entry || typeof entry !== "object" || entry.type !== "oauth") return undefined;
	if (typeof entry.access !== "string" || typeof entry.refresh !== "string") return undefined;
	if (typeof entry.expires !== "number" || !Number.isFinite(entry.expires)) return undefined;
	if (typeof entry.clientId !== "string") return undefined;
	return {
		...(entry as CloudflareOAuthCredential),
		scopes: Array.isArray(entry.scopes) ? entry.scopes.filter((s): s is string => typeof s === "string") : [],
	};
}

/** A login built from a token response. Pure. */
export function credentialFromTokens(
	tokens: TokenSet,
	input: { clientId: string; scopes: readonly string[]; accounts: CloudflareAccount[]; account?: CloudflareAccount },
	now = Date.now(),
): CloudflareOAuthCredential {
	const credential: CloudflareOAuthCredential = {
		type: "oauth",
		access: tokens.access,
		refresh: tokens.refresh ?? "",
		expires: tokens.expires,
		clientId: input.clientId,
		scopes: tokens.scopes ?? [...input.scopes],
		accounts: input.accounts,
		loggedInAt: now,
	};
	if (input.account) {
		credential.accountId = input.account.id;
		credential.accountName = input.account.name;
	}
	return credential;
}

export function storeCloudflareOAuth(
	path: string,
	credential: CloudflareOAuthCredential,
	lock?: LockOptions,
): Promise<void> {
	return updatePiAuth(
		path,
		(data) => ({ data: { ...data, [CLOUDFLARE_OAUTH_ENTRY]: credential }, result: undefined }),
		lock,
	);
}

/** Remove the login; returns what was stored, so the caller can revoke it. */
export function removeCloudflareOAuth(
	path: string,
	lock?: LockOptions,
): Promise<CloudflareOAuthCredential | undefined> {
	return updatePiAuth(
		path,
		(data) => {
			const current = readCloudflareOAuth(data);
			if (data[CLOUDFLARE_OAUTH_ENTRY] === undefined) return { result: current };
			const { [CLOUDFLARE_OAUTH_ENTRY]: _removed, ...rest } = data;
			return { data: rest, result: current };
		},
		lock,
	);
}

/** Choose the account of the stored login. Throws when there is no login or the account is unknown. */
export function setCloudflareOAuthAccount(
	path: string,
	account: CloudflareAccount,
	lock?: LockOptions,
): Promise<CloudflareOAuthCredential> {
	return updatePiAuth(
		path,
		(data) => {
			const current = readCloudflareOAuth(data);
			if (!current) throw new CloudflareOAuthError("not logged in to Cloudflare (helm cloudflare login)");
			const next = { ...current, accountId: account.id, accountName: account.name };
			return { data: { ...data, [CLOUDFLARE_OAUTH_ENTRY]: next }, result: next };
		},
		lock,
	);
}

export type LoginState = "ready" | "no-account" | "expired" | "none";

/** How usable a stored login is. Pure. */
export function loginState(credential: CloudflareOAuthCredential | undefined, now = Date.now()): LoginState {
	if (!credential) return "none";
	if (!credential.refresh && credential.expires <= now) return "expired";
	if (!credential.accountId) return "no-account";
	return "ready";
}

export interface FreshToken {
	token: string;
	accountId: string;
	expires: number;
}

export interface FreshTokenOptions {
	fetch?: FetchLike;
	now?: () => number;
	lock?: LockOptions;
	minValidityMs?: number;
}

/**
 * A usable access token and the account it is for, refreshing it first when it expires within
 * `minValidityMs`. Undefined when there is no login, no account chosen, or no way to get a valid
 * token (expired without a refresh token). Throws `CloudflareOAuthError` when a refresh fails.
 */
export async function freshCloudflareToken(
	path: string,
	options: FreshTokenOptions = {},
): Promise<FreshToken | undefined> {
	const now = options.now ?? Date.now;
	const minValidity = options.minValidityMs ?? MIN_VALIDITY_MS;
	const needsRefresh = (c: CloudflareOAuthCredential): boolean => now() + minValidity >= c.expires;
	const usable = (c: CloudflareOAuthCredential | undefined): FreshToken | undefined =>
		c?.accountId && c.expires > now() ? { token: c.access, accountId: c.accountId, expires: c.expires } : undefined;

	const stored = readCloudflareOAuth(readPiAuth(path));
	if (!stored?.accountId) return undefined;
	if (!needsRefresh(stored)) return usable(stored);
	if (!stored.refresh) return usable(stored);

	const fetchFn = options.fetch ?? (globalThis.fetch as FetchLike);
	const refreshed = await updatePiAuth(
		path,
		async (data) => {
			const current = readCloudflareOAuth(data);
			// Logged out, or another process refreshed meanwhile.
			if (!current?.refresh || !needsRefresh(current)) return { result: current };
			const tokens = await refreshTokens(fetchFn, { clientId: current.clientId, refresh: current.refresh }, now());
			const next: CloudflareOAuthCredential = {
				...current,
				access: tokens.access,
				refresh: tokens.refresh ?? current.refresh,
				expires: tokens.expires,
				...(tokens.scopes ? { scopes: tokens.scopes } : {}),
			};
			return { data: { ...data, [CLOUDFLARE_OAUTH_ENTRY]: next }, result: next };
		},
		options.lock,
	);
	return usable(refreshed);
}

/**
 * A `freshCloudflareToken` that keeps the last token in memory until it needs refreshing, and
 * reads auth.json again at most every `recheckMs` otherwise (a logout or a new login shows up).
 * For Orchestrator's classifier, which asks before every call.
 */
export function cachedCloudflareToken(
	path: string,
	options: FreshTokenOptions & { recheckMs?: number } = {},
): () => Promise<FreshToken | undefined> {
	const now = options.now ?? Date.now;
	const recheck = options.recheckMs ?? 30_000;
	const minValidity = options.minValidityMs ?? MIN_VALIDITY_MS;
	let last: { value: FreshToken | undefined; at: number } | undefined;
	let pending: Promise<FreshToken | undefined> | undefined;
	return async () => {
		if (last && now() - last.at < recheck && (!last.value || now() + minValidity < last.value.expires))
			return last.value;
		pending ??= freshCloudflareToken(path, options)
			.then((value) => {
				last = { value, at: now() };
				return value;
			})
			.finally(() => {
				pending = undefined;
			});
		return pending;
	};
}

// ---------------------------------------------------------------- the loopback redirect

export interface CallbackListener {
	/** Resolves with the authorization code; rejects on an error answer, a state mismatch, or abort. */
	code: Promise<string>;
	close(): Promise<void>;
}

const PAGE = (title: string, text: string): string =>
	`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;margin:3em"><h2>${title}</h2><p>${text}</p></body>`;

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Listen on the redirect URL's port (loopback only: 127.0.0.1, and ::1 for "localhost") for the
 * browser's redirect, and resolve with the code once one arrives with the expected `state`.
 */
export async function listenForCallback(
	redirectUri: string,
	state: string,
	signal?: AbortSignal,
): Promise<CallbackListener> {
	const url = new URL(redirectUri);
	if (url.protocol !== "http:")
		throw new CloudflareOAuthError(`redirect URL must be http://localhost:<port>/…: ${redirectUri}`);
	const host = url.hostname.replace(/^\[|\]$/gu, "");
	if (!["localhost", "127.0.0.1", "::1"].includes(host))
		throw new CloudflareOAuthError(`redirect URL must be on localhost, 127.0.0.1 or [::1]: ${redirectUri}`);
	const port = Number(url.port || 80);
	const hosts = host === "localhost" ? ["127.0.0.1", "::1"] : [host];

	let settle!: { resolve: (code: string) => void; reject: (error: Error) => void };
	const code = new Promise<string>((resolve, reject) => {
		settle = { resolve, reject };
	});
	code.catch(() => undefined);
	const handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void => {
		// One request per connection: the listener closes right after the login.
		res.shouldKeepAlive = false;
		const got = new URL(req.url ?? "/", "http://localhost");
		if (got.pathname !== url.pathname) {
			res.writeHead(404, { "content-type": "text/plain" }).end("not found");
			return;
		}
		const error = got.searchParams.get("error");
		const answerState = got.searchParams.get("state");
		const authCode = got.searchParams.get("code");
		res.setHeader("content-type", "text/html; charset=utf-8");
		if (answerState !== state) {
			res
				.writeHead(400)
				.end(
					PAGE(
						"Helm: login failed",
						"The answer did not match this login (state mismatch). Run helm cloudflare login again.",
					),
				);
			if (answerState !== null) settle.reject(new CloudflareOAuthError("state mismatch in the redirect", "state"));
			return;
		}
		if (error) {
			const description = got.searchParams.get("error_description") ?? "";
			res
				.writeHead(400)
				.end(PAGE("Helm: login failed", escapeHtml(`${error}${description ? `: ${description}` : ""}`)));
			settle.reject(
				new CloudflareOAuthError(
					`Cloudflare refused the login: ${error}${description ? `: ${description}` : ""}`,
					error,
				),
			);
			return;
		}
		if (!authCode) {
			res.writeHead(400).end(PAGE("Helm: login failed", "No code in the redirect."));
			settle.reject(new CloudflareOAuthError("no code in the redirect"));
			return;
		}
		res.writeHead(200).end(PAGE("Helm is logged in to Cloudflare", "You can close this tab."));
		settle.resolve(authCode);
	};

	const servers: Server[] = [];
	const errors: Error[] = [];
	for (const address of hosts) {
		const server = createServer(handler);
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, address, () => {
					server.off("error", reject);
					resolve();
				});
			});
			servers.push(server);
		} catch (error) {
			errors.push(error as Error);
		}
	}
	if (servers.length === 0) {
		const inUse = errors.some((e) => (e as NodeJS.ErrnoException).code === "EADDRINUSE");
		throw new CloudflareOAuthError(
			inUse
				? `port ${port} is in use; free it, or set cloudflare.oauth.redirectUri (and the client's redirect URL) to another port`
				: `cannot listen on ${redirectUri}: ${errors[0]?.message ?? "unknown error"}`,
		);
	}
	const close = async (): Promise<void> => {
		await Promise.all(
			servers.map(
				(server) =>
					new Promise<void>((resolve) => {
						server.close(() => resolve());
						server.closeAllConnections();
					}),
			),
		);
	};
	if (signal) {
		const onAbort = (): void => settle.reject(new CloudflareOAuthError("login cancelled", "aborted"));
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	return { code, close };
}
