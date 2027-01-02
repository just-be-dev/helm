/**
 * `usage.limits`: how much of each subscription's allowance is left (Claude and ChatGPT).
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
 * call is read-only and costs no usage. A token past its time is renewed through Pi first
 * (`renew.ts`), when a read is due. Until that worked the last good numbers are answered, with why;
 * "sign in again" only when the login was refused. When a request goes out at all is decided in
 * `gate.ts`, once per login: who needs the numbers, waits after a 429 or an error, restarts.
 *
 * ChatGPT Plus/Pro logins (Pi's `openai-codex` provider: an `oauth` credential with an
 * `accountId`) are read from the endpoint Codex CLI's `/status` reads (`codex-rs/backend-client`,
 * `rate_limit_status_url`):
 *
 *     GET https://chatgpt.com/backend-api/wham/usage
 *     Authorization: Bearer <access token>
 *     chatgpt-account-id: <accountId>
 *
 * It answers `rate_limit.primary_window` / `secondary_window` (`used_percent`,
 * `limit_window_seconds`, `reset_at` in epoch seconds; `null` when not active) and
 * `additional_rate_limits[]` (`limit_name`, `rate_limit`). Also read-only and free.
 */

import { readFileSync, realpathSync } from "node:fs";
import { isNetworkError } from "../../protocol/network.ts";
import {
	type ExtraUsage,
	LIMITS_LAPSED_TEXT,
	limitsWaitingText,
	type SubscriptionLimits,
	type SubscriptionWindow,
	serviceName,
	type UsageLimitsResult,
} from "../../protocol/usage.ts";
import { profileAuthPath, readProfiles } from "../../store/profiles.ts";
import type { HelmPaths } from "../../store/paths.ts";
import { CLAUDE_ACCOUNT_PROVIDER, CLAUDE_PROVIDER, neutralProvider } from "../../protocol/provider-map.ts";
import { type GateLogin, type GateOptions, LimitsGate, type Numbers, type Outcome } from "./gate.ts";
import type { RenewLogin } from "./renew.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_USAGE_BETA = "oauth-2025-04-20";
export const CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const TIMEOUT_MS = 10_000;
/** How long a caller waits for a login to be renewed before it gets the last numbers. The renewal goes on. */
const RENEW_ANSWER_MS = 15_000;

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

/** A subscription login found in an auth.json (the token stays in helmd). */
export interface SubscriptionLogin {
	profileId: string;
	profileName?: string;
	provider: string;
	service: SubscriptionLimits["service"];
	account?: string;
	access: string;
	/** ChatGPT's account id (`chatgpt-account-id`). */
	accountId?: string;
	expires?: number;
	/** The same login is saved for another profile too: renewing one copy may end the other. */
	copied?: boolean;
	/** Other profiles signed in to the same account: their calls use this allowance too. */
	sharedWith?: { profileId: string; provider: string }[];
	/** Claude account and organization, when the credential holds both (`pi-sub-anthropic` stores them). */
	identity?: string;
}

/** Without a Claude login left from before the profile signed in through `pi-sub-anthropic`: nothing runs on it. */
function usedLogins(logins: SubscriptionLogin[]): SubscriptionLogin[] {
	const moved = logins.some((l) => l.provider === CLAUDE_ACCOUNT_PROVIDER);
	return moved ? logins.filter((l) => l.provider !== CLAUDE_PROVIDER) : logins;
}

/** Claude subscription logins in auth.json data. Pure. */
export function claudeLogins(data: unknown, profileId: string, profileName?: string): SubscriptionLogin[] {
	return subscriptionLogins(data, profileId, profileName).filter((l) => l.service === "claude");
}

/**
 * Claude and ChatGPT subscription logins in auth.json data, Claude first. Pure. ChatGPT: Pi's
 * `openai-codex` provider (or any oauth credential holding an OpenAI JWT and an `accountId`).
 */
