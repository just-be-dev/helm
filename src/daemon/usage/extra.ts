/**
 * Claude extra usage over time (docs/DESIGN.md "Extra usage").
 *
 * Anthropic reports one number per account: the credits used past the plan's limits this month, with
 * no history and no split by call. `ExtraUsageStore` keeps, per login, when that number grew, in
 * `$HELM_HOME/extra-usage.json` (this machine only). Each read of the limits goes through `record`,
 * whoever asked for it; `ExtraUsageSampler` asks when nobody else does.
 *
 * - The first read is a baseline: what was used before it has no day.
 * - A `Rise` holds the reads on both sides (`from`, `to`), so growth after helmd was down, a login
 *   expired or reads failed is known to span that gap. Contiguous rises within an hour are merged.
 * - A smaller number is a new period, never negative spend. What the new period already shows counts
 *   as added when the reads lie in different months (the monthly reset); within one month the drop
 *   is a correction Helm cannot explain, so the new number is only the next baseline.
 * - The agents behind a rise are an ESTIMATE, made when a summary is asked for from the hourly
 *   ledger rows (`attribute`), so it needs no record of its own.
 */

import { renameSync } from "node:fs";
import { formatLocalTime } from "../../protocol/time.ts";
import {
	type ExtraUsage,
	type ExtraUsageHistory,
	type ExtraUsageShare,
	formatCredits,
	formatExtraUsage,
	type SubscriptionLimits,
	type UsageRange,
} from "../../protocol/usage.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import { providerOf } from "./billing.ts";
import type { OwnedRow } from "./ledger.ts";
import type { SubscriptionLogin } from "./limits.ts";
import { localDay, profileOf, rangeStart, type SummaryLookup } from "./summary.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How often a login is read while Helm makes calls on it. */
export const ACTIVE_SAMPLE_MS = 10 * MINUTE;
/** The interval ticks and reads are not exact: a read this much early is on time, not one tick late. */
const EARLY_MS = MINUTE;
/** How often one with extra usage on is read otherwise (the account may be used outside Helm). */
export const IDLE_SAMPLE_MS = HOUR;
/** Growth over midnight between reads closer than this counts on the day it was seen; past it, it is a gap. */
export const GAP_MS = 90 * MINUTE;
/** Extra usage that did not grow for this long has stopped; the next growth is a new episode. Longer than the 5-hour window. */
export const EPISODE_QUIET_MS = 6 * HOUR;
/** An unchanged login's `checkedAt` is written at most this often. */
const COVERAGE_MS = HOUR;
/** Two reset times closer than this are the same reset (the answer's times jitter). */
const SAME_RESET_MS = HOUR;
/** A login that was neither read nor grew for this long is left out of summaries. */
const FORGOTTEN_MS = 35 * 24 * HOUR;

/** Growth between two reads. */
export interface Rise {
	from: string;
	to: string;
	added: number;
}

interface LoginRecord {
	profileId: string;
	provider: string;
	account?: string;
	/** The baseline read, and the newest read that had extra usage in it. */
	since?: string;
	checkedAt?: string;
	current?: ExtraUsage;
	/** The newest amount seen (kept when a later answer leaves it out). */
	used?: number;
	rises: Rise[];
	/** Weekly windows the user was told ran out: window id → its reset (`""` when none was given). */
	out?: Record<string, string>;
}

interface ExtraUsageFile {
	version: 1;
	logins: Record<string, LoginRecord>;
}

export interface UsageNotice {
	notice: "allowance_out" | "extra_usage_rising";
	profileId: string;
	provider: string;
	text: string;
}

type LoginId = Pick<SubscriptionLimits, "profileId" | "provider" | "account">;

/** One record per profile, provider and account: another account logged in there starts its own. */
export const loginKey = (l: LoginId): string => `${l.profileId}|${l.provider}|${l.account ?? ""}`;

const cents = (v: number): number => Math.round(v * 100) / 100;
const hourOf = (iso: string): string => iso.slice(0, 13);

function sameMonth(a: string, b: string): boolean {
	const [x, y] = [new Date(a), new Date(b)];
	return a.slice(0, 7) === b.slice(0, 7) && x.getMonth() === y.getMonth() && x.getFullYear() === y.getFullYear();
}

/** Growth from one read to the next. Pure. */
export function addedBetween(before: number, after: number, from: string, to: string): number {
	if (after >= before) return cents(after - before);
	return sameMonth(from, to) ? 0 : cents(after);
}

