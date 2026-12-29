/**
 * `usage.summary`: ledger rows aggregated over a range, by role, model, agent, thread and time.
 */

import type { Agent, Thread } from "../../protocol/model.ts";
import {
	cacheReadShare,
	emptyUsageTotals,
	USAGE_BILLING,
	USAGE_ROLES,
	type UsageBilling,
	type UsageByAgent,
	type UsageByModel,
	type UsageByProfile,
	type UsageByThread,
	type UsageRange,
	type UsageRole,
	type UsageSummaryParams,
	type UsageSummaryResult,
	type UsageTotals,
	type UsageTrendPoint,
} from "../../protocol/usage.ts";
import type { OwnedRow } from "./ledger.ts";
import { neutralModel } from "../../protocol/provider-map.ts";

export const DEFAULT_TOP_THREADS = 20;
export const MAX_TOP_THREADS = 200;

/** What a summary looks threads and agents up in (the store). */
export interface SummaryLookup {
	getThread(threadId: string): Thread | undefined;
	getAgent(agentId: string): Agent | undefined;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local day `YYYY-MM-DD` of a time. */
export function localDay(ms: number): string {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local hour `YYYY-MM-DDTHH` of a time. */
export function localHour(ms: number): string {
	return `${localDay(ms)}T${pad(new Date(ms).getHours())}`;
}

/** Local midnight `daysBack` days before the day of `now`. */
function midnight(now: number, daysBack: number): number {
	const d = new Date(now);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack).getTime();
}

/** Start of a range (ms), undefined for `all`. */
export function rangeStart(range: UsageRange, now: number): number | undefined {
	switch (range) {
		case "today":
			return midnight(now, 0);
		case "7d":
			return midnight(now, 6);
		case "30d":
			return midnight(now, 29);
		default:
			return undefined;
	}
}

/** The role a row is attributed to. */
export function roleOf(row: OwnedRow): UsageRole {
	if (row.kind === "compaction") return "compaction";
	if (row.kind === "classifier") return "classifier";
	return row.role;
}

/** The profile whose login made a row's calls when recorded; older rows count under the agent's profile now. */
export function profileOf(row: OwnedRow, lookup: SummaryLookup): string {
	return row.profile ?? (row.agentId !== undefined ? lookup.getAgent(row.agentId)?.profile : undefined) ?? "main";
}

const warnedRoles = new Set<string>();
/** A role no bucket exists for (a ledger value from an older or newer Helm): counted in the total only, logged once. */
function warnUnknownRole(role: string): void {
	if (warnedRoles.has(role)) return;
	warnedRoles.add(role);
	console.warn(`helm usage: unknown role ${JSON.stringify(role)} left out of the by-role totals`);
}

function add(t: UsageTotals, r: OwnedRow): void {
	t.calls += r.calls;
	t.inputTokens += r.inputTokens;
	t.outputTokens += r.outputTokens;
	t.cacheReadTokens += r.cacheReadTokens;
	t.cacheWriteTokens += r.cacheWriteTokens;
	t.costUsd += r.costUsd;
	if (r.billing === "subscription") t.subscriptionUsd = (t.subscriptionUsd ?? 0) + r.costUsd;
	else if (r.billing === "api") t.apiUsd = (t.apiUsd ?? 0) + r.costUsd;
}

const hourStart = (hour: string): number => Date.parse(`${hour}:00:00.000Z`);
const byCost = <T extends UsageTotals>(a: T, b: T): number => b.costUsd - a.costUsd || b.calls - a.calls;

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

function round<T extends UsageTotals>(t: T): T {
	t.costUsd = round6(t.costUsd);
	t.subscriptionUsd = round6(t.subscriptionUsd ?? 0);
	t.apiUsd = round6(t.apiUsd ?? 0);
	return t;
}

/** Trend buckets of a range: local hours since midnight for `today`, local days otherwise. */
function trendKeys(unit: "hour" | "day", start: number, now: number): string[] {
	const keys: string[] = [];
	if (unit === "hour") {
		for (let t = start; t <= now; t += 3600_000) keys.push(localHour(t));
		return [...new Set(keys)];
	}
	const last = localDay(now);
	// Step by calendar day at local noon, so a DST change never skips or repeats a day.
	const first = new Date(start);
	for (let i = 0; i < 4000; i++) {
		const day = localDay(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i, 12).getTime());
		keys.push(day);
		if (day >= last) break;
	}
	return keys;
}

