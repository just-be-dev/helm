/**
 * Pi's `auth.json`, as far as the classifier credentials go: where it is, how to change it without
 * racing a running Pi, and the mapping between Settings fields and Pi's credential entries.
 *
 * Mapping (Pi's docs/providers.md, "Provider Specific Config"; the same shape `/login` writes):
 *
 * - `cloudflare-workers-ai`: `{ type: "api_key", key: <API key>, env: { CLOUDFLARE_ACCOUNT_ID } }`.
 * - `cloudflare-ai-gateway` (only while a gateway id is set): `{ type: "api_key", key: <gateway
 *   token, else the Cloudflare API key>, env: { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_GATEWAY_ID } }`.
 *   Pi's gateway provider sends that key as `cf-aig-authorization` and Dispatch's classifier reads
 *   the gateway id and that header from it (see `src/extension/dispatch/classifier.ts`). Without a
 *   separate token the Cloudflare API key authenticates to the gateway, as with Pi's own gateway
 *   provider. A gateway key equal to the API key therefore reads back as "no separate token".
 * - `openrouter`, `typesafe`: `{ type: "api_key", key }`. An OAuth `openrouter` credential
 *   (`/login openrouter`) is left alone: Settings refuses to overwrite or clear it.
 *
 * - `helm-cloudflare-oauth`: Helm's Cloudflare OAuth login (`cloudflare-oauth.ts`), a Pi-valid
 *   `oauth` entry. Settings never write it; a usable one makes Workers AI "ready" (source "oauth").
 *
 * Other fields of an entry (more `env` values, other providers) are kept as they are.
 *
 * Locking: Pi locks `auth.json` with proper-lockfile, a `<realpath>.lock` directory whose mtime a
 * holder refreshes; a lock older than 30 s is stale. helmd takes the same lock (mkdir) around its
 * read-modify-write, so a Pi refreshing an OAuth token at the same moment cannot lose either write.
 * The file is replaced atomically, mode 0600, at its real path (a symlinked auth.json stays a link).
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseModelRef } from "../../protocol/config.ts";
import { ErrorCode, HelmError, invalidParams } from "../../protocol/errors.ts";
import {
	type ClassifierCandidateStatus,
	CREDENTIAL_FIELD_NAMES,
	CREDENTIAL_FIELDS,
	type CredentialField,
	type CredentialStatus,
	credentialValueProblem,
	isCredentialField,
} from "../../protocol/settings.ts";
import { piAgentDir } from "../../store/charters.ts";
import { writeFileAtomic } from "../../store/fs.ts";

export const WORKERS_AI = "cloudflare-workers-ai";
export const AI_GATEWAY = "cloudflare-ai-gateway";
export const OPENROUTER = "openrouter";
export const TYPESAFE = "typesafe";
/** Helm's Cloudflare OAuth login (`cloudflare-oauth.ts`); no Pi provider has this id. */
export const CLOUDFLARE_OAUTH_ENTRY = "helm-cloudflare-oauth";

const ACCOUNT_ENV = "CLOUDFLARE_ACCOUNT_ID";
const GATEWAY_ENV = "CLOUDFLARE_GATEWAY_ID";

export { piAgentDir };

export function piAuthPath(env: NodeJS.ProcessEnv): string {
	return join(piAgentDir(env), "auth.json");
}

/** One entry of auth.json. Unknown shapes are kept untouched. */
export interface PiCredential {
	type?: string;
	key?: string;
	env?: Record<string, string>;
	[other: string]: unknown;
}

export type PiAuthData = Record<string, PiCredential>;

/** The classifier credential values in auth.json. Internal to helmd: never sent to a client. */
export type CredentialValues = Partial<Record<CredentialField, string>>;

