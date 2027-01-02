/**
 * The one way out to the subscription usage addresses (`limits.ts`): a gate per login that every
 * caller goes through (the app, `helm costs`, `/costs`, `helm doctor`, the extra-usage sampler).
 *
 * - How old numbers must be before they are read again depends on who needs them: `FRESH_MS` while
 *   Helm uses the login or when the user looks, `IDLE_MS` otherwise (the app polls every few minutes).
 *   Once after a window started over an idle login is read sooner. A forced read (`refresh`) waits `FLOOR_MS`.
 * - Reads of one login that overlap share one request.
 * - After a failure nobody is let through until the wait is over: `Retry-After` on a 429 (or a 5xx),
 *   else a doubling backoff with jitter. The last good numbers are answered meanwhile.
 * - All of it is kept in `run/usage-limits.json`, so a helmd restart neither asks again at once nor
 *   forgets a wait. The wait is on disk before the request goes out: a helmd killed in between
 *   does not ask again right away either.
 *
 * A login whose token is past its time is renewed as part of the request (`renew.ts`), so only when a
 * read is due. Renewals have a floor and a backoff of their own, which a new token ends; a 429 wait it
 * does not. One refused for good is not tried again until the saved login changes.
 *
 * Every request is logged with how many the login had in the last hour. The token is never logged or
 * stored, only a short hash of it (a new token ends the wait after a refused login, not one after a 429).
 */

import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";
import { decodeJson, MutableStruct } from "../../protocol/schema.ts";
import { ExtraUsage, type LimitsWaiting, SubscriptionWindow } from "../../protocol/usage.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/**
 * How long numbers count as fresh. The shortest window lasts 5 hours, so 5 minutes is under 2% of
 * it; resets are absolute times and stay right; the sampler reads every 10 minutes at most.
 */
export const FRESH_MS = 5 * MINUTE;
/** The same for a login nobody uses or looks at. */
export const IDLE_MS = HOUR;
/** A window that started over is read this long after, so the service has moved on too. */
const RESET_SETTLE_MS = MINUTE;
/** The least time between two renewals of a login, doubling with each failed one up to the cap. */
export const RENEW_FLOOR_MS = 10 * MINUTE;
const RENEW_CAP_MS = 2 * HOUR;
/** The least time between two requests, also for `refresh` and after a new token. */
export const FLOOR_MS = 2 * MINUTE;
/** The first wait after a failure; it doubles with each further one, up to the cap. */
const BACKOFF_MS = 5 * MINUTE;
const LIMITED_CAP_MS = 2 * HOUR;
const ERROR_CAP_MS = 30 * MINUTE;
/** The longest `Retry-After` followed. */
export const RETRY_AFTER_CAP_MS = 6 * HOUR;
/** Up to this share on top of a backoff, so logins and machines do not ask in step. */
const JITTER = 0.2;
/** A login not asked about for this long is dropped from the file. */
const FORGOTTEN_MS = 7 * 24 * HOUR;
/** One account can be signed in on several profiles, each with its own tokens. */
const REFUSED_KEPT = 8;

const Numbers = MutableStruct({
	windows: Schema.mutable(Schema.Array(SubscriptionWindow)),
	extraUsage: Schema.optionalKey(ExtraUsage),
	fetchedAt: Schema.String,
});
export interface Numbers extends Schema.Schema.Type<typeof Numbers> {}

/** `login`: the token was refused (401). The others are `LimitsWaiting.reason`. */
type Reason = LimitsWaiting["reason"] | "login";

const Entry = MutableStruct({
	service: Schema.String,
	profileId: Schema.String,
	/** Hash of the token last asked with. */
	token: Schema.String,
	/** Requests in the last hour, and always the newest (ms). */
	asked: Schema.mutable(Schema.Array(Schema.Finite)),
	/** Failures in a row, lost connections not counted. */
	failures: Schema.Finite,
	wait: Schema.optionalKey(
		MutableStruct({
			reason: Schema.Literals(["rate_limited", "error", "network", "login"]),
			until: Schema.Finite,
		}),
	),
	/** The last renewal of the login: when, how many failed in a row and why, and when the next may be. */
	renewal: Schema.optionalKey(
		MutableStruct({
			at: Schema.Finite,
			failures: Schema.Finite,
			reason: Schema.optionalKey(Schema.Literals(["error", "network"])),
			until: Schema.Finite,
		}),
	),
	/** Hashes of tokens whose login was refused a renewal, the newest last. */
	refused: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	numbers: Schema.optionalKey(Numbers),
});
interface Entry extends Schema.Schema.Type<typeof Entry> {}