export function subscriptionLogins(data: unknown, profileId: string, profileName?: string): SubscriptionLogin[] {
	const out: SubscriptionLogin[] = [];
	for (const [provider, raw] of Object.entries(obj(data) ?? {})) {
		const e = obj(raw);
		if (e?.type !== "oauth" || typeof e.access !== "string" || !e.access) continue;
		const chatgpt =
			typeof e.accountId === "string" && e.accountId !== "" && (provider === "openai-codex" || isOpenAiJwt(e.access));
		const claude = neutralProvider(provider) === CLAUDE_PROVIDER || e.access.startsWith("sk-ant-oat");
		if (!chatgpt && !claude) continue;
		const service: SubscriptionLogin["service"] = chatgpt ? "chatgpt" : "claude";
		const login: SubscriptionLogin = { profileId, provider, service, access: e.access };
		if (service === "chatgpt") login.accountId = e.accountId as string;
		else if (typeof e.accountId === "string" && typeof e.orgId === "string" && e.accountId && e.orgId)
			login.identity = `${e.accountId}|${e.orgId}`;
		if (profileName !== undefined) login.profileName = profileName;
		if (typeof e.email === "string" && e.email) login.account = e.email;
		const expires = finite(e.expires);
		if (expires !== undefined) login.expires = expires;
		out.push(login);
	}
	return out.sort((a, b) => a.service.localeCompare(b.service) || a.provider.localeCompare(b.provider));
}