function apiKeyEntry(data: PiAuthData, provider: string): PiCredential | undefined {
	const entry = data[provider];
	return entry && typeof entry === "object" && entry.type === "api_key" ? entry : undefined;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Read the Settings fields out of auth.json data. Pure. */
export function readValues(data: PiAuthData): CredentialValues {
	const out: CredentialValues = {};
	const workers = apiKeyEntry(data, WORKERS_AI);
	const gateway = apiKeyEntry(data, AI_GATEWAY);
	const put = (field: CredentialField, value: unknown): void => {
		const v = str(value);
		if (v !== undefined) out[field] = v;
	};
	put("cloudflareApiKey", workers?.key);
	put("cloudflareAccountId", workers?.env?.[ACCOUNT_ENV] ?? gateway?.env?.[ACCOUNT_ENV]);
	put("cloudflareGatewayId", gateway?.env?.[GATEWAY_ENV]);
	if (gateway?.env?.[GATEWAY_ENV] && gateway.key !== workers?.key) put("cloudflareGatewayToken", gateway.key);
	put("openrouterApiKey", apiKeyEntry(data, OPENROUTER)?.key);
	put("typesafeApiKey", apiKeyEntry(data, TYPESAFE)?.key);
	return out;
}

/** Check and normalize `settings.setCredentials` params. Throws `InvalidParams` (never echoing values). */
export function validateChange(params: unknown): { set: CredentialValues; clear: CredentialField[] } {
	if (params === null || typeof params !== "object" || Array.isArray(params))
		throw invalidParams("settings.setCredentials needs an object");
	const { set: rawSet, clear: rawClear, ...rest } = params as Record<string, unknown>;
	const extra = Object.keys(rest);
	if (extra.length > 0) throw invalidParams(`unknown parameter ${extra[0]}`);
	const set: CredentialValues = {};
	if (rawSet !== undefined) {
		if (rawSet === null || typeof rawSet !== "object" || Array.isArray(rawSet))
			throw invalidParams("set must be an object of field: value");
		for (const [field, value] of Object.entries(rawSet)) {
			if (!isCredentialField(field)) throw invalidParams(`unknown credential field ${JSON.stringify(field)}`);
			if (typeof value !== "string") throw invalidParams(`${CREDENTIAL_FIELDS[field].label} must be a string`);
			const trimmed = value.trim();
			const problem = credentialValueProblem(field, trimmed);
			if (problem) throw invalidParams(problem);
			set[field] = trimmed;
		}
	}
	const clear: CredentialField[] = [];
	if (rawClear !== undefined) {
		if (!Array.isArray(rawClear)) throw invalidParams("clear must be an array of field names");
		for (const field of rawClear) {
			if (!isCredentialField(field)) throw invalidParams(`unknown credential field ${JSON.stringify(field)}`);
			if (field in set) throw invalidParams(`${CREDENTIAL_FIELDS[field].label} is both set and cleared`);
			if (!clear.includes(field)) clear.push(field);
		}
	}
	return { set, clear };
}

const CLOUDFLARE_FIELDS: readonly CredentialField[] = [
	"cloudflareApiKey",
	"cloudflareAccountId",
	"cloudflareGatewayId",
	"cloudflareGatewayToken",
];

function withEnv(entry: PiCredential, name: string, value: string | undefined): void {
	const env = { ...(entry.env ?? {}) };
	if (value === undefined) delete env[name];
	else env[name] = value;
	if (Object.keys(env).length > 0) entry.env = env;
	else delete entry.env;
}

function withKey(entry: PiCredential, key: string | undefined): void {
	if (key === undefined) delete entry.key;
	else entry.key = key;
}

/** An editable copy of an API-key entry, or a fresh one. */
function editable(data: PiAuthData, provider: string): PiCredential {
	const entry = apiKeyEntry(data, provider);
	return entry ? structuredClone(entry) : { type: "api_key" };
}

/** Put the entry back, or remove it when it no longer holds anything. */
function store(out: PiAuthData, provider: string, entry: PiCredential): void {
	const { type: _type, ...rest } = entry;
	if (Object.keys(rest).length === 0) delete out[provider];
	else out[provider] = entry;
}

/**
 * Apply a change to auth.json data and return the new data plus the fields whose stored value
 * changed. Pure. Throws `InvalidState` for an OAuth `openrouter` credential and `InvalidParams` for
 * a gateway token without a gateway id.
 */
export function applyChange(
	data: PiAuthData,
	change: { set: CredentialValues; clear: CredentialField[] },
): { data: PiAuthData; changed: CredentialField[] } {
	const before = readValues(data);
	const next: CredentialValues = { ...before, ...change.set };
	for (const field of change.clear) delete next[field];
	if (change.clear.includes("cloudflareGatewayId") && !("cloudflareGatewayToken" in change.set))
		delete next.cloudflareGatewayToken;
	if (next.cloudflareGatewayToken !== undefined && next.cloudflareGatewayId === undefined)
		throw invalidParams("set the AI Gateway ID before a gateway token");

	const touches = (field: CredentialField): boolean => field in change.set || change.clear.includes(field);
	const openrouter = data[OPENROUTER];
	if (touches("openrouterApiKey") && openrouter && openrouter.type !== "api_key")
		throw new HelmError(
			ErrorCode.InvalidState,
			"OpenRouter is signed in through /login; run `pi auth logout openrouter` first to use an API key instead",
		);

	const out: PiAuthData = { ...data };
	if (CLOUDFLARE_FIELDS.some(touches)) {
		const workers = editable(data, WORKERS_AI);
		withKey(workers, next.cloudflareApiKey);
		withEnv(workers, ACCOUNT_ENV, next.cloudflareAccountId);
		store(out, WORKERS_AI, workers);
		if (next.cloudflareGatewayId !== undefined) {
			const gateway = editable(data, AI_GATEWAY);
			withKey(gateway, next.cloudflareGatewayToken ?? next.cloudflareApiKey);
			withEnv(gateway, ACCOUNT_ENV, next.cloudflareAccountId);
			withEnv(gateway, GATEWAY_ENV, next.cloudflareGatewayId);
			out[AI_GATEWAY] = gateway;
		} else if (apiKeyEntry(data, AI_GATEWAY)) {
			delete out[AI_GATEWAY];
		}
	}
	if (touches("openrouterApiKey")) {
		const entry = editable(data, OPENROUTER);
		withKey(entry, next.openrouterApiKey);
		store(out, OPENROUTER, entry);
	}
	if (touches("typesafeApiKey")) {
		const entry = editable(data, TYPESAFE);
		withKey(entry, next.typesafeApiKey);
		store(out, TYPESAFE, entry);
	}

	const after = readValues(out);
	const changed = CREDENTIAL_FIELD_NAMES.filter((f) => before[f] !== after[f]);
	return { data: out, changed };
}

/** What the app may see: set/unset flags, non-secret values, and environment flags. Pure. */
export function credentialStatuses(data: PiAuthData, env: NodeJS.ProcessEnv): CredentialStatus[] {
	const values = readValues(data);
	const openrouterOauth = data[OPENROUTER] !== undefined && data[OPENROUTER]?.type !== "api_key";
	return CREDENTIAL_FIELD_NAMES.map((field) => {
		const spec = CREDENTIAL_FIELDS[field];
		const value = values[field];
		const status: CredentialStatus = {
			field,
			label: spec.label,
			env: spec.env,
			secret: spec.secret,
			stored: value !== undefined,
			environment: Boolean(env[spec.env]),
		};
		if (value !== undefined && !spec.secret) status.value = value;
		if (field === "openrouterApiKey" && openrouterOauth) {
			status.stored = true;
			status.storedKind = "oauth";
		}
		return status;
	});
}

/** A Cloudflare OAuth login with an account, refreshable or not yet expired. Pure. */
function oauthLoginUsable(data: PiAuthData, now = Date.now()): boolean {
	const entry = data[CLOUDFLARE_OAUTH_ENTRY];
	if (entry?.type !== "oauth" || typeof entry.access !== "string" || !str(entry.accountId)) return false;
	return str(entry.refresh) !== undefined || (typeof entry.expires === "number" && entry.expires > now);
}

/** Each classifier candidate's credential state, as helmd sees it (stored, or helmd's environment). Pure. */
export function classifierStatuses(
	candidates: readonly string[],
	data: PiAuthData,
	env: NodeJS.ProcessEnv,
): ClassifierCandidateStatus[] {
	const values = readValues(data);
	const has = (field: CredentialField): "settings" | "environment" | undefined =>
		values[field] !== undefined ? "settings" : env[CREDENTIAL_FIELDS[field].env] ? "environment" : undefined;
	return candidates.map((model) => {
		const ref = parseModelRef(model);
		if (!ref) return { model, status: "invalid" };
		const base = { model, provider: ref.provider };
		let fields: CredentialField[];
		if (ref.provider === WORKERS_AI) {
			if (oauthLoginUsable(data)) return { ...base, status: "ready", source: "oauth" };
			fields = ["cloudflareApiKey", "cloudflareAccountId"];
		} else if (ref.provider === OPENROUTER) {
			if (data[OPENROUTER] !== undefined && data[OPENROUTER]?.type !== "api_key")
				return { ...base, status: "ready", source: "login" };
			fields = ["openrouterApiKey"];
		} else if (ref.provider === TYPESAFE) fields = ["typesafeApiKey"];
		else return { ...base, status: "unchecked" };
		const sources = fields.map(has);
		const missing = fields.filter((_, i) => sources[i] === undefined).map((f) => CREDENTIAL_FIELDS[f].label);
		if (missing.length > 0) return { ...base, status: "no-credentials", missing };
		return { ...base, status: "ready", source: sources.includes("settings") ? "settings" : "environment" };
	});
}

// ---------------------------------------------------------------- the file

/** Read auth.json; `{}` when it does not exist. Throws `InvalidState` when it is not a JSON object. */
export function readPiAuth(path: string): PiAuthData {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new HelmError(ErrorCode.InvalidState, `cannot read ${path}: ${(error as NodeJS.ErrnoException).code}`);
	}
	return parsePiAuth(text, path);
}

