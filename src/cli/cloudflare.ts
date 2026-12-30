/**
 * `helm cloudflare login|status|account|logout`: the Cloudflare OAuth login Orchestrator's classifier
 * uses for Workers AI instead of an API key (`src/daemon/settings/cloudflare-oauth.ts`).
 *
 * The login is stored in Pi's auth.json (entry `helm-cloudflare-oauth`), next to the API-key
 * credentials Settings edit; Orchestrator reads it there within a minute, no restart needed.
 */

import { spawn } from "node:child_process";
import {
	accountList,
	authorizeUrl,
	CLIENT_ID_ENV,
	type CloudflareAccount,
	type CloudflareOAuthCredential,
	chooseAccount,
	createPkce,
	credentialFromTokens,
	exchangeCode,
	type FetchLike,
	freshCloudflareToken,
	listAccounts,
	listenForCallback,
	loginState,
	oauthSettings,
	readCloudflareOAuth,
	removeCloudflareOAuth,
	revokeToken,
	setCloudflareOAuthAccount,
	storeCloudflareOAuth,
} from "../daemon/settings/cloudflare-oauth.ts";
import { piAuthPath, readPiAuth, readValues } from "../daemon/settings/pi-auth.ts";
import { formatLocalTime } from "../protocol/time.ts";
import { loadConfig } from "../store/config.ts";
import { CliError, type CliIO, cliPaths, printJson } from "./io.ts";

export interface CloudflareCommandOptions {
	json?: boolean;
	/** Account id or name (`--account`). */
	account?: string;
	/** Overrides config and `HELM_CLOUDFLARE_CLIENT_ID` (`--client-id`). */
	clientId?: string;
	/** Print the URL instead of opening a browser (`--no-browser`). */
	noBrowser?: boolean;
	/** How long to wait for the browser, seconds (`--timeout`). Default 300. */
	timeoutSeconds?: number;
	/** Tests: HTTP and the browser. */
	fetch?: FetchLike;
	openBrowser?: (url: string) => Promise<boolean>;
	signal?: AbortSignal;
}

export const CLOUDFLARE_USAGE = "helm cloudflare login|status|account|logout";

/** The command that opens a URL here, or undefined on a headless box (no display: print the URL instead). */
export function browserOpener(
	url: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): [string, string[]] | undefined {
	if (platform !== "darwin" && platform !== "win32" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined;
	return platform === "darwin"
		? ["open", [url]]
		: platform === "win32"
			? ["cmd", ["/c", "start", "", url]]
			: ["xdg-open", [url]];
}

/** Open a URL in the default browser; false when that did not work. */
export function openInBrowser(url: string, platform = process.platform, env = process.env): Promise<boolean> {
	const opener = browserOpener(url, platform, env);
	if (!opener) return Promise.resolve(false);
	const [command, args] = opener;
	return new Promise((resolve) => {
		try {
			const child = spawn(command, args, { stdio: "ignore", detached: true });
			child.once("error", () => resolve(false));
			child.once("spawn", () => {
				child.unref();
				resolve(true);
			});
		} catch {
			resolve(false);
		}
	});
}

export async function cloudflareCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	options: CloudflareCommandOptions,
): Promise<number> {
	switch (action) {
		case "login":
			if (args.length > 0)
				throw new CliError("usage: helm cloudflare login [--account id|name] [--client-id id] [--no-browser]");
			return login(io, options);
		case "status":
		case undefined:
			if (args.length > 0) throw new CliError("usage: helm cloudflare status [--json]");
			return status(io, options);
		case "account":
			if (args.length > 1) throw new CliError("usage: helm cloudflare account [id|name]");
			return account(io, args[0] ?? options.account, options);
		case "logout":
			if (args.length > 0) throw new CliError("usage: helm cloudflare logout");
			return logout(io, options);
		default:
			throw new CliError(`usage: ${CLOUDFLARE_USAGE}`);
	}
}

function authPath(io: CliIO): string {
	return piAuthPath(io.env);
}

function settingsFor(io: CliIO, options: CloudflareCommandOptions) {
	const settings = oauthSettings(loadConfig(cliPaths(io).config).config, io.env);
	if (options.clientId) settings.clientId = options.clientId.trim();
	return settings;
}