export class ExtraUsageStore {
	private readonly path: string;
	private readonly log: (message: string, error?: unknown) => void;
	private readonly logins: Record<string, LoginRecord>;
	/** `checkedAt` as last written, per login. */
	private readonly written = new Map<string, string | undefined>();

	constructor(path: string, log: (message: string, error?: unknown) => void = () => {}) {
		this.path = path;
		this.log = log;
		this.logins = this.load();
		for (const [key, r] of Object.entries(this.logins)) this.written.set(key, r.checkedAt);
	}

	private load(): Record<string, LoginRecord> {
		try {
			const file = readJson<ExtraUsageFile>(this.path);
			if (file === undefined) return {};
			if (file?.version === 1 && file.logins && typeof file.logins === "object") return file.logins;
			throw new Error("unexpected content");
		} catch (error) {
			// Keep the bad file for a look; a new record starts with a new baseline.
			this.log(`usage: could not read ${this.path}; kept as .bad, starting over`, error);
			try {
				renameSync(this.path, `${this.path}.bad`);
			} catch {
				// Unreadable and unmovable: the next save replaces it or fails and says so.
			}
			return {};
		}
	}

	private save(): void {
		const file: ExtraUsageFile = { version: 1, logins: this.logins };
		try {
			writeJsonAtomic(this.path, file, { mode: 0o600 });
			for (const [key, r] of Object.entries(this.logins)) this.written.set(key, r.checkedAt);
		} catch (error) {
			this.log("usage: could not write the extra-usage record", error);
		}
	}

	get(login: LoginId): Readonly<LoginRecord> | undefined {
		return this.logins[loginKey(login)];
	}

	/** Write read times not on disk yet (helmd stops). */
	flush(): void {
		if (Object.entries(this.logins).some(([key, r]) => this.written.get(key) !== r.checkedAt)) this.save();
	}

	/**
	 * Take in a successful read. Returns what to tell the user; the record is on disk first, so a
	 * restart never tells it again.
	 */
	record(l: SubscriptionLimits): UsageNotice[] {
		if (l.service !== "claude" || l.status !== "ok") return [];
		const key = loginKey(l);
		let r = this.logins[key];
		if (!r) {
			r = { profileId: l.profileId, provider: l.provider, rises: [] };
			if (l.account !== undefined) r.account = l.account;
		}
		// Two reads that overlap may finish out of order.
		if (r.checkedAt !== undefined && l.fetchedAt <= r.checkedAt) return [];
		const notices: UsageNotice[] = [];
		const tell = (notice: UsageNotice["notice"], text: string): void => {
			notices.push({ notice, profileId: l.profileId, provider: l.provider, text });
		};
		// The app shows a notice on one cut line: what it means for the user comes first.
		const who = `Claude on ${l.profileName ?? l.profileId}`;
		let changed = this.allowance(r, l, (text) => tell("allowance_out", `${who}: ${text}`));

		const x = l.extraUsage;
		if (x) {
			if (JSON.stringify(x) !== JSON.stringify(r.current)) changed = true;
			if (x.usedUsd !== undefined) {
				const added =
					r.used === undefined || r.checkedAt === undefined
						? 0
						: addedBetween(r.used, x.usedUsd, r.checkedAt, l.fetchedAt);
				if (added > 0 && r.checkedAt !== undefined) {
					const last = r.rises.at(-1);
					if (!last || Date.parse(l.fetchedAt) - Date.parse(last.to) >= EPISODE_QUIET_MS) {
						tell(
							"extra_usage_rising",
							`${who}: extra usage is rising, +${formatCredits(added, x.currency)} since ${formatLocalTime(r.checkedAt)} (now ${formatExtraUsage(x)}). In credits, as Anthropic reports them.`,
						);
					}
					this.addRise(r, { from: r.checkedAt, to: l.fetchedAt, added });
				}
				r.used = x.usedUsd;
				r.since ??= l.fetchedAt;
				// Only a read with an amount in it ends the span the next growth is counted over.
				r.checkedAt = l.fetchedAt;
			}
			r.current = x;
		}
		if (this.logins[key] === undefined) {
			if (!changed) return notices; // nothing known about it yet
			this.logins[key] = r;
		}
		const written = this.written.get(key);
		const stale =
			r.checkedAt !== undefined &&
			(written === undefined || Date.parse(r.checkedAt) - Date.parse(written) >= COVERAGE_MS);
		if (changed || stale) this.save();
		return notices;
	}

	private addRise(r: LoginRecord, rise: Rise): void {
		const last = r.rises.at(-1);
		if (last && last.to === rise.from && hourOf(last.from) === hourOf(rise.to)) {
			last.to = rise.to;
			last.added = cents(last.added + rise.added);
		} else r.rises.push(rise);
	}