export function summarize(
	rows: Iterable<OwnedRow>,
	lookup: SummaryLookup,
	params: UsageSummaryParams = {},
	now: number = Date.now(),
): UsageSummaryResult {
	const range = params.range ?? "7d";
	const top = Math.min(Math.max(1, Math.floor(params.topThreads ?? DEFAULT_TOP_THREADS)), MAX_TOP_THREADS);
	const since = rangeStart(range, now);
	const total = emptyUsageTotals();
	const roles = new Map<UsageRole, UsageTotals>(USAGE_ROLES.map((r) => [r, emptyUsageTotals()]));
	const billings = new Map<UsageBilling, UsageTotals>(USAGE_BILLING.map((b) => [b, emptyUsageTotals()]));
	const models = new Map<string, UsageByModel>();
	const agents = new Map<string, UsageByAgent>();
	const profiles = new Map<string, UsageByProfile>();
	const threads = new Map<string, UsageByThread>();
	const trend = new Map<string, UsageTrendPoint>();
	const unit = range === "today" ? "hour" : "day";
	let first: number | undefined;
	let classifierCalls = 0;

	const inRange: OwnedRow[] = [];
	for (const row of rows) {
		if (params.agentId !== undefined && row.agentId !== params.agentId) continue;
		if (params.profileId !== undefined && profileOf(row, lookup) !== params.profileId) continue;
		const at = hourStart(row.hour);
		if (Number.isNaN(at)) continue;
		if (first === undefined || at < first) first = at;
		if (since !== undefined && at < since) continue;
		inRange.push(row);
	}
	const trendStart = since ?? (first !== undefined ? midnight(first, 0) : midnight(now, 0));
	for (const key of trendKeys(unit, trendStart, now))
		trend.set(key, { start: key, costUsd: 0, subscriptionUsd: 0, calls: 0 });

	for (const row of inRange) {
		add(total, row);
		const role = roleOf(row);
		const roleTotals = roles.get(role);
		if (roleTotals) add(roleTotals, row);
		else warnUnknownRole(role);
		add(billings.get(row.billing ?? "other")!, row);
		if (role === "classifier") classifierCalls += row.calls;
		// One line per Claude model, whichever login ran it.
		const model = neutralModel(row.model);
		let m = models.get(model);
		if (!m) {
			m = { model, ...emptyUsageTotals() };
			models.set(model, m);
		}
		add(m, row);
		const profileId = profileOf(row, lookup);
		let ch = profiles.get(profileId);
		if (!ch) {
			ch = { profileId, ...emptyUsageTotals() };
			profiles.set(profileId, ch);
		}
		add(ch, row);
		if (row.agentId !== undefined) {
			let c = agents.get(row.agentId);
			if (!c) {
				c = { agentId: row.agentId, ...emptyUsageTotals() };
				const agent = lookup.getAgent(row.agentId);
				if (agent) {
					c.name = agent.name;
					c.archived = agent.state === "archived";
				}
				agents.set(row.agentId, c);
			}
			add(c, row);
		}
		if (row.threadId !== undefined && row.agentId !== undefined) {
			let t = threads.get(row.threadId);
			if (!t) {
				const thread = lookup.getThread(row.threadId);
				const role = thread?.role ?? (row.role === "agent" ? "agent" : "thread");
				t = {
					threadId: row.threadId,
					agentId: row.agentId,
					role,
					archived: thread ? thread.archivedAt !== undefined || thread.state === "archived" : false,
					compactionUsd: 0,
					...emptyUsageTotals(),
				};
				if (thread) {
					t.name = role === "agent" ? (lookup.getAgent(row.agentId)?.name ?? thread.name) : thread.name;
					if (thread.kind) t.kind = thread.kind;
					t.model = neutralModel(`${thread.model.provider}/${thread.model.id}`);
					t.state = thread.state;
				}
				threads.set(row.threadId, t);
			}
			add(t, row);
			if (row.kind === "compaction") t.compactionUsd += row.costUsd;
		}
		const key = unit === "hour" ? localHour(hourStart(row.hour)) : localDay(hourStart(row.hour));
		let p = trend.get(key);
		if (!p) {
			p = { start: key, costUsd: 0, subscriptionUsd: 0, calls: 0 };
			trend.set(key, p);
		}
		p.costUsd += row.costUsd;
		if (row.billing === "subscription") p.subscriptionUsd = (p.subscriptionUsd ?? 0) + row.costUsd;
		p.calls += row.calls;
	}

	const notes: string[] = [];
	if (classifierCalls > 0) {
		notes.push(
			`The router classifier reports no cost: its ${classifierCalls} call${classifierCalls === 1 ? "" : "s"} count as $0.`,
		);
	}
	if ((billings.get("subscription")?.costUsd ?? 0) > 0) {
		notes.push(
			"Calls on a subscription login (Claude Pro/Max, ChatGPT) are priced at API rates (API-equivalent), which is not a bill. Whether a call drew on the plan's allowance or on extra usage is not known per call.",
		);
	}
	notes.push(
		"Background summaries discarded before they were saved (a session switch or stop mid-summary) are not counted.",
	);

	const result: UsageSummaryResult = {
		range,
		until: new Date(now).toISOString(),
		total: round(total),
		cacheReadShare: cacheReadShare(total),
		byBilling: USAGE_BILLING.map((billing) => round({ billing, ...billings.get(billing)! })),
		byRole: USAGE_ROLES.map((role) => round({ role, ...roles.get(role)! })),
		byModel: [...models.values()].map(round).sort(byCost),
		byAgent: [...agents.values()].map(round).sort(byCost),
		byProfile: [...profiles.values()].map(round).sort(byCost),
		byThread: [...threads.values()]
			.map((t) => {
				t.compactionUsd = Math.round(t.compactionUsd * 1e6) / 1e6;
				return round(t);
			})
			.sort(byCost)
			.slice(0, top),
		threadCount: threads.size,
		trendUnit: unit,
		trend: [...trend.values()]
			.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
			.map((p) => ({ ...p, costUsd: round6(p.costUsd), subscriptionUsd: round6(p.subscriptionUsd ?? 0) })),
		notes,
	};
	if (params.profileId !== undefined) result.profileId = params.profileId;
	if (since !== undefined) result.since = new Date(since).toISOString();
	if (first !== undefined) result.firstAt = new Date(first).toISOString();
	return result;
}
