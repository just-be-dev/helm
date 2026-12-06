/**
 * `helm cloudflare login|status|account|logout` end to end: the browser is a function that
 * follows the authorize URL's redirect itself, and Cloudflare is a fake `fetch`. Temp HELM_HOME
 * and Pi agent dir only.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { cloudflareAuthSummary, cloudflareCommand } from "../../src/cli/cloudflare.ts";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { CLOUDFLARE_OAUTH_ENTRY, type FetchLike, TOKEN_URL } from "../../src/daemon/settings/cloudflare-oauth.ts";
import { freePort, tempHome } from "../helpers.ts";

/** The redirect URL, on a port free for this run (set in `before`). */
let REDIRECT = "";

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	return { env, out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), readStdin: async () => "" };
}

/** Fake Cloudflare: token endpoint, /accounts with `accounts`, revoke. */
function cloudflare(accounts: Array<{ id: string; name: string }>): FetchLike & { forms: URLSearchParams[] } {
	const forms: URLSearchParams[] = [];
	const fn = (async (url: string, init?: RequestInit) => {
		if (typeof init?.body === "string") forms.push(new URLSearchParams(init.body));
		const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
		if (url === TOKEN_URL)
			return json({ access_token: "access-FAKE", refresh_token: "refresh-FAKE", expires_in: 3600 });
		if (url.startsWith("https://api.cloudflare.com/client/v4/accounts"))
			return json({ success: true, result: accounts, result_info: { total_pages: 1 } });
		if (url.endsWith("/oauth2/revoke")) return new Response("", { status: 200 });
		return json({}, 404);
	}) as FetchLike & { forms: URLSearchParams[] };
	fn.forms = forms;
	return fn;
}

/** A browser that approves at once: requests the redirect with the URL's state and a code. */
async function approve(url: string): Promise<boolean> {
	const u = new URL(url);
	const redirect = u.searchParams.get("redirect_uri")!;
	setTimeout(() => void fetch(`${redirect}?code=code-FAKE&state=${u.searchParams.get("state")}`), 10);
	return true;
}

describe("helm cloudflare", () => {
	before(async () => {
		REDIRECT = `http://127.0.0.1:${await freePort()}/oauth/callback`;
	});
	let dir: { home: string; cleanup: () => void };
	let env: NodeJS.ProcessEnv;
	let authFile: string;
	beforeEach(() => {
		dir = tempHome("helm-cfcli-");
		const agent = join(dir.home, "pi-agent");
		mkdirSync(agent, { recursive: true });
		authFile = join(agent, "auth.json");
		env = { HELM_HOME: join(dir.home, "helm"), PI_CODING_AGENT_DIR: agent };
		mkdirSync(env.HELM_HOME!, { recursive: true });
		writeFileSync(
			join(env.HELM_HOME!, "config.json"),
			JSON.stringify({ cloudflare: { oauth: { clientId: "client-FAKE", redirectUri: REDIRECT } } }),
		);
	});
	afterEach(() => dir.cleanup());

	it("logs in, picks the only account, and reports OAuth as the classifier's auth", async () => {
		const fetch = cloudflare([{ id: "acc1", name: "Mine" }]);
		const io = captureIO(env);
		assert.equal(await cloudflareCommand(io, "login", [], { fetch, openBrowser: approve, timeoutSeconds: 10 }), 0);
		assert.match(io.out.join(""), /uses account Mine \(acc1\)/u);
		const exchange = fetch.forms[0]!;
		assert.equal(exchange.get("grant_type"), "authorization_code");
		assert.equal(exchange.get("code"), "code-FAKE");
		assert.equal(exchange.get("client_id"), "client-FAKE");
		assert.equal(exchange.get("redirect_uri"), REDIRECT);
		assert.equal(exchange.get("code_verifier")?.length, 43);
		const entry = JSON.parse(readFileSync(authFile, "utf8"))[CLOUDFLARE_OAUTH_ENTRY];
		assert.equal(entry.accountId, "acc1");
		assert.equal(entry.refresh, "refresh-FAKE");

		const summary = cloudflareAuthSummary(env);
		assert.equal(summary.mode, "oauth");
		assert.match(summary.detail, /Mine \(acc1\), refreshes automatically; no API key fallback/u);

		const status = captureIO(env);
		await runCli(["cloudflare", "status", "--json"], status);
		const json = JSON.parse(status.out.join(""));
		assert.equal(json.mode, "oauth");
		assert.equal(json.accountId, "acc1");
		assert.equal(JSON.stringify(json).includes("access-FAKE"), false, "never prints tokens");
	});

	it("with several accounts, leaves the choice to helm cloudflare account", async () => {
		const accounts = [
			{ id: "acc1", name: "Alpha" },
			{ id: "acc2", name: "Beta" },
		];
		const io = captureIO(env);
		await cloudflareCommand(io, "login", [], { fetch: cloudflare(accounts), openBrowser: approve, timeoutSeconds: 10 });
		assert.match(io.out.join(""), /More than one account: Alpha \(acc1\), Beta \(acc2\)/u);
		assert.equal(cloudflareAuthSummary(env).mode, "none");
		assert.match(cloudflareAuthSummary(env).detail, /without an account/u);

		const pick = captureIO(env);
		await cloudflareCommand(pick, "account", ["beta"], { fetch: cloudflare(accounts) });
		assert.match(pick.out.join(""), /uses account Beta \(acc2\)/u);
		assert.equal(cloudflareAuthSummary(env).mode, "oauth");
	});

	it("--account picks at login; logout revokes and removes only the login", async () => {
		writeFileSync(
			authFile,
			JSON.stringify({
				"cloudflare-workers-ai": { type: "api_key", key: "cf-FAKE", env: { CLOUDFLARE_ACCOUNT_ID: "x" } },
			}),
		);
		const accounts = [
			{ id: "acc1", name: "Alpha" },
			{ id: "acc2", name: "Beta" },
		];
		const fetch = cloudflare(accounts);
		await cloudflareCommand(captureIO(env), "login", [], {
			fetch,
			openBrowser: approve,
			account: "acc2",
			timeoutSeconds: 10,
		});
		assert.match(cloudflareAuthSummary(env).detail, /acc2.*API key \+ account id as fallback/u);
		const io = captureIO(env);
		await cloudflareCommand(io, "logout", [], { fetch });
		assert.match(io.out.join(""), /token revoked/u);
		assert.equal(fetch.forms.at(-1)?.get("token"), "refresh-FAKE");
		const data = JSON.parse(readFileSync(authFile, "utf8"));
		assert.equal(data[CLOUDFLARE_OAUTH_ENTRY], undefined);
		assert.equal(data["cloudflare-workers-ai"].key, "cf-FAKE");
		assert.equal(cloudflareAuthSummary(env).mode, "api-key");
	});

	it("explains a missing Client ID, and rejects unknown options", async () => {
		writeFileSync(join(env.HELM_HOME!, "config.json"), "{}");
		await assert.rejects(
			cloudflareCommand(captureIO(env), "login", [], { openBrowser: approve }),
			/no Cloudflare OAuth Client ID: set cloudflare\.oauth\.clientId/u,
		);
		await assert.rejects(runCli(["cloudflare", "login", "--all"], captureIO(env)), /does not take --all/u);
	});
});
