/**
 * Cloudflare OAuth login (src/daemon/settings/cloudflare-oauth.ts): PKCE, the token and accounts
 * requests (fake `fetch`), account choice, the auth.json entry, refresh under the lock, the
 * loopback redirect, and config. Every test uses a temp agent directory; never the user's ~/.pi.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import {
	AUTHORIZE_URL,
	authorizeUrl,
	CLOUDFLARE_OAUTH_ENTRY,
	type CloudflareOAuthCredential,
	cachedCloudflareToken,
	chooseAccount,
	createPkce,
	credentialFromTokens,
	DEFAULT_REDIRECT_URI,
	DEFAULT_SCOPES,
	exchangeCode,
	type FetchLike,
	freshCloudflareToken,
	listAccounts,
	listenForCallback,
	loginState,
	oauthSettings,
	readCloudflareOAuth,
	refreshTokens,
	removeCloudflareOAuth,
	setCloudflareOAuthAccount,
	storeCloudflareOAuth,
	TOKEN_URL,
} from "../../src/daemon/settings/cloudflare-oauth.ts";
import { classifierStatuses, readPiAuth } from "../../src/daemon/settings/pi-auth.ts";
import { DEFAULT_CONFIG, resolveConfig } from "../../src/protocol/config.ts";
import { freePort, tempHome } from "../helpers.ts";

// Fake values only.
const CLIENT = "client-FAKE";
const ACCESS = "access-FAKE-1";
const REFRESH = "refresh-FAKE-1";
const NOW = Date.parse("2026-03-01T12:00:00Z");

interface Call {
	url: string;
	init: RequestInit | undefined;
	form: URLSearchParams | undefined;
}

function fakeFetch(answer: (call: Call) => { status?: number; body: unknown }): FetchLike & { calls: Call[] } {
	const calls: Call[] = [];
	const fn = (async (url: string, init?: RequestInit) => {
		const call: Call = {
			url,
			init,
			form: typeof init?.body === "string" ? new URLSearchParams(init.body) : undefined,
		};
		calls.push(call);
		const { status = 200, body } = answer(call);
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}) as FetchLike & { calls: Call[] };
	fn.calls = calls;
	return fn;
}

function credential(extra: Partial<CloudflareOAuthCredential> = {}): CloudflareOAuthCredential {
	return {
		type: "oauth",
		access: ACCESS,
		refresh: REFRESH,
		expires: NOW + 3600_000,
		clientId: CLIENT,
		scopes: [...DEFAULT_SCOPES],
		accountId: "acc1",
		accountName: "Mine",
		...extra,
	};
}

describe("cloudflare oauth: PKCE and the authorize URL", () => {
	it("makes an S256 challenge of a 43-char verifier, and puts everything in the URL", () => {
		const pkce = createPkce();
		assert.equal(pkce.verifier.length, 43);
		assert.match(pkce.verifier, /^[A-Za-z0-9_-]+$/u);
		assert.equal(pkce.challenge, createHash("sha256").update(pkce.verifier).digest("base64url"));
		assert.notEqual(createPkce().verifier, pkce.verifier);
		const url = new URL(
			authorizeUrl({ clientId: CLIENT, scopes: ["a.read", "offline_access"], redirectUri: DEFAULT_REDIRECT_URI }, pkce),
		);
		assert.equal(`${url.origin}${url.pathname}`, AUTHORIZE_URL);
		const q: Record<string, string> = Object.fromEntries(url.searchParams);
		assert.deepEqual(q, {
			response_type: "code",
			client_id: CLIENT,
			redirect_uri: DEFAULT_REDIRECT_URI,
			scope: "a.read offline_access",
			state: pkce.state,
			code_challenge: pkce.challenge,
			code_challenge_method: "S256",
		});
		assert.equal(url.searchParams.has("code_verifier"), false, "the verifier never leaves before the token request");
	});
});

describe("cloudflare oauth: token requests", () => {
	it("exchanges the code with the verifier and no secret", async () => {
		const fetch = fakeFetch(() => ({
			body: { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, scope: "ai.read offline_access" },
		}));
		const tokens = await exchangeCode(
			fetch,
			{ clientId: CLIENT, code: "code-1", verifier: "ver-1", redirectUri: DEFAULT_REDIRECT_URI },
			NOW,
		);
		assert.deepEqual(tokens, {
			access: ACCESS,
			refresh: REFRESH,
			expires: NOW + 3600_000,
			scopes: ["ai.read", "offline_access"],
		});
		const call = fetch.calls[0]!;
		assert.equal(call.url, TOKEN_URL);
		assert.equal(call.init?.method, "POST");
		assert.deepEqual(Object.fromEntries(call.form!), {
			grant_type: "authorization_code",
			client_id: CLIENT,
			code: "code-1",
			code_verifier: "ver-1",
			redirect_uri: DEFAULT_REDIRECT_URI,
		});
		assert.equal((call.init?.headers as Record<string, string> | undefined)?.authorization, undefined);
	});

	it("refreshes with the refresh token; a response without one keeps refresh undefined", async () => {
		const fetch = fakeFetch(() => ({ body: { access_token: "access-2" } }));
		const tokens = await refreshTokens(fetch, { clientId: CLIENT, refresh: REFRESH }, NOW);
		assert.equal(tokens.refresh, undefined);
		assert.equal(tokens.expires, NOW + 3600_000, "default lifetime of an hour");
		assert.deepEqual(Object.fromEntries(fetch.calls[0]!.form!), {
			grant_type: "refresh_token",
			client_id: CLIENT,
			refresh_token: REFRESH,
		});
	});

	it("reports OAuth errors with their code and without echoing tokens", async () => {
		const fetch = fakeFetch(() => ({ status: 400, body: { error: "invalid_grant", error_description: "expired" } }));
		await assert.rejects(
			refreshTokens(fetch, { clientId: CLIENT, refresh: REFRESH }),
			(error: Error & { code?: string }) => {
				assert.equal(error.code, "invalid_grant");
				assert.match(error.message, /400 invalid_grant: expired/u);
				assert.doesNotMatch(error.message, /refresh-FAKE/u);
				return true;
			},
		);
		const empty = fakeFetch(() => ({ body: {} }));
		await assert.rejects(refreshTokens(empty, { clientId: CLIENT, refresh: REFRESH }), /no access_token/u);
	});
});

describe("cloudflare oauth: accounts", () => {
	it("lists every page with the bearer token", async () => {
		const fetch = fakeFetch((call) => {
			const page = Number(new URL(call.url).searchParams.get("page"));
			return {
				body: {
					success: true,
					result: [{ id: `acc${page}`, name: `Account ${page}` }],
					result_info: { total_pages: 2 },
				},
			};
		});
		const accounts = await listAccounts(fetch, ACCESS);
		assert.deepEqual(accounts, [
			{ id: "acc1", name: "Account 1" },
			{ id: "acc2", name: "Account 2" },
		]);
		assert.equal(
			(fetch.calls[0]!.init?.headers as Record<string, string> | undefined)?.authorization,
			`Bearer ${ACCESS}`,
		);
		assert.match(fetch.calls[0]!.url, /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\?/u);
	});

	it("fails with Cloudflare's message", async () => {
		const fetch = fakeFetch(() => ({
			status: 403,
			body: { success: false, errors: [{ message: "Authentication error" }] },
		}));
		await assert.rejects(listAccounts(fetch, ACCESS), /403: Authentication error/u);
	});

	it("chooses the only account, a named one, or the configured one; otherwise leaves it to the user", () => {
		const one = [{ id: "a", name: "Alpha" }];
		const two = [...one, { id: "b", name: "Beta" }];
		assert.equal(chooseAccount(one)?.id, "a");
		assert.equal(chooseAccount(two), undefined);
		assert.equal(chooseAccount(two, undefined, "b")?.id, "b");
		assert.equal(chooseAccount(two, undefined, "zzz"), undefined);
		assert.equal(chooseAccount(two, "beta")?.id, "b");
		assert.equal(chooseAccount(two, "a")?.id, "a");
		assert.throws(() => chooseAccount(two, "gamma"), /no account "gamma" among: Alpha \(a\), Beta \(b\)/u);
		assert.throws(
			() =>
				chooseAccount(
					[
						{ id: "x", name: "Same" },
						{ id: "y", name: "same" },
					],
					"same",
				),
			/more than one/u,
		);
	});
});

describe("cloudflare oauth: the auth.json entry", () => {
	let dir: { home: string; cleanup: () => void };
	let path: string;
	beforeEach(() => {
		dir = tempHome("helm-cf-");
		mkdirSync(join(dir.home, "agent"), { recursive: true });
		path = join(dir.home, "agent", "auth.json");
	});
	afterEach(() => dir.cleanup());

	it("stores a Pi-valid oauth entry next to other credentials, and removes only it", async () => {
		writeFileSync(path, JSON.stringify({ "cloudflare-workers-ai": { type: "api_key", key: "cf-key-FAKE" } }));
		const tokens = { access: ACCESS, refresh: undefined, expires: NOW + 1000, scopes: undefined };
		const stored = credentialFromTokens(
			tokens,
			{ clientId: CLIENT, scopes: ["ai.read"], accounts: [{ id: "a", name: "A" }], account: { id: "a", name: "A" } },
			NOW,
		);
		await storeCloudflareOAuth(path, stored);
		const data = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(data["cloudflare-workers-ai"].key, "cf-key-FAKE");
		const entry = data[CLOUDFLARE_OAUTH_ENTRY];
		// What Pi's auth storage checks for an oauth entry.
		assert.equal(entry.type, "oauth");
		assert.equal(typeof entry.access, "string");
		assert.equal(entry.refresh, "", "no refresh token is stored as an empty string");
		assert.ok(Number.isFinite(entry.expires));
		assert.deepEqual(entry.scopes, ["ai.read"], "the requested scopes when the response names none");
		assert.equal(entry.accountId, "a");

		const chosen = await setCloudflareOAuthAccount(path, { id: "b", name: "B" });
		assert.equal(chosen.accountId, "b");
		assert.equal(readCloudflareOAuth(readPiAuth(path))?.accountName, "B");

		assert.equal((await removeCloudflareOAuth(path))?.access, ACCESS);
		const after = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(after[CLOUDFLARE_OAUTH_ENTRY], undefined);
		assert.equal(after["cloudflare-workers-ai"].key, "cf-key-FAKE");
		assert.equal(await removeCloudflareOAuth(path), undefined);
		await assert.rejects(setCloudflareOAuthAccount(path, { id: "b", name: "B" }), /not logged in/u);
	});

	it("ignores malformed entries and reports the login state", () => {
		assert.equal(readCloudflareOAuth({ [CLOUDFLARE_OAUTH_ENTRY]: { type: "api_key", key: "x" } }), undefined);
		assert.equal(readCloudflareOAuth({ [CLOUDFLARE_OAUTH_ENTRY]: { type: "oauth", access: "x" } }), undefined);
		assert.equal(loginState(undefined), "none");
		assert.equal(loginState(credential(), NOW), "ready");
		assert.equal(loginState(credential({ accountId: undefined }), NOW), "no-account");
		assert.equal(loginState(credential({ refresh: "", expires: NOW - 1 }), NOW), "expired");
		assert.equal(loginState(credential({ expires: NOW - 1 }), NOW), "ready", "refreshable");
	});

	it("makes Workers AI ready (source oauth) in helmd's classifier statuses", () => {
		const data = { [CLOUDFLARE_OAUTH_ENTRY]: credential() };
		const [status] = classifierStatuses(["cloudflare-workers-ai/@cf/cloudflare/clef"], data, {});
		assert.equal(status?.status, "ready");
		assert.equal(status?.source, "oauth");
		const [without] = classifierStatuses(
			["cloudflare-workers-ai/@cf/cloudflare/clef"],
			{ [CLOUDFLARE_OAUTH_ENTRY]: credential({ accountId: undefined }) },
			{},
		);
		assert.equal(without?.status, "no-credentials");
	});

	it("returns a valid token without a request, and refreshes one about to expire", async () => {
		await storeCloudflareOAuth(path, credential({ expires: NOW + 3600_000 }));
		const none = fakeFetch(() => ({ status: 500, body: {} }));
		assert.deepEqual(await freshCloudflareToken(path, { fetch: none, now: () => NOW }), {
			token: ACCESS,
			accountId: "acc1",
			expires: NOW + 3600_000,
		});
		assert.equal(none.calls.length, 0);

		await storeCloudflareOAuth(path, credential({ expires: NOW + 60_000 }));
		const fetch = fakeFetch(() => ({
			body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 },
		}));
		const fresh = await freshCloudflareToken(path, { fetch, now: () => NOW });
		assert.equal(fresh?.token, "access-2");
		assert.equal(fetch.calls.length, 1);
		const stored = readCloudflareOAuth(readPiAuth(path));
		assert.equal(stored?.access, "access-2");
		assert.equal(stored?.refresh, "refresh-2", "a rotated refresh token is stored");
		assert.equal(stored?.expires, NOW + 3600_000);
		assert.equal(stored?.accountId, "acc1", "the account is kept");
	});

	it("keeps the refresh token when the response has none, and keeps the entry when refresh fails", async () => {
		await storeCloudflareOAuth(path, credential({ expires: NOW - 1 }));
		const keep = fakeFetch(() => ({ body: { access_token: "access-3", expires_in: 60 } }));
		await freshCloudflareToken(path, { fetch: keep, now: () => NOW, minValidityMs: 0 });
		assert.equal(readCloudflareOAuth(readPiAuth(path))?.refresh, REFRESH);

		await storeCloudflareOAuth(path, credential({ expires: NOW - 1 }));
		const fail = fakeFetch(() => ({ status: 400, body: { error: "invalid_grant" } }));
		await assert.rejects(freshCloudflareToken(path, { fetch: fail, now: () => NOW }), /invalid_grant/u);
		assert.equal(readCloudflareOAuth(readPiAuth(path))?.access, ACCESS, "unchanged");
		assert.ok(!readFileSync(path, "utf8").includes("invalid_grant"));
	});

	it("gives nothing without a login, without an account, or expired without a refresh token", async () => {
		const fetch = fakeFetch(() => ({ status: 500, body: {} }));
		assert.equal(await freshCloudflareToken(path, { fetch, now: () => NOW }), undefined);
		await storeCloudflareOAuth(path, credential({ accountId: undefined }));
		assert.equal(await freshCloudflareToken(path, { fetch, now: () => NOW }), undefined);
		await storeCloudflareOAuth(path, credential({ refresh: "", expires: NOW - 1 }));
		assert.equal(await freshCloudflareToken(path, { fetch, now: () => NOW }), undefined);
		assert.equal(fetch.calls.length, 0);
	});

	it("refreshes once when several callers race", async () => {
		await storeCloudflareOAuth(path, credential({ expires: NOW - 1 }));
		let n = 0;
		const fetch = fakeFetch(() => ({ body: { access_token: `access-r${++n}`, refresh_token: "r", expires_in: 3600 } }));
		const results = await Promise.all(
			[1, 2, 3].map(() => freshCloudflareToken(path, { fetch, now: () => NOW, lock: { timeoutMs: 5000 } })),
		);
		assert.equal(fetch.calls.length, 1, "the others see the refreshed entry under the lock");
		assert.ok(results.every((r) => r?.token === "access-r1"));
	});

	it("caches the token in memory until it needs refreshing", async () => {
		await storeCloudflareOAuth(path, credential({ expires: NOW + 3600_000 }));
		let now = NOW;
		const get = cachedCloudflareToken(path, { now: () => now, recheckMs: 30_000 });
		assert.equal((await get())?.token, ACCESS);
		await removeCloudflareOAuth(path);
		assert.equal((await get())?.token, ACCESS, "cached within recheckMs");
		now += 31_000;
		assert.equal(await get(), undefined, "a logout shows up after recheckMs");
	});
});

describe("cloudflare oauth: the loopback redirect", () => {
	let port = 0;
	let redirect = "";
	before(async () => {
		port = await freePort();
		redirect = `http://127.0.0.1:${port}/oauth/callback`;
	});

	it("resolves with the code when the state matches, and closes", async () => {
		const listener = await listenForCallback(redirect, "st-1");
		try {
			const wrongPath = await fetch(`http://127.0.0.1:${port}/other`);
			assert.equal(wrongPath.status, 404);
			const response = await fetch(`${redirect}?code=abc&state=st-1`);
			assert.equal(response.status, 200);
			assert.match(await response.text(), /logged in/u);
			assert.equal(await listener.code, "abc");
		} finally {
			await listener.close();
		}
	});

	it("rejects a state mismatch and an error answer", async () => {
		const mismatch = await listenForCallback(redirect, "st-1");
		try {
			const response = await fetch(`${redirect}?code=abc&state=evil`);
			assert.equal(response.status, 400);
			await assert.rejects(mismatch.code, /state mismatch/u);
		} finally {
			await mismatch.close();
		}
		const denied = await listenForCallback(redirect, "st-2");
		try {
			await fetch(`${redirect}?error=access_denied&error_description=no&state=st-2`);
			await assert.rejects(denied.code, /refused the login: access_denied: no/u);
		} finally {
			await denied.close();
		}
	});

	it("rejects on abort, a busy port, and a non-loopback redirect", async () => {
		const controller = new AbortController();
		const listener = await listenForCallback(redirect, "s", controller.signal);
		try {
			await assert.rejects(listenForCallback(redirect, "s"), new RegExp(`port ${port} is in use`, "u"));
			controller.abort();
			await assert.rejects(listener.code, /cancelled/u);
		} finally {
			await listener.close();
		}
		await assert.rejects(listenForCallback("https://example.com/cb", "s"), /must be http/u);
		await assert.rejects(listenForCallback("http://example.com:80/cb", "s"), /must be on localhost/u);
	});
});

describe("cloudflare oauth: config", () => {
	it("defaults, config, and the environment variable", () => {
		assert.deepEqual(DEFAULT_SCOPES, ["account-settings.read", "ai.read", "ai.write", "offline_access"]);
		assert.deepEqual(oauthSettings(DEFAULT_CONFIG, {}), {
			clientId: "",
			scopes: [...DEFAULT_SCOPES],
			redirectUri: DEFAULT_REDIRECT_URI,
		});
		const { config, warnings } = resolveConfig({
			cloudflare: { oauth: { clientId: " cid ", scopes: ["ai.read"], redirectUri: "http://localhost:9000/cb" } },
		});
		assert.deepEqual(warnings, []);
		assert.deepEqual(oauthSettings(config, {}), {
			clientId: "cid",
			scopes: ["ai.read"],
			redirectUri: "http://localhost:9000/cb",
		});
		assert.equal(oauthSettings(config, { HELM_CLOUDFLARE_CLIENT_ID: "env-id" }).clientId, "env-id");
	});

	it("warns about a bad redirect URL and unknown keys", () => {
		const { config, warnings } = resolveConfig({
			cloudflare: { oauth: { redirectUri: "https://example.com/cb", secret: "x" } },
		});
		assert.equal(config.cloudflare.oauth.redirectUri, "");
		assert.ok(warnings.some((w) => /cloudflare\.oauth\.redirectUri/u.test(w)));
		assert.ok(warnings.some((w) => /unknown key cloudflare\.oauth\.secret/u.test(w)));
	});
});
