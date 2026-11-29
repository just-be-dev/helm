/**
 * The OAuth client lifecycle against a mocked Cloudflare API: no network, no account.
 * Run: `mise run infra:test` (node --test).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Credentials } from "@distilled.cloud/cloudflare/Credentials";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
	deleteClient,
	type OAuthClientAttributes,
	type OAuthClientProps,
	reconcileClient,
} from "../src/OAuthClient.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const BASE = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/oauth_clients`;

interface Call {
	method: string;
	url: string;
	body: Record<string, unknown> | undefined;
}

type Handler = (call: Call) => { status: number; result?: unknown };

/** A Cloudflare API stand-in: records every request and answers with `handler`. */
const mockApi = (handler: Handler) => {
	const calls: Call[] = [];
	const client = HttpClient.make((request, url) =>
		Effect.sync(() => {
			const raw = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : undefined;
			const call: Call = {
				method: request.method,
				url: url.origin + url.pathname,
				body: raw ? JSON.parse(raw) : undefined,
			};
			calls.push(call);
			const { status, result } = handler(call);
			const ok = status < 400;
			const envelope = ok
				? { success: true, errors: [], messages: [], result }
				: { success: false, errors: [{ code: 10000 + status, message: `HTTP ${status}` }], messages: [], result: null };
			return HttpClientResponse.fromWeb(
				request,
				new Response(JSON.stringify(envelope), { status, headers: { "content-type": "application/json" } }),
			);
		}),
	);
	const layer = Layer.mergeAll(
		Layer.succeed(HttpClient.HttpClient, client),
		Layer.succeed(
			Credentials,
			Effect.succeed({
				type: "apiToken" as const,
				apiToken: Redacted.make("test-token"),
				apiBaseUrl: "https://api.cloudflare.com/client/v4",
			}),
		),
	);
	const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | Credentials>) =>
		Effect.runPromise(effect.pipe(Effect.provide(layer)));
	return { calls, run };
};

const props: OAuthClientProps = {
	clientName: "Helm",
	redirectUris: ["http://localhost:8971/oauth/callback"],
	scopes: ["account-settings.read", "ai.read", "ai.write", "offline_access"],
	grantTypes: ["authorization_code", "refresh_token"],
};

/** A client as Cloudflare returns it (snake_case wire format). */
const wire = (over: Record<string, unknown> = {}) => ({
	client_id: "client-123",
	visibility: "private",
	client_name: "Helm",
	redirect_uris: ["http://localhost:8971/oauth/callback"],
	scopes: ["account-settings.read", "ai.read", "ai.write", "offline_access"],
	grant_types: ["authorization_code", "refresh_token"],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
	created_at: "2026-01-01T00:00:00Z",
	...over,
});

const existing: OAuthClientAttributes = {
	clientId: "client-123",
	accountId: ACCOUNT,
	clientName: "Helm",
	redirectUris: props.redirectUris,
	scopes: props.scopes,
	optionalScopes: [],
	grantTypes: ["authorization_code", "refresh_token"],
	visibility: "private",
	createdAt: "2026-01-01T00:00:00Z",
};

test("create: POSTs a private PKCE public client and returns its client ID", async () => {
	const api = mockApi((call) =>
		call.method === "POST" ? { status: 200, result: wire({ client_secret: "should-not-be-kept" }) } : { status: 500 },
	);
	const attrs = await api.run(reconcileClient(ACCOUNT, props, undefined));

	assert.equal(attrs.clientId, "client-123");
	assert.equal(attrs.accountId, ACCOUNT);
	assert.equal(attrs.visibility, "private");
	assert.ok(!JSON.stringify(attrs).includes("should-not-be-kept"), "the secret never reaches state");

	assert.equal(api.calls.length, 1);
	const [post] = api.calls;
	assert.equal(post?.url, BASE);
	assert.deepEqual(post?.body, {
		client_name: "Helm",
		redirect_uris: ["http://localhost:8971/oauth/callback"],
		scopes: ["account-settings.read", "ai.read", "ai.write", "offline_access"],
		response_types: ["code"],
		grant_types: ["authorization_code", "refresh_token"],
		token_endpoint_auth_method: "none",
	});
	assert.ok(!("visibility" in (post?.body ?? {})));
});

