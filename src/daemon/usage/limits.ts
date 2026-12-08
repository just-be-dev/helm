/**
 * `usage.limits`: how much of each Claude subscription's allowance is left.
 *
 * Every profile's auth.json is searched for Claude subscription logins (an `oauth` credential of
 * the `anthropic` provider, or any `oauth` credential holding a Claude OAuth token, such as
 * `pi-sub-anthropic`). For each, helmd asks Anthropic's OAuth usage endpoint, the one Claude
 * Code's `/usage` reads:
 *
 *     GET https://api.anthropic.com/api/oauth/usage
 *     Authorization: Bearer <access token>
 *     anthropic-beta: oauth-2025-04-20
 *
 * It answers `five_hour`, `seven_day`, `seven_day_opus`, … objects (`null` when not active) with
 * `utilization` (percent used, 0–100) and `resets_at` (ISO), plus `extra_usage`. The endpoint is
 * undocumented: parsing is lenient and anything unexpected shows as an error, not a crash. The
 * call is read-only and costs no usage. helmd never refreshes a token itself (that rotates the
 * refresh token under Pi); an expired one is reported as such. Answers are cached briefly.
 */

import { readFileSync } from "node:fs";
import { isNetworkError } from "../../protocol/network.ts";
import type { SubscriptionLimits, SubscriptionWindow, UsageLimitsResult } from "../../protocol/usage.ts";
import type { HelmPaths } from "../../store/paths.ts";
import { profileAuthPath, readProfiles } from "../../store/profiles.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_USAGE_BETA = "oauth-2025-04-20";
const CACHE_MS = 60_000;
const TIMEOUT_MS = 10_000;