async function login(io: CliIO, options: CloudflareCommandOptions): Promise<number> {
	const settings = settingsFor(io, options);
	if (!settings.clientId)
		throw new CliError(
			`no Cloudflare OAuth Client ID: set cloudflare.oauth.clientId in ${cliPaths(io).config}, or ${CLIENT_ID_ENV}, or pass --client-id (docs/guide.md, "Cloudflare login", says how to create the client)`,
		);
	const fetchFn = options.fetch ?? (globalThis.fetch as FetchLike);
	const pkce = createPkce();
	const url = authorizeUrl(settings, pkce);
	const timeoutMs = (options.timeoutSeconds ?? 300) * 1000;
	const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(options.signal ? [options.signal] : [])]);
	const listener = await listenForCallback(settings.redirectUri, pkce.state, signal);
	let code: string;
	try {
		const opened = options.noBrowser ? false : await (options.openBrowser ?? openInBrowser)(url);
		io.stderr(
			opened
				? `Opened your browser to log in to Cloudflare. If it did not open, visit:\n  ${url}\n`
				: `Open this URL in a browser on this machine to log in to Cloudflare:\n  ${url}\n`,
		);
		io.stderr(`Waiting for the redirect to ${settings.redirectUri} …\n`);
		code = await listener.code.catch((error: Error) => {
			if (signal.aborted && !options.signal?.aborted)
				throw new CliError(
					`no answer from the browser within ${Math.round(timeoutMs / 1000)} s; run helm cloudflare login again`,
				);
			throw new CliError(error.message);
		});
	} finally {
		await listener.close();
	}
	let tokens: Awaited<ReturnType<typeof exchangeCode>>;
	try {
		tokens = await exchangeCode(fetchFn, {
			clientId: settings.clientId,
			code,
			verifier: pkce.verifier,
			redirectUri: settings.redirectUri,
		});
	} catch (error) {
		throw new CliError(`Cloudflare did not issue a token: ${(error as Error).message}`);
	}
	let accounts: CloudflareAccount[] = [];
	let accountsError: string | undefined;
	try {
		accounts = await listAccounts(fetchFn, tokens.access);
	} catch (error) {
		accountsError = (error as Error).message;
	}
	const path = authPath(io);
	const previous = readPiAuth(path);
	const preferred =
		readCloudflareOAuth(previous)?.accountId ??
		readValues(previous).cloudflareAccountId ??
		io.env.CLOUDFLARE_ACCOUNT_ID;
	let chosen: CloudflareAccount | undefined;
	try {
		chosen = chooseAccount(accounts, options.account, preferred);
	} catch (error) {
		// The login is still worth keeping; the account can be chosen afterwards.
		accountsError = (error as Error).message;
	}
	const credential = credentialFromTokens(tokens, {
		clientId: settings.clientId,
		scopes: settings.scopes,
		accounts,
		...(chosen ? { account: chosen } : {}),
	});
	await storeCloudflareOAuth(path, credential);
	if (options.json) {
		printJson(io, describe(credential, path));
		return 0;
	}
	io.stdout(`Logged in to Cloudflare; stored in ${path}.\n`);
	if (!tokens.refresh)
		io.stdout(
			"Cloudflare issued no refresh token, so this login lasts until the access token expires (about an hour). Give the OAuth client the Refresh Token grant type, then log in again.\n",
		);
	if (chosen) io.stdout(`Orchestrator's classifier uses account ${chosen.name} (${chosen.id}).\n`);
	else if (accountsError)
		io.stdout(`Could not choose an account: ${accountsError}\nChoose one with: helm cloudflare account <id|name>\n`);
	else if (accounts.length === 0)
		io.stdout(
			"This login sees no accounts (does the client have the Account Settings Read scope?). Choose one with: helm cloudflare account <id>\n",
		);
	else
		io.stdout(`More than one account: ${accountList(accounts)}\nChoose one with: helm cloudflare account <id|name>\n`);
	return 0;
}

function describe(credential: CloudflareOAuthCredential | undefined, path: string) {
	if (!credential) return { loggedIn: false, state: "none", authFile: path };
	return {
		loggedIn: true,
		state: loginState(credential),
		authFile: path,
		clientId: credential.clientId,
		accountId: credential.accountId,
		accountName: credential.accountName,
		accounts: credential.accounts ?? [],
		scopes: credential.scopes,
		expires: new Date(credential.expires).toISOString(),
		refreshable: credential.refresh.length > 0,
		...(credential.loggedInAt ? { loggedInAt: new Date(credential.loggedInAt).toISOString() } : {}),
	};
}