const GateFile = MutableStruct({
	version: Schema.Literal(1),
	logins: Schema.mutableKey(Schema.Record(Schema.String, Schema.mutableKey(Entry))),
});

/** What a request came to. `detail` goes to the log only. */
export type Outcome =
	| { kind: "ok"; numbers: Numbers }
	| {
			kind: Reason;
			detail: string;
			/** The raw header. */
			retryAfter?: string;
			/** Renewing the login failed; nothing was asked. With `login`: for good. */
			renewal?: boolean;
	  };

/** Who is asked about. */
export interface GateLogin {
	/** Stays the same across token refreshes and restarts. */
	key: string;
	service: string;
	profileId: string;
	/** For the log: "Claude · profile main · pi-sub-anthropic". */
	name: string;
	/** `ask` puts the new token here when it renewed the login. */
	access: string;
	/** Its token is past its time: `ask` renews it first. */
	lapsed?: boolean;
}

/** Why it is read. With none of them it is a background read of an idle login. */
export interface ReadFor {
	/** Helm made calls on the login lately. */
	busy?: boolean;
	/** The user is looking at the numbers. */
	look?: boolean;
	refresh?: boolean;
}

export interface GateAnswer {
	/** The last good numbers, however old. */
	numbers?: Numbers;
	/** Set while a failure keeps the gate shut. */
	wait?: { reason: Reason; until: number };
}

export interface GateOptions {
	path: string;
	now: () => number;
	/** 0 to 1, for the jitter (tests). */
	random?: () => number;
	log?: { info(message: string): void; warn(message: string, data?: unknown): void };
}

const hash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** A `Retry-After` header (seconds or an HTTP date) as milliseconds from now; undefined when absent, past or unreadable. */
export function retryAfterMs(header: string | undefined, now: number): number | undefined {
	const text = header?.trim();
	if (!text) return undefined;
	const ms = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
	return ms > 0 ? Math.min(ms, RETRY_AFTER_CAP_MS) : undefined;
}

export class LimitsGate {
	private readonly o: GateOptions;
	private readonly entries: Map<string, Entry>;
	private readonly inFlight = new Map<string, Promise<GateAnswer>>();

	constructor(options: GateOptions) {
		this.o = options;
		this.entries = this.load();
	}

	/** The numbers of `login`, through `ask` when they are due and nothing holds it back. */
	read(login: GateLogin, ask: () => Promise<Outcome>, why: ReadFor = {}): Promise<GateAnswer> {
		const key = hash(login.key);
		const running = this.inFlight.get(key);
		if (running) return running;
		const now = this.o.now();
		const entry = this.entries.get(key) ?? this.adopt(login, now);
		const token = hash(login.access);
		if (entry.refused?.includes(token)) return Promise.resolve(refusedAnswer(entry, now));
		if (entry.wait?.reason === "login" && entry.token !== token) {
			delete entry.wait;
			entry.failures = 0;
		}
		// Somebody else renewed it.
		if (!login.lapsed && entry.renewal?.failures) delete entry.renewal;
		const refresh = why.refresh || entry.token !== token;
		const renewing = login.lapsed ? entry.renewal : undefined;
		if (this.holds(entry.wait, now) || this.holds(renewing, now) || !this.due(entry, now, { ...why, refresh }, login)) {
			return Promise.resolve(answer(entry, login.lapsed));
		}
		this.entries.set(key, entry);
		entry.token = token;
		const request = this.request(entry, login, ask, now).finally(() => this.inFlight.delete(key));
		this.inFlight.set(key, request);
		return request;
	}