	/** Weekly windows that ran out since the last read. Returns whether the record changed. */
	private allowance(r: LoginRecord, l: SubscriptionLimits, tell: (text: string) => void): boolean {
		let changed = false;
		for (const w of l.windows) {
			if (!w.id.startsWith("seven_day")) continue;
			const told = r.out?.[w.id];
			const reset = w.resetsAt ?? "";
			if (w.utilization < 100) {
				// Without a reset time, room in the window is the only sign that it started over.
				if (told === "") {
					delete r.out?.[w.id];
					changed = true;
				}
				continue;
			}
			if (told !== undefined) {
				const same = told === "" || reset === "" || Math.abs(Date.parse(reset) - Date.parse(told)) < SAME_RESET_MS;
				if (same) continue;
			}
			r.out = { ...r.out, [w.id]: reset };
			changed = true;
			const when = w.resetsAt ? ` Resets ${formatLocalTime(w.resetsAt)}.` : "";
			tell(`${w.label} allowance used up, ${afterAllowance(l.extraUsage)}.${when}`);
		}
		return changed;
	}

	/** Every login's history within a range, for `usage.summary`. */
	history(
		rows: Iterable<OwnedRow>,
		lookup: SummaryLookup,
		params: { range: UsageRange; profileId?: string },
		now: number = Date.now(),
	): ExtraUsageHistory[] {
		const start = rangeStart(params.range, now) ?? Number.NEGATIVE_INFINITY;
		const found: Array<{ record: LoginRecord; rises: Rise[]; history: ExtraUsageHistory }> = [];
		for (const r of Object.values(this.logins)) {
			if (params.profileId !== undefined && r.profileId !== params.profileId) continue;
			if (!r.current || r.since === undefined || r.checkedAt === undefined) continue;
			const rises = r.rises.filter((x) => Date.parse(x.to) >= start);
			if (rises.length === 0 && now - Date.parse(r.checkedAt) > FORGOTTEN_MS) continue;
			const history: ExtraUsageHistory = {
				profileId: r.profileId,
				provider: r.provider,
				current: r.current,
				asOf: r.checkedAt,
				since: r.since,
				addedUsd: cents(rises.reduce((sum, x) => sum + x.added, 0)),
				...byDay(rises),
				byAgent: [],
				unattributedUsd: 0,
			};
			if (r.account !== undefined) history.account = r.account;
			found.push({ record: r, rises, history });
		}
		if (found.some((f) => f.rises.length > 0)) {
			const all = [...rows];
			for (const f of found) Object.assign(f.history, attribute(f.rises, all, f.record, lookup));
		}
		return found
			.map((f) => f.history)
			.sort((a, b) => b.addedUsd - a.addedUsd || a.profileId.localeCompare(b.profileId));
	}
}

/** What happens to calls once the plan's allowance is gone. */
function afterAllowance(x: ExtraUsage | undefined): string {
	if (!x) return "and Helm could not read whether extra usage is on: further calls may use credits or be refused";
	if (x.enabled === false)
		return `extra usage ${formatExtraUsage(x)}: calls that need it will likely be refused, not charged`;
	if (x.limitReached || (x.usedUsd !== undefined && x.limitUsd !== undefined && x.usedUsd >= x.limitUsd))
		return `extra usage limit reached (${formatExtraUsage(x)}): calls that need it will likely be refused`;
	return `extra usage on: further calls can use credits (${formatExtraUsage(x)})`;
}

/** Rises per local day, and those whose day is unknown. Pure. */
export function byDay(rises: readonly Rise[]): Pick<ExtraUsageHistory, "days" | "gaps"> {
	const days = new Map<string, number>();
	const gaps: ExtraUsageHistory["gaps"] = [];
	for (const r of rises) {
		const [from, to] = [Date.parse(r.from), Date.parse(r.to)];
		const day = localDay(to);
		if (localDay(from) !== day && to - from > GAP_MS) gaps.push({ from: r.from, to: r.to, addedUsd: r.added });
		else days.set(day, cents((days.get(day) ?? 0) + r.added));
	}
	return { days: [...days].sort().map(([day, addedUsd]) => ({ day, addedUsd })), gaps };
}

/** Whether a ledger row is a call on this subscription login. */
export function onLogin(row: OwnedRow, login: LoginId, lookup: SummaryLookup): boolean {
	return (
		row.billing === "subscription" &&
		providerOf(row.model) === login.provider &&
		profileOf(row, lookup) === login.profileId
	);
}