test("update: no drift means no PATCH", async () => {
	// Same scopes in another order, plus a protocol scope Cloudflare added by itself: not drift.
	const api = mockApi((call) =>
		call.method === "GET"
			? {
					status: 200,
					result: wire({ scopes: ["offline_access", "ai.write", "openid", "ai.read", "account-settings.read"] }),
				}
			: { status: 500 },
	);
	const attrs = await api.run(reconcileClient(ACCOUNT, props, existing));
	assert.equal(attrs.clientId, "client-123");
	assert.deepEqual(
		api.calls.map((c) => `${c.method} ${c.url}`),
		[`GET ${BASE}/client-123`],
	);
});

test("update: drifted redirect URIs and scopes are PATCHed, without visibility", async () => {
	const next: OAuthClientProps = {
		...props,
		redirectUris: ["http://localhost:9999/callback"],
		scopes: ["ai.read"],
	};
	const api = mockApi((call) => {
		if (call.method === "GET") return { status: 200, result: wire() };
		if (call.method === "PATCH")
			return { status: 200, result: wire({ redirect_uris: next.redirectUris, scopes: next.scopes }) };
		return { status: 500 };
	});
	const attrs = await api.run(reconcileClient(ACCOUNT, next, existing));

	assert.deepEqual(attrs.redirectUris, ["http://localhost:9999/callback"]);
	assert.deepEqual(attrs.scopes, ["ai.read"]);
	const patch = api.calls.find((c) => c.method === "PATCH");
	assert.equal(patch?.url, `${BASE}/client-123`);
	assert.deepEqual(patch?.body?.redirect_uris, ["http://localhost:9999/callback"]);
	assert.deepEqual(patch?.body?.scopes, ["ai.read"]);
	assert.equal(patch?.body?.token_endpoint_auth_method, "none");
	assert.ok(!("visibility" in (patch?.body ?? {})));
});

test("update: a requested offline_access missing live is drift and is PATCHed", async () => {
	const api = mockApi((call) => {
		if (call.method === "GET")
			return { status: 200, result: wire({ scopes: ["account-settings.read", "ai.read", "ai.write"] }) };
		if (call.method === "PATCH") return { status: 200, result: wire() };
		return { status: 500 };
	});
	await api.run(reconcileClient(ACCOUNT, props, existing));
	const patch = api.calls.find((c) => c.method === "PATCH");
	assert.ok(patch, "missing offline_access triggers a PATCH");
	assert.deepEqual(patch?.body?.scopes, ["account-settings.read", "ai.read", "ai.write", "offline_access"]);
	assert.deepEqual(patch?.body?.grant_types, ["authorization_code", "refresh_token"]);
});

test("update: a client deleted outside Alchemy is created again", async () => {
	const api = mockApi((call) => {
		if (call.method === "GET") return { status: 404 };
		if (call.method === "POST") return { status: 200, result: wire({ client_id: "client-456" }) };
		return { status: 500 };
	});
	const attrs = await api.run(reconcileClient(ACCOUNT, props, existing));
	assert.equal(attrs.clientId, "client-456");
	assert.deepEqual(
		api.calls.map((c) => c.method),
		["GET", "POST"],
	);
});

test("delete: DELETEs the client; already gone is fine", async () => {
	const gone = mockApi(() => ({ status: 404 }));
	await gone.run(deleteClient(ACCOUNT, "client-123"));
	assert.deepEqual(
		gone.calls.map((c) => `${c.method} ${c.url}`),
		[`DELETE ${BASE}/client-123`],
	);

	const ok = mockApi(() => ({ status: 200, result: { id: "client-123" } }));
	await ok.run(deleteClient(ACCOUNT, "client-123"));
	assert.equal(ok.calls.length, 1);
});

test("delete: other errors still fail", async () => {
	const api = mockApi(() => ({ status: 403 }));
	await assert.rejects(api.run(deleteClient(ACCOUNT, "client-123")));
});