/** Known windows, in display order. Others with a `utilization` are shown under their own id. */
const WINDOW_LABELS: Record<string, string> = {
	five_hour: "5-hour",
	seven_day: "weekly",
	seven_day_opus: "weekly (Opus)",
	seven_day_sonnet: "weekly (Sonnet)",
	seven_day_oauth_apps: "weekly (apps)",
	seven_day_cowork: "weekly (Cowork)",
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** A Claude subscription login found in an auth.json (the token stays in helmd). */
export interface ClaudeLogin {
	profileId: string;
	profileName?: string;
	provider: string;
	account?: string;
	access: string;
	expires?: number;
}

/** Claude subscription logins in auth.json data. Pure. */
export function claudeLogins(data: unknown, profileId: string, profileName?: string): ClaudeLogin[] {
	const out: ClaudeLogin[] = [];
	for (const [provider, raw] of Object.entries(obj(data) ?? {})) {
		const e = obj(raw);
		if (e?.type !== "oauth" || typeof e.access !== "string" || !e.access) continue;
		if (provider !== "anthropic" && !e.access.startsWith("sk-ant-oat")) continue;
		const login: ClaudeLogin = { profileId, provider, access: e.access };
		if (profileName !== undefined) login.profileName = profileName;
		if (typeof e.email === "string" && e.email) login.account = e.email;
		const expires = finite(e.expires);
		if (expires !== undefined) login.expires = expires;
		out.push(login);
	}
	return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

/** The windows and extra usage of an `/api/oauth/usage` answer. Pure; throws on a non-object. */
export function parseClaudeUsage(body: unknown): Pick<SubscriptionLimits, "windows" | "extraUsage"> {
	const data = obj(body);
	if (!data) throw new Error("unexpected answer (not a JSON object)");
	const windows: SubscriptionWindow[] = [];
	const known = Object.keys(WINDOW_LABELS);
	const ids = [...known, ...Object.keys(data).filter((k) => !known.includes(k) && k !== "extra_usage")];
	for (const id of ids) {
		const w = obj(data[id]);
		const utilization = finite(w?.utilization);
		if (!w || utilization === undefined) continue;
		const window: SubscriptionWindow = {
			id,
			label: WINDOW_LABELS[id] ?? id.replace(/_/g, " "),
			utilization: Math.max(0, Math.min(100, utilization)),
		};
		// "2026-11-29T22:59:59.727870+00:00" → "2026-11-29T22:59:59.727Z" (what helmd's timestamps look like).
		if (typeof w.resets_at === "string" && !Number.isNaN(Date.parse(w.resets_at)))
			window.resetsAt = new Date(w.resets_at).toISOString();
		windows.push(window);
	}
	const result: Pick<SubscriptionLimits, "windows" | "extraUsage"> = { windows };
	const extra = obj(data.extra_usage);
	if (extra?.is_enabled === true) {
		const scale = 10 ** (finite(extra.decimal_places) ?? 2);
		result.extraUsage = {
			usedUsd: (finite(extra.used_credits) ?? 0) / scale,
			limitUsd: (finite(extra.monthly_limit) ?? 0) / scale,
			utilization: finite(extra.utilization) ?? 0,
		};
	}
	return result;
}

export type FetchLike = (
	url: string,
	init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
}>;

export interface LimitsOptions {
	env?: NodeJS.ProcessEnv;
	/** HTTP (tests). Default: global `fetch`. */
	fetch?: FetchLike;
	now?: () => number;
	/** A request failed on a network error (helmd's monitor checks the network). */
	onNetworkError?: (error: unknown) => void;
}

/** Fetches and caches limits per login. */
export class SubscriptionLimitsReader {
	private readonly paths: HelmPaths;
	private readonly env: NodeJS.ProcessEnv;
	private readonly fetch: FetchLike;
	private readonly now: () => number;
	private readonly onNetworkError: ((error: unknown) => void) | undefined;
	/** By profile and provider; keeps the answer of the same token only. */
	private readonly cache = new Map<string, { access: string; at: number; limits: SubscriptionLimits }>();

	constructor(paths: HelmPaths, options: LimitsOptions = {}) {
		this.paths = paths;
		this.env = options.env ?? process.env;
		// SAFETY: global fetch accepts (string, { headers, signal }) and its Response has ok, status and json(),
		// a superset of FetchLike.
		this.fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
		this.now = options.now ?? Date.now;
		this.onNetworkError = options.onNetworkError;
	}

	/** Every Claude subscription login of every profile. */
	logins(): ClaudeLogin[] {
		const out: ClaudeLogin[] = [];
		const seen = new Set<string>();
		for (const profile of readProfiles(this.paths).profiles) {
			const path = profileAuthPath(this.paths, profile.id, this.env);
			let data: unknown;
			try {
				data = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
			} catch {
				continue;
			}
			for (const login of claudeLogins(data, profile.id, profile.name)) {
				// One login copied into two profiles is one allowance: report it once.
				if (seen.has(login.access)) continue;
				seen.add(login.access);
				out.push(login);
			}
		}
		return out;
	}

	async read(options: { refresh?: boolean } = {}): Promise<UsageLimitsResult> {
		const logins = this.logins();
		const live = new Set(logins.map((l) => `${l.profileId}|${l.provider}`));
		for (const key of this.cache.keys()) if (!live.has(key)) this.cache.delete(key);
		return { logins: await Promise.all(logins.map((l) => this.one(l, options.refresh === true))) };
	}

	private async one(login: ClaudeLogin, refresh: boolean): Promise<SubscriptionLimits> {
		const key = `${login.profileId}|${login.provider}`;
		const now = this.now();
		const cached = this.cache.get(key);
		if (!refresh && cached && cached.access === login.access && now - cached.at < CACHE_MS) return cached.limits;
		const limits: SubscriptionLimits = {
			profileId: login.profileId,
			provider: login.provider,
			service: "claude",
			status: "ok",
			windows: [],
			fetchedAt: new Date(now).toISOString(),
		};
		if (login.profileName !== undefined) limits.profileName = login.profileName;
		if (login.account !== undefined) limits.account = login.account;
		if (login.expires !== undefined && login.expires <= now) {
			limits.status = "expired";
			return limits;
		}
		try {
			const res = await this.fetch(CLAUDE_USAGE_URL, {
				headers: {
					authorization: `Bearer ${login.access}`,
					"anthropic-beta": CLAUDE_USAGE_BETA,
					accept: "application/json",
				},
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (res.status === 401) {
				limits.status = "expired";
			} else if (!res.ok) {
				limits.status = "error";
				limits.error = `HTTP ${res.status} from ${CLAUDE_USAGE_URL}`;
			} else {
				Object.assign(limits, parseClaudeUsage(await res.json()));
			}
		} catch (error) {
			// Offline: the last numbers (their `fetchedAt` says how old) rather than an error, when
			// there are some; the next read fetches again (errors are not cached).
			if (isNetworkError(error)) {
				this.onNetworkError?.(error);
				if (cached) return cached.limits;
			}
			limits.status = "error";
			// Never include the request (it holds the token); the message of a network error does not.
			limits.error = error instanceof Error ? error.message : String(error);
		}
		if (limits.status !== "error") this.cache.set(key, { access: login.access, at: now, limits });
		return limits;
	}
}