	/**
	 * What is known of `login` without asking: its last good numbers, and whether the service refused
	 * this very token. For a token past its time, which is never sent.
	 */
	peek(login: Pick<GateLogin, "key" | "access">): { numbers?: Numbers; refused: boolean } {
		const entry = this.entries.get(hash(login.key));
		const token = hash(login.access);
		const refused =
			entry?.refused?.includes(token) === true || (entry?.wait?.reason === "login" && entry.token === token);
		return entry?.numbers ? { numbers: entry.numbers, refused } : { refused };
	}

	private holds(wait: { until: number } | undefined, now: number): boolean {
		const left = (wait?.until ?? 0) - now;
		// Longer than any wait can be: the clock was set back.
		return left > 0 && left <= RETRY_AFTER_CAP_MS;
	}

	private due(entry: Entry, now: number, why: ReadFor, login: GateLogin): boolean {
		const older = (at: number, than: number): boolean => now < at || now - at >= than;
		const read = entry.numbers ? Date.parse(entry.numbers.fetchedAt) : Number.NEGATIVE_INFINITY;
		if (why.refresh || why.look || why.busy) return older(read, why.refresh ? FLOOR_MS : FRESH_MS);
		// Failed tries count too, or an idle login would be asked about again after each backoff. Not being
		// connected does not: nothing was asked.
		const asked = entry.wait?.reason === "network" ? undefined : entry.asked.at(-1);
		const tried = (login.lapsed ? entry.renewal?.at : undefined) ?? Number.NEGATIVE_INFINITY;
		const last = Math.max(read, asked ?? Number.NEGATIVE_INFINITY, tried);
		const reset = entry.numbers?.windows.some((w) => {
			const settled = Date.parse(w.resetsAt ?? "") + RESET_SETTLE_MS;
			return last < settled && settled <= now;
		});
		return older(last, reset ? FRESH_MS : IDLE_MS);
	}

	/**
	 * A login not seen before. A profile that signs in again another way gets a new key: a 429 wait of
	 * its old login still holds, its numbers do not (it may be another account).
	 */
	private adopt(login: GateLogin, now: number): Entry {
		const entry: Entry = { service: login.service, profileId: login.profileId, token: "", asked: [], failures: 0 };
		for (const old of this.entries.values()) {
			if (old.service !== login.service || old.profileId !== login.profileId) continue;
			if (old.wait?.reason !== "rate_limited" || !this.holds(old.wait, now)) continue;
			if (entry.wait && entry.wait.until >= old.wait.until) continue;
			entry.wait = { ...old.wait };
			entry.failures = old.failures;
		}
		return entry;
	}

	private async request(entry: Entry, login: GateLogin, ask: () => Promise<Outcome>, now: number): Promise<GateAnswer> {
		if (entry.wait) this.o.log?.info(`usage: ${login.name}: the wait is over, asking again`);
		entry.asked = [...entry.asked.filter((at) => at <= now && now - at < HOUR), now];
		// Stands if helmd stops before the answer.
		entry.wait = { reason: "network", until: now + FLOOR_MS };
		if (login.lapsed) {
			entry.renewal = {
				...entry.renewal,
				at: now,
				failures: entry.renewal?.failures ?? 0,
				until: now + RENEW_FLOOR_MS,
			};
		}
		this.save(now);
		const outcome = await ask();
		const asked = entry.token;
		entry.token = hash(login.access);
		const count = `request ${entry.asked.length} in the last hour`;
		const at = this.o.now();
		if (outcome.kind !== "ok" && outcome.renewal) {
			// The service's usage address was not asked.
			entry.asked.pop();
			delete entry.wait;
			this.notRenewed(entry, login, outcome, asked, at);
			this.save(at);
			return outcome.kind === "login" ? refusedAnswer(entry, at) : answer(entry, true);
		}
		if (entry.renewal) {
			entry.renewal.failures = 0;
			delete entry.renewal.reason;
		}
		if (outcome.kind === "ok") {
			const after = entry.failures > 0 ? ` after ${entry.failures} failed` : "";
			delete entry.wait;
			entry.failures = 0;
			entry.numbers = outcome.numbers;
			this.o.log?.info(`usage: ${login.name}: read the limits${after} (${count})`);
		} else {
			if (outcome.kind !== "network") entry.failures++;
			entry.wait = { reason: outcome.kind, until: at + this.waitMs(outcome, entry.failures, at) };
			const header = outcome.retryAfter === undefined ? "" : `, Retry-After "${outcome.retryAfter.slice(0, 60)}"`;
			const until = new Date(entry.wait.until).toISOString();
			this.o.log?.warn(
				`usage: ${login.name}: ${outcome.detail}${header}; waiting until ${until} (${count}, ${entry.failures} failed in a row)`,
			);
		}
		this.save(at);
		return answer(entry);
	}