/** Whether a token is a JWT issued by OpenAI's auth (`iss` https://auth.openai.com). */
function isOpenAiJwt(token: string): boolean {
	const part = token.split(".")[1];
	if (!part) return false;
	try {
		const claims = obj(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
		return typeof claims?.iss === "string" && claims.iss.startsWith("https://auth.openai.com");
	} catch {
		return false;
	}
}

/** "5-hour", "weekly", "30-day" for a window length in seconds. */
function spanLabel(seconds: number): { id: string; label: string } {
	const hours = Math.round(seconds / 3600);
	if (hours === 5) return { id: "five_hour", label: "5-hour" };
	if (hours === 7 * 24) return { id: "seven_day", label: "weekly" };
	if (hours % 24 === 0) return { id: `${hours / 24}_day`, label: `${hours / 24}-day` };
	return { id: `${hours}_hour`, label: `${hours}-hour` };
}

/**
 * The windows of a `wham/usage` answer: the main limit's primary and secondary windows, then each
 * additional limit's ("weekly (codex_other)"), shortest first within each. Pure; throws on a
 * non-object.
 */
export function parseChatGptUsage(body: unknown): Pick<SubscriptionLimits, "windows"> {
	const data = obj(body);
	if (!data) throw new Error("unexpected answer (not a JSON object)");
	const windows: SubscriptionWindow[] = [];
	const add = (limit: unknown, name?: string) => {
		const found: { seconds: number; window: SubscriptionWindow }[] = [];
		for (const key of ["primary_window", "secondary_window"]) {
			const w = obj(obj(limit)?.[key]);
			const used = finite(w?.used_percent);
			if (!w || used === undefined) continue;
			const seconds = finite(w.limit_window_seconds);
			const span =
				seconds && seconds > 0
					? spanLabel(seconds)
					: { id: key.replace("_window", ""), label: key.replace("_window", "") };
			const window: SubscriptionWindow = {
				id: name ? `${span.id}_${name.replace(/[^\w]+/g, "_").toLowerCase()}` : span.id,
				label: name ? `${span.label} (${name})` : span.label,
				utilization: Math.max(0, Math.min(100, used)),
			};
			const resetAt = finite(w.reset_at);
			if (resetAt !== undefined && resetAt > 0) window.resetsAt = new Date(resetAt * 1000).toISOString();
			found.push({ seconds: seconds ?? Number.POSITIVE_INFINITY, window });
		}
		windows.push(...found.sort((a, b) => a.seconds - b.seconds).map((f) => f.window));
	};
	add(data.rate_limit);
	const extra = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : [];
	for (const raw of extra) {
		const e = obj(raw);
		const name = typeof e?.limit_name === "string" && e.limit_name ? e.limit_name : undefined;
		if (e) add(e.rate_limit, name ?? "other");
	}
	return { windows };
}

/**
 * The `extra_usage` object: amounts are minor units scaled by `decimal_places`, a null
 * `monthly_limit` means no limit, and `disabled_reason` says why it is off. Undefined when the
 * object or its on/off state is missing: unknown, never $0.
 */
function parseExtraUsage(raw: unknown): ExtraUsage | undefined {
	const x = obj(raw);
	if (typeof x?.is_enabled !== "boolean") return undefined;
	const scale = 10 ** (finite(x.decimal_places) ?? 2);
	const out: ExtraUsage = { enabled: x.is_enabled };
	const used = finite(x.used_credits);
	if (used !== undefined) out.usedUsd = used / scale;
	const limit = finite(x.monthly_limit);
	if (limit !== undefined) out.limitUsd = limit / scale;
	const utilization = finite(x.utilization);
	if (utilization !== undefined) out.utilization = utilization;
	if (!x.is_enabled) {
		if (typeof x.disabled_reason === "string" && x.disabled_reason) out.reason = x.disabled_reason.replace(/_/g, " ");
		else if (x.user_disabled === true) out.reason = "turned off in Claude's settings";
	}
	if (x.spend_limit_reached === true) out.limitReached = true;
	if (typeof x.currency === "string" && x.currency && x.currency !== "USD") out.currency = x.currency;
	return out;
}

/** The windows and extra usage of an `/api/oauth/usage` answer. Pure; throws on a non-object. */
export function parseClaudeUsage(body: unknown): Pick<SubscriptionLimits, "windows" | "extraUsage"> {
	const data = obj(body);
	if (!data) throw new Error("unexpected answer (not a JSON object)");
	const windows: SubscriptionWindow[] = [];
	const known = Object.keys(WINDOW_LABELS);
	const ids = [
		...known,
		...Object.keys(data).filter((k) => !known.includes(k) && k !== "extra_usage" && k !== "spend"),
	];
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
	const extra = parseExtraUsage(data.extra_usage);
	if (extra) result.extraUsage = extra;
	return result;
}

export type FetchLike = (
	url: string,
	init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
	headers?: { get(name: string): string | null };
}>;

export interface LimitsOptions {
	env?: NodeJS.ProcessEnv;
	/** HTTP (tests). Default: global `fetch`. */
	fetch?: FetchLike;
	now?: () => number;
	/** 0 to 1, for the backoff's jitter (tests). */
	random?: () => number;
	/** Renews a login whose token is past its time. Without it such a login is not read. */
	renew?: RenewLogin;
	/** Whether Helm made calls on a login lately (`use.ts`). Without it every login counts as in use. */
	busy?: (login: SubscriptionLogin) => boolean;
	/** Whether a login works, each time that changed: refused (by a renewal or a read), or read again. */
	onLogin?: (login: { profileId: string; provider: string }, refused: boolean) => void;
	/** Requests, failures and waits. */
	log?: GateOptions["log"];
	/** A request failed on a network error (helmd's monitor checks the network). */
	onNetworkError?: (error: unknown) => void;
	/** Fresh numbers came in for a login (not from the cache): the extra-usage record keeps them. */
	onRead?: (limits: SubscriptionLimits) => void;
}

/** Reads limits per login, through one `LimitsGate`. */
export class SubscriptionLimitsReader {
	private readonly paths: HelmPaths;
	private readonly env: NodeJS.ProcessEnv;
	private readonly fetch: FetchLike;
	private readonly now: () => number;
	private readonly onNetworkError: ((error: unknown) => void) | undefined;
	private readonly onRead: ((limits: SubscriptionLimits) => void) | undefined;
	private readonly gate: LimitsGate;
	private readonly renew: RenewLogin | undefined;
	private readonly busy: NonNullable<LimitsOptions["busy"]>;
	private readonly onLogin: LimitsOptions["onLogin"];
	private readonly log: GateOptions["log"];
	/** Logins last seen refused (`profile|provider`). */
	private readonly refusedLogins = new Set<string>();

	constructor(paths: HelmPaths, options: LimitsOptions = {}) {
		this.paths = paths;
		this.env = options.env ?? process.env;
		// SAFETY: global fetch accepts (string, { headers, signal }) and its Response has ok, status and json(),
		// a superset of FetchLike.
		this.fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
		this.now = options.now ?? Date.now;
		this.onNetworkError = options.onNetworkError;
		this.onRead = options.onRead;
		this.renew = options.renew;
		this.busy = options.busy ?? (() => true);
		this.onLogin = options.onLogin;
		this.log = options.log;
		this.gate = new LimitsGate({
			path: paths.usageLimits,
			now: this.now,
			...(options.random === undefined ? {} : { random: options.random }),
			...(options.log === undefined ? {} : { log: options.log }),
		});
	}

	/** Every subscription login (Claude, ChatGPT) of every profile. */
	logins(): SubscriptionLogin[] {
		const out: SubscriptionLogin[] = [];
		const seen = new Map<string, { login: SubscriptionLogin; path: string }>();
		const share = (kept: SubscriptionLogin, { profileId, provider }: SubscriptionLogin): void => {
			kept.sharedWith = [...(kept.sharedWith ?? []), { profileId, provider }];
		};
		for (const profile of readProfiles(this.paths).profiles) {
			const path = profileAuthPath(this.paths, profile.id, this.env);
			let data: unknown;
			try {
				data = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
			} catch {
				continue;
			}
			for (const login of usedLogins(subscriptionLogins(data, profile.id, profile.name))) {
				// One login copied into two profiles is one allowance: report it once.
				const copy = seen.get(login.access);
				if (copy) {
					if (realpathSync(copy.path) !== realpathSync(path)) copy.login.copied = true;
					share(copy.login, login);
					continue;
				}
				// So is one Claude account signed in on two: the first profile's, on the token that lasts longest.
				const same = login.identity && out.find((l) => l.identity === login.identity);
				seen.set(login.access, { login: same || login, path });
				if (same) {
					share(same, login);
					if ((login.expires ?? 0) > (same.expires ?? 0))
						Object.assign(same, { access: login.access, expires: login.expires });
				} else out.push(login);
			}
		}
		return out;
	}

	async read(options: { refresh?: boolean; look?: boolean } = {}): Promise<UsageLimitsResult> {
		return { logins: await Promise.all(this.logins().map((l) => this.one(l, options.refresh, options.look))) };
	}

	/** One login's limits. While the gate is shut: the last good numbers, or plain words when there are none. */
	async one(login: SubscriptionLogin, refresh = false, look = false): Promise<SubscriptionLimits> {
		const now = this.now();
		const limits: SubscriptionLimits = {
			profileId: login.profileId,
			provider: login.provider,
			service: login.service,
			status: "ok",
			windows: [],
			fetchedAt: new Date(now).toISOString(),
		};
		if (login.profileName !== undefined) limits.profileName = login.profileName;
		if (login.account !== undefined) limits.account = login.account;
		const busy = this.busy(login);
		if (!busy) limits.idle = true;
		const key = gateKey(login);
		const refused = (): SubscriptionLimits => ({ ...limits, status: "expired", access: "refused" });
		const fallback = (): SubscriptionLimits => {
			const known = this.gate.peek({ key, access: login.access });
			if (known.refused) return refused();
			limits.access = "lapsed";
			if (known.numbers) return Object.assign(limits, structuredClone(known.numbers));
			return { ...limits, status: "error", error: LIMITS_LAPSED_TEXT };
		};
		const lapsed = this.lapsed(login);
		// Pi renews it when the login is next used: nothing is wrong, and nothing to ask with.
		if (lapsed && (!this.renew || login.copied)) return fallback();
		const gateLogin: GateLogin = {
			key,
			service: login.service,
			profileId: login.profileId,
			name: `${serviceName(login.service)} · profile ${login.profileId} · ${login.provider}`,
			access: login.access,
			lapsed,
		};
		const reading = this.gate.read(gateLogin, () => this.renewAndAsk(login, gateLogin, limits), {
			busy,
			look,
			refresh,
		});
		const read = await (lapsed ? within(reading, RENEW_ANSWER_MS) : reading);
		if (!read) return fallback();
		const { numbers, wait } = read;
		this.noteLogin(login, wait?.reason === "login", numbers !== undefined && wait === undefined);
		if (wait?.reason === "login") return refused();
		if (wait) limits.waiting = { reason: wait.reason, nextTryAt: new Date(wait.until).toISOString() };
		if (numbers) Object.assign(limits, structuredClone(numbers));
		else {
			limits.status = "error";
			limits.error = limits.waiting ? limitsWaitingText(limits, this.now()) : "not read yet";
		}
		return limits;
	}

	private lapsed(login: SubscriptionLogin): boolean {
		return login.expires !== undefined && login.expires <= this.now();
	}

	private noteLogin(login: SubscriptionLogin, refused: boolean, works: boolean): void {
		const id = `${login.profileId}|${login.provider}`;
		if (refused === this.refusedLogins.has(id) || (!refused && !works)) return;
		if (refused) this.refusedLogins.add(id);
		else this.refusedLogins.delete(id);
		this.onLogin?.({ profileId: login.profileId, provider: login.provider }, refused);
	}

	/** The request, with the login renewed first when its token is past its time. */
	private async renewAndAsk(login: SubscriptionLogin, gate: GateLogin, who: SubscriptionLimits): Promise<Outcome> {
		if (!this.renew || !this.lapsed(login)) return this.ask(login, who);
		const saved = (): SubscriptionLogin | undefined =>
			this.logins().find((l) => l.profileId === login.profileId && l.provider === login.provider);
		// Another process may have renewed it since the login was read.
		let current = saved();
		if (!current || this.lapsed(current)) {
			const outcome = await this.renew(login);
			const line = `usage: renewing the login of profile ${login.profileId}, ${login.provider}: ${outcome.detail}`;
			if (outcome.kind === "ok") this.log?.info(line);
			else this.log?.warn(line);
			// What is saved counts, whoever saved it.
			current = saved();
			if (!current || this.lapsed(current)) {
				const kind = outcome.kind === "ok" ? "error" : outcome.kind === "refused" ? "login" : outcome.kind;
				if (kind === "network") this.onNetworkError?.(new Error("fetch failed"));
				return { kind, detail: `login not renewed: ${outcome.detail}`, renewal: true };
			}
		}
		gate.access = current.access;
		return this.ask(current, who);
	}

	/** The request itself. `who`: the login's labels, for `onRead`. */
	private async ask(login: SubscriptionLogin, who: SubscriptionLimits): Promise<Outcome> {
		const chatgpt = login.service === "chatgpt";
		const url = chatgpt ? CHATGPT_USAGE_URL : CLAUDE_USAGE_URL;
		const headers: Record<string, string> = { authorization: `Bearer ${login.access}`, accept: "application/json" };
		if (chatgpt) headers["chatgpt-account-id"] = login.accountId ?? "";
		else headers["anthropic-beta"] = CLAUDE_USAGE_BETA;
		try {
			const res = await this.fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
			if (!res.ok) {
				const kind = res.status === 429 ? "rate_limited" : res.status === 401 ? "login" : "error";
				const retryAfter = res.headers?.get("retry-after") ?? undefined;
				return { kind, detail: `HTTP ${res.status} from ${url}`, ...(retryAfter === undefined ? {} : { retryAfter }) };
			}
			const body = await res.json();
			const numbers: Numbers = {
				...(chatgpt ? parseChatGptUsage(body) : parseClaudeUsage(body)),
				fetchedAt: new Date(this.now()).toISOString(),
			};
			this.onRead?.({ ...who, ...structuredClone(numbers) });
			return { kind: "ok", numbers };
		} catch (error) {
			const network = isNetworkError(error);
			if (network) this.onNetworkError?.(error);
			// fetch quotes a header it refuses: never let the token through.
			const text = (error instanceof Error ? error.message : String(error)).replaceAll(login.access, "<token>");
			return { kind: network ? "network" : "error", detail: `${text} (${url})` };
		}
	}
}

/** What `promise` gives, or undefined when it takes longer than `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * What a login is to the service: the account, when the credential names it, so one account on two
 * profiles (or on another provider id after signing in again) has one gate.
 */
function gateKey(login: SubscriptionLogin): string {
	const account = login.identity ?? login.accountId;
	return account
		? `${login.service}|${account}`
		: `${login.service}|${login.profileId}|${login.provider}|${login.account ?? ""}`;
}