function parsePiAuth(text: string, path: string): PiAuthData {
	let parsed: unknown;
	try {
		parsed = text.trim() ? JSON.parse(text.replace(/^\uFEFF/u, "")) : {};
	} catch {
		// Never echo the content: it holds secrets.
		throw new HelmError(ErrorCode.InvalidState, `${path} is not valid JSON; fix or move it, then try again`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
		throw new HelmError(ErrorCode.InvalidState, `${path} is not a JSON object; fix or move it, then try again`);
	// SAFETY: a JSON object; entries are only read through the type guards above.
	return parsed as PiAuthData;
}

export interface LockOptions {
	/** Give up after this long. Default 5 s. */
	timeoutMs?: number;
	/** A lock directory older than this is stale (Pi's holder refreshes it every 15 s). Default 30 s. */
	staleMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read-modify-write auth.json under Pi's lock. `update` gets the current data and returns the new
 * data, or `undefined` to leave the file alone. Creates the directory (0700) and the file (0600)
 * when missing, as Pi does. `update` may be async (an OAuth refresh runs under the lock, as Pi's
 * does); keep it well under `staleMs`.
 */
export async function updatePiAuth<T>(
	path: string,
	update: (data: PiAuthData) => { data?: PiAuthData; result: T } | Promise<{ data?: PiAuthData; result: T }>,
	options: LockOptions = {},
): Promise<T> {
	const dir = join(path, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!existsSync(path)) {
		try {
			writeFileSync(path, "{}", { flag: "wx", mode: 0o600 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	const real = realpathSync(path);
	const lock = `${real}.lock`;
	const timeoutMs = options.timeoutMs ?? 5000;
	const staleMs = options.staleMs ?? 30_000;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > staleMs) {
					rmdirSync(lock);
					continue;
				}
			} catch {
				continue; // released meanwhile
			}
			if (Date.now() >= deadline)
				throw new HelmError(ErrorCode.Unavailable, `${real} is locked by another Pi process; try again`);
			await sleep(25);
		}
	}
	try {
		const current = parsePiAuth(readFileSync(real, "utf8"), real);
		const { data, result } = await update(current);
		if (data !== undefined) writeFileAtomic(real, JSON.stringify(data, null, 2), { mode: 0o600 });
		return result;
	} finally {
		try {
			rmdirSync(lock);
		} catch {
			// already gone
		}
	}
}