/** One line on how the classifier authenticates to Cloudflare, for `helm cloudflare status` and `helm doctor`. */
export function cloudflareAuthSummary(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
): { mode: "oauth" | "api-key" | "none"; detail: string; ok: boolean } {
	const path = piAuthPath(env);
	let data: ReturnType<typeof readPiAuth>;
	try {
		data = readPiAuth(path);
	} catch (error) {
		return { mode: "none", detail: (error as Error).message, ok: false };
	}
	const oauth = readCloudflareOAuth(data);
	const values = readValues(data);
	const apiKey = Boolean(values.cloudflareApiKey || env.CLOUDFLARE_API_KEY);
	const accountId = values.cloudflareAccountId || env.CLOUDFLARE_ACCOUNT_ID;
	const fallback = apiKey && accountId ? "API key + account id as fallback" : "no API key fallback";
	const state = loginState(oauth, now);
	if (oauth && state === "ready") {
		const expiry = oauth.refresh
			? "refreshes automatically"
			: `expires ${formatLocalTime(new Date(oauth.expires).toISOString())}, no refresh token`;
		return {
			mode: "oauth",
			ok: true,
			detail: `OAuth login, account ${oauth.accountName ? `${oauth.accountName} (${oauth.accountId})` : oauth.accountId}, ${expiry}; ${fallback}`,
		};
	}
	const why =
		state === "no-account"
			? "OAuth login without an account (helm cloudflare account <id|name>)"
			: state === "expired"
				? "OAuth login expired (helm cloudflare login)"
				: undefined;
	if (apiKey && accountId) return { mode: "api-key", ok: true, detail: `API key + account id${why ? `; ${why}` : ""}` };
	return {
		mode: "none",
		ok: false,
		detail: why ?? "no OAuth login (helm cloudflare login) and no API key + account id",
	};
}

async function status(io: CliIO, options: CloudflareCommandOptions): Promise<number> {
	const path = authPath(io);
	const credential = readCloudflareOAuth(readPiAuth(path));
	const summary = cloudflareAuthSummary(io.env);
	if (options.json) {
		printJson(io, { ...describe(credential, path), mode: summary.mode, detail: summary.detail });
		return 0;
	}
	io.stdout(`Workers AI classifier auth: ${summary.detail}\n`);
	if (credential) {
		io.stdout(`  client ${credential.clientId}, scopes ${credential.scopes.join(" ") || "?"}\n`);
		io.stdout(
			`  access token expires ${formatLocalTime(new Date(credential.expires).toISOString())}${credential.refresh ? " (refreshable)" : ""}\n`,
		);
		if ((credential.accounts ?? []).length > 1) io.stdout(`  accounts: ${accountList(credential.accounts ?? [])}\n`);
	}
	io.stdout(`  stored in ${path}\n`);
	return 0;
}

async function account(io: CliIO, wanted: string | undefined, options: CloudflareCommandOptions): Promise<number> {
	const path = authPath(io);
	const fetchFn = options.fetch ?? (globalThis.fetch as FetchLike);
	const credential = readCloudflareOAuth(readPiAuth(path));
	if (!credential) throw new CliError("not logged in to Cloudflare: run helm cloudflare login");
	// A fresh list, through a token refreshed if needed.
	let token = credential.access;
	if (credential.accountId) {
		try {
			token = (await freshCloudflareToken(path, { fetch: fetchFn }))?.token ?? token;
		} catch (error) {
			throw new CliError(`${(error as Error).message}; run helm cloudflare login`);
		}
	}
	let accounts = credential.accounts ?? [];
	try {
		accounts = await listAccounts(fetchFn, token);
	} catch (error) {
		if (accounts.length === 0) throw new CliError((error as Error).message);
	}
	if (!wanted) {
		if (options.json) printJson(io, { accounts, accountId: credential.accountId });
		else for (const a of accounts) io.stdout(`${a.id === credential.accountId ? "*" : " "} ${a.id}  ${a.name}\n`);
		return 0;
	}
	let chosen: CloudflareAccount | undefined;
	try {
		chosen = chooseAccount(accounts, wanted);
	} catch (error) {
		throw new CliError((error as Error).message);
	}
	if (!chosen) throw new CliError(`no account "${wanted}"`);
	const next = await setCloudflareOAuthAccount(path, chosen);
	if (options.json) printJson(io, describe(next, path));
	else io.stdout(`Orchestrator's classifier uses account ${chosen.name} (${chosen.id}).\n`);
	return 0;
}

async function logout(io: CliIO, options: CloudflareCommandOptions): Promise<number> {
	const path = authPath(io);
	const removed = await removeCloudflareOAuth(path);
	let revoked = false;
	if (removed) {
		const fetchFn = options.fetch ?? (globalThis.fetch as FetchLike);
		const token = removed.refresh || removed.access;
		revoked = await revokeToken(fetchFn, { clientId: removed.clientId, token });
	}
	if (options.json) printJson(io, { loggedOut: removed !== undefined, revoked });
	else if (!removed) io.stdout("Not logged in to Cloudflare.\n");
	else
		io.stdout(
			`Logged out of Cloudflare${revoked ? " (token revoked)" : " (Cloudflare did not confirm the revocation; remove the grant in the dashboard if needed)"}.\n`,
		);
	return 0;
}