/**
 * ESTIMATE of who drove the rises: each is split over the agents with calls on the login in the
 * hours it touches (the ledger's resolution), by their API-equivalent cost. A rise without such
 * calls is unattributed. Pure.
 */
export function attribute(
	rises: readonly Rise[],
	rows: Iterable<OwnedRow>,
	login: LoginId,
	lookup: SummaryLookup,
): Pick<ExtraUsageHistory, "byAgent" | "unattributedUsd"> {
	const hours = new Map<string, Map<string, number>>();
	for (const row of rows) {
		if (row.costUsd <= 0 || !onLogin(row, login, lookup)) continue;
		let agents = hours.get(row.hour);
		if (!agents) {
			agents = new Map();
			hours.set(row.hour, agents);
		}
		const id = row.agentId ?? "";
		agents.set(id, (agents.get(id) ?? 0) + row.costUsd);
	}
	const shares = new Map<string, number>();
	let unattributedUsd = 0;
	for (const r of rises) {
		const weights = new Map<string, number>();
		let total = 0;
		for (const [hour, agents] of hours) {
			if (hour < hourOf(r.from) || hour > hourOf(r.to)) continue;
			for (const [id, usd] of agents) {
				weights.set(id, (weights.get(id) ?? 0) + usd);
				total += usd;
			}
		}
		if (total === 0) unattributedUsd += r.added;
		for (const [id, usd] of weights) shares.set(id, (shares.get(id) ?? 0) + (r.added * usd) / total);
	}
	const byAgent = [...shares]
		.map(([id, usd]): ExtraUsageShare => {
			if (id === "") return { name: "Orchestrator", estimatedUsd: cents(usd) };
			return { agentId: id, name: lookup.getAgent(id)?.name ?? id, estimatedUsd: cents(usd) };
		})
		.sort((a, b) => b.estimatedUsd - a.estimatedUsd);
	return { byAgent, unattributedUsd: cents(unattributedUsd) };
}

export interface SamplerOptions {
	store: ExtraUsageStore;
	/** The subscription logins there are now. */
	logins: () => SubscriptionLogin[];
	/** Read one login's limits; a successful read reaches `ExtraUsageStore.record` and `onRead`. */
	read: (login: SubscriptionLogin) => Promise<unknown>;
	rows: () => Iterable<OwnedRow>;
	lookup: SummaryLookup;
	offline: () => boolean;
	now: () => number;
}

/**
 * Reads the Claude logins nobody else read lately, only where it can tell something: every
 * `ACTIVE_SAMPLE_MS` while Helm makes calls on the login, every `IDLE_SAMPLE_MS` while its extra
 * usage is on, and otherwise not at all. An expired login is skipped (Pi refreshes it, never helmd).
 */
export class ExtraUsageSampler {
	private readonly o: SamplerOptions;
	/** Calls the ledger had on a login at its last read. */
	private readonly callsAtRead = new Map<string, number>();
	private readonly reads = new Map<string, number>();
	private running = false;

	constructor(options: SamplerOptions) {
		this.o = options;
	}

	private calls(login: LoginId): number {
		let n = 0;
		for (const row of this.o.rows()) if (onLogin(row, login, this.o.lookup)) n += row.calls;
		return n;
	}

	/** A login was read, for whatever reason. */
	onRead(l: SubscriptionLimits): void {
		if (l.service !== "claude") return;
		this.callsAtRead.set(loginKey(l), this.calls(l));
		this.reads.set(loginKey(l), Date.parse(l.fetchedAt));
	}

	private due(login: SubscriptionLogin, now: number): boolean {
		if (login.service !== "claude" || (login.expires !== undefined && login.expires <= now)) return false;
		const key = loginKey(login);
		const last = this.reads.get(key);
		if (last === undefined) return true; // the first look since helmd started
		if (now - last < ACTIVE_SAMPLE_MS - EARLY_MS) return false;
		if (this.calls(login) !== this.callsAtRead.get(key)) return true;
		const on = this.o.store.get(login)?.current?.enabled === true;
		return on && now - last >= IDLE_SAMPLE_MS - EARLY_MS;
	}

	/** Read the logins that are due. */
	async tick(): Promise<void> {
		if (this.running || this.o.offline()) return;
		this.running = true;
		try {
			const now = this.o.now();
			for (const login of this.o.logins()) {
				if (!this.due(login, now)) continue;
				// The gate (`gate.ts`) decides whether it is asked about: an attempt is one that came back (`onRead`).
				await this.o.read(login);
			}
		} finally {
			this.running = false;
		}
	}
}