	private notRenewed(
		entry: Entry,
		login: GateLogin,
		outcome: Exclude<Outcome, { kind: "ok" }>,
		token: string,
		now: number,
	): void {
		if (outcome.kind === "login") {
			entry.refused = [...(entry.refused ?? []), token].slice(-REFUSED_KEPT);
			this.o.log?.warn(`usage: ${login.name}: ${outcome.detail}; not tried again until the login changes`);
			return;
		}
		const failures = (entry.renewal?.failures ?? 0) + 1;
		const backoff = Math.min(RENEW_CAP_MS, RENEW_FLOOR_MS * 2 ** (failures - 1));
		const until = now + Math.round(backoff * (1 + JITTER * (this.o.random ?? Math.random)()));
		entry.renewal = { at: now, failures, reason: outcome.kind === "network" ? "network" : "error", until };
		this.o.log?.warn(
			`usage: ${login.name}: ${outcome.detail}; waiting until ${new Date(until).toISOString()} (${failures} failed in a row)`,
		);
	}

	private waitMs(outcome: Exclude<Outcome, { kind: "ok" }>, failures: number, now: number): number {
		// No answer costs the service nothing; helmd's network monitor knows when it is back.
		if (outcome.kind === "network") return FLOOR_MS;
		const cap = outcome.kind === "rate_limited" ? LIMITED_CAP_MS : ERROR_CAP_MS;
		const backoff = Math.min(cap, BACKOFF_MS * 2 ** (failures - 1));
		// Still refused after waiting as told, or told a few seconds: the backoff is the least.
		const told = retryAfterMs(outcome.retryAfter, now);
		if (told !== undefined) return Math.max(told, backoff);
		return Math.round(backoff * (1 + JITTER * (this.o.random ?? Math.random)()));
	}

	private load(): Map<string, Entry> {
		try {
			const raw = readJson<unknown>(this.o.path);
			if (raw === undefined) return new Map();
			const file = decodeJson(GateFile, raw);
			if (file.ok) return new Map(Object.entries(file.value.logins));
			this.o.log?.warn(`usage: ${this.o.path} is not readable, starting over: ${file.error}`);
		} catch (error) {
			this.o.log?.warn(`usage: could not read ${this.o.path}, starting over`, error);
		}
		return new Map();
	}

	private save(now: number): void {
		for (const [key, e] of this.entries) {
			if (e.refused || this.inFlight.has(key)) continue;
			if (now - (e.asked.at(-1) ?? 0) > FORGOTTEN_MS) this.entries.delete(key);
		}
		try {
			writeJsonAtomic(this.o.path, { version: 1, logins: Object.fromEntries(this.entries) }, { mode: 0o600 });
		} catch (error) {
			this.o.log?.warn(`usage: could not write ${this.o.path}`, error);
		}
	}
}

function refusedAnswer(entry: Entry, now: number): GateAnswer {
	return { ...(entry.numbers ? { numbers: entry.numbers } : {}), wait: { reason: "login", until: now } };
}

function answer(entry: Entry, lapsed = false): GateAnswer {
	const out: GateAnswer = {};
	if (entry.numbers) out.numbers = entry.numbers;
	if (entry.wait) out.wait = { ...entry.wait };
	else if (lapsed && entry.renewal?.reason) out.wait = { reason: entry.renewal.reason, until: entry.renewal.until };
	return out;
}
