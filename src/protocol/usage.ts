/**
 * Spend analysis (`usage.summary`): what model spend went to, over a time range.
 *
 * helmd keeps a durable usage ledger (`$HELM_HOME/usage.jsonl`, see `src/daemon/usage/`). Its
 * source of truth is the Pi session files themselves: every assistant message carries its model,
 * token counts and cost, and every compaction (Helm's background summary or Pi's own) carries the
 * usage of the call that wrote it. helmd reads the new part of each session file (threads and the
 * Orchestrator) and appends compact hourly rows to the ledger, so totals survive archived threads,
 * deleted session files and the rotation of `events.jsonl`. Router classifier calls come from
 * `routing.jsonl`; the classifier reports no cost, so they count as calls at $0.
 *
 * Only the user's connections (dispatch, CLI, the Helm app) may call `usage.summary`.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";
import { formatHhmm, formatLocalTime } from "./time.ts";

/** Time ranges `usage.summary` accepts. Days are helmd's local days; `today` starts at local midnight. */
export const USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export const UsageRange = Schema.Literals(USAGE_RANGES).annotate({ identifier: "UsageRange" });
export type UsageRange = typeof UsageRange.Type;

export function isUsageRange(value: unknown): value is UsageRange {
	return typeof value === "string" && (USAGE_RANGES as readonly string[]).includes(value);
}

/**
 * What spend is attributed to:
 * - `dispatch`: the Orchestrator model (terminal Orchestrator and the app's hosted Orchestrator share its sessions);
 * - `agent`: agents' own turns;
 * - `thread`: threads' turns;
 * - `compaction`: context summaries (Helm's background compaction and Pi's own), in any session;
 * - `summary`: helmd's recent-work summaries (`work.recent`);
 * - `classifier`: the router's classifier calls (no cost data; counted as calls);
 * - `activity`: helmd's activity summaries of running threads (`models.activity`).
 */
export const USAGE_ROLES = ["dispatch", "agent", "thread", "compaction", "summary", "classifier", "activity"] as const;
export const UsageRole = Schema.Literals(USAGE_ROLES).annotate({ identifier: "UsageRole" });
export type UsageRole = typeof UsageRole.Type;

/**
 * How a model call is paid for, from the credential its provider had in the profile's `auth.json`
 * when helmd recorded it:
 * - `subscription`: a subscription login (`pi auth login`, OAuth: Claude Pro/Max, ChatGPT, …). The
 *   cost Pi reports is what the call would cost at API prices ("API-equivalent"); the
 *   subscription covers it.
 * - `api`: an API key, or a login that bills per call (OpenRouter): real spend at API rates.
 * - `other`: no stored credential (a key from the environment or `models.json`, a local model).
 */
export const USAGE_BILLING = ["subscription", "api", "other"] as const;
export const UsageBilling = Schema.Literals(USAGE_BILLING).annotate({ identifier: "UsageBilling" });
export type UsageBilling = typeof UsageBilling.Type;

/** Token counts and cost of a group of model calls. */
export const UsageTotals = MutableStruct({
	/** Model calls (assistant messages, summaries, classifier calls). */
	calls: Schema.Finite,
	/** Uncached input tokens. */
	inputTokens: Schema.Finite,
	outputTokens: Schema.Finite,
	cacheReadTokens: Schema.Finite,
	cacheWriteTokens: Schema.Finite,
	/** Everything at API prices: real spend and the API-equivalent of subscription calls. */
	costUsd: Schema.Finite,
	/** Part of `costUsd` that ran on a subscription login (API-equivalent dollars, not a bill). Absent from an older helmd. */
	subscriptionUsd: Schema.optionalKey(Schema.Finite),
	/** Part of `costUsd` billed at API rates (API keys). Absent from an older helmd. */
	apiUsd: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "UsageTotals" });
export interface UsageTotals extends Schema.Schema.Type<typeof UsageTotals> {}

export const UsageByBilling = MutableStruct({
	...UsageTotals.fields,
	billing: UsageBilling,
}).annotate({ identifier: "UsageByBilling" });
export interface UsageByBilling extends Schema.Schema.Type<typeof UsageByBilling> {}

export const UsageByRole = MutableStruct({
	...UsageTotals.fields,
	role: UsageRole,
}).annotate({ identifier: "UsageByRole" });
export interface UsageByRole extends Schema.Schema.Type<typeof UsageByRole> {}

export const UsageByModel = MutableStruct({
	...UsageTotals.fields,
	/** "provider/id", or "unknown". */
	model: Schema.String,
}).annotate({ identifier: "UsageByModel" });
export interface UsageByModel extends Schema.Schema.Type<typeof UsageByModel> {}

export const UsageByAgent = MutableStruct({
	...UsageTotals.fields,
	agentId: Schema.String,
	/** Absent when the agent no longer exists. */
	name: Schema.optionalKey(Schema.String),
	archived: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "UsageByAgent" });
export interface UsageByAgent extends Schema.Schema.Type<typeof UsageByAgent> {}

export const UsageByProfile = MutableStruct({
	...UsageTotals.fields,
	/** Profile id (`main` for agents without one, Orchestrator and its classifier). */
	profileId: Schema.String,
	/** Absent when the profile no longer exists. */
	name: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "UsageByProfile" });
export interface UsageByProfile extends Schema.Schema.Type<typeof UsageByProfile> {}

export const UsageByThread = MutableStruct({
	...UsageTotals.fields,
	threadId: Schema.String,
	agentId: Schema.String,
	role: Schema.Literals(["agent", "thread"]),
	/** Thread name; for an agent's own thread, the agent's name. Absent when the thread is gone. */
	name: Schema.optionalKey(Schema.String),
	kind: Schema.optionalKey(Schema.String),
	/** The thread's model now ("provider/id"). */
	model: Schema.optionalKey(Schema.String),
	state: Schema.optionalKey(Schema.String),
	archived: Schema.Boolean,
	/** Part of `costUsd` spent on compaction summaries of this thread. */
	compactionUsd: Schema.Finite,
}).annotate({ identifier: "UsageByThread" });
export interface UsageByThread extends Schema.Schema.Type<typeof UsageByThread> {}

/** One bar of the trend: a local day (`YYYY-MM-DD`), or an hour (`YYYY-MM-DDTHH`, local) for `today`. */
export const UsageTrendPoint = MutableStruct({
	start: Schema.String,
	costUsd: Schema.Finite,
	/** Part of `costUsd` that ran on a subscription login (API-equivalent). */
	subscriptionUsd: Schema.optionalKey(Schema.Finite),
	calls: Schema.Finite,
}).annotate({ identifier: "UsageTrendPoint" });
export interface UsageTrendPoint extends Schema.Schema.Type<typeof UsageTrendPoint> {}

export const UsageSummaryParams = MutableStruct({
	/** Default `7d`. */
	range: Schema.optionalKey(UsageRange),
	/** Rows of `byThread` (default 20, at most 200). */
	topThreads: Schema.optionalKey(Schema.Finite),
	/** Restrict to one agent (its threads, its compactions; no Orchestrator or classifier). */
	agentId: Schema.optionalKey(Schema.String),
	/**
	 * Restrict to the calls made on one profile's login (`main` includes Orchestrator and the
	 * router). `byProfile` then holds that profile alone. Ignored by an older helmd.
	 */
	profileId: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "UsageSummaryParams" });
export interface UsageSummaryParams extends Schema.Schema.Type<typeof UsageSummaryParams> {}

/**
 * Claude extra usage: credits spent past the plan's limits, as Anthropic reports them for the whole
 * account and month (it gives no split by call, model or agent). An amount in credits, not proof of
 * a cash payment, and never added to API-equivalent dollars.
 */
export const ExtraUsage = MutableStruct({
	/** Used this month. Absent when the answer does not say. */
	usedUsd: Schema.optionalKey(Schema.Finite),
	/** The monthly limit. Absent: no limit is set. */
	limitUsd: Schema.optionalKey(Schema.Finite),
	/** Percent of the limit used; absent without a limit. */
	utilization: Schema.optionalKey(Schema.Finite),
	/** `false`: off, so calls past the plan's limits are refused. Absent (an older helmd): on. */
	enabled: Schema.optionalKey(Schema.Boolean),
	/** Why it is off, in words ("out of credits"), when Anthropic says. */
	reason: Schema.optionalKey(Schema.String),
	/** Anthropic says the monthly limit is reached. */
	limitReached: Schema.optionalKey(Schema.Boolean),
	/** ISO 4217 code when it is not USD (the amounts are then in that currency). */
	currency: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ExtraUsage" });
export interface ExtraUsage extends Schema.Schema.Type<typeof ExtraUsage> {}

/** Extra usage added on one local day. */
export const ExtraUsageDay = MutableStruct({
	/** `YYYY-MM-DD`, helmd's local day. */
	day: Schema.String,
	addedUsd: Schema.Finite,
}).annotate({ identifier: "ExtraUsageDay" });
export interface ExtraUsageDay extends Schema.Schema.Type<typeof ExtraUsageDay> {}

/** Growth helmd saw only after a gap over midnight (it was down, the login expired, reads failed): the day is not known. */
export const ExtraUsageGap = MutableStruct({
	/** ISO: the last read before the growth, and the read that showed it. */
	from: Schema.String,
	to: Schema.String,
	addedUsd: Schema.Finite,
}).annotate({ identifier: "ExtraUsageGap" });
export interface ExtraUsageGap extends Schema.Schema.Type<typeof ExtraUsageGap> {}

/** An agent's estimated share of the growth. */
export const ExtraUsageShare = MutableStruct({
	/** Absent for Orchestrator and Helm's own calls. */
	agentId: Schema.optionalKey(Schema.String),
	name: Schema.String,
	estimatedUsd: Schema.Finite,
}).annotate({ identifier: "ExtraUsageShare" });
export interface ExtraUsageShare extends Schema.Schema.Type<typeof ExtraUsageShare> {}

/** What helmd recorded of one Claude login's extra usage (`src/daemon/usage/extra.ts`), within a summary's range. */
export const ExtraUsageHistory = MutableStruct({
	profileId: Schema.String,
	profileName: Schema.optionalKey(Schema.String),
	provider: Schema.String,
	account: Schema.optionalKey(Schema.String),
	/** The newest state read, and when (ISO). */
	current: ExtraUsage,
	asOf: Schema.String,
	/** ISO: the first read, a baseline. What was used before it has no day. */
	since: Schema.String,
	/** Seen added within the range: `days` plus `gaps`. */
	addedUsd: Schema.Finite,
	/** Days with growth, oldest first. */
	days: Schema.mutable(Schema.Array(ExtraUsageDay)),
	gaps: Schema.mutable(Schema.Array(ExtraUsageGap)),
	/**
	 * ESTIMATE: `addedUsd` split by API-equivalent cost over the agents whose calls on this login
	 * fell in the same hours. Highest first.
	 */
	byAgent: Schema.mutable(Schema.Array(ExtraUsageShare)),
	/** The part that grew while Helm logged no call on this login (the account is used elsewhere too). */
	unattributedUsd: Schema.Finite,
}).annotate({ identifier: "ExtraUsageHistory" });
export interface ExtraUsageHistory extends Schema.Schema.Type<typeof ExtraUsageHistory> {}

export const UsageSummaryResult = MutableStruct({
	range: UsageRange,
	/** The `profileId` filter of the request, when there was one. */
	profileId: Schema.optionalKey(Schema.String),
	/** ISO start of the range (absent for `all`). */
	since: Schema.optionalKey(Schema.String),
	/** ISO time the summary was made. */
	until: Schema.String,
	total: UsageTotals,
	/**
	 * Share of prompt tokens read from the cache: cacheRead / (input + cacheRead + cacheWrite).
	 * 0 when there were none.
	 */
	cacheReadShare: Schema.Finite,
	/** Every billing mode, in `USAGE_BILLING` order (zero rows included). Absent from an older helmd. */
	byBilling: Schema.optionalKey(Schema.mutable(Schema.Array(UsageByBilling))),
	/** Every role, in `USAGE_ROLES` order (zero rows included). */
	byRole: Schema.mutable(Schema.Array(UsageByRole)),
	/** By cost, highest first. */
	byModel: Schema.mutable(Schema.Array(UsageByModel)),
	/** By cost, highest first. */
	byAgent: Schema.mutable(Schema.Array(UsageByAgent)),
	/**
	 * By cost, highest first: usage under the profile whose login made the calls, recorded with
	 * each row; rows recorded before that count under the profile their agent uses now.
	 * Orchestrator and the router count under `main`. Absent from an older helmd.
	 */
	byProfile: Schema.optionalKey(Schema.mutable(Schema.Array(UsageByProfile))),
	/**
	 * Claude extra usage per login, in the range and profile asked for. Credits: not part of any
	 * total here. Absent with an `agentId` filter, without a recorded login, and from an older helmd.
	 */
	extraUsage: Schema.optionalKey(Schema.mutable(Schema.Array(ExtraUsageHistory))),
	/** The top threads by cost, highest first (`topThreads`). */
	byThread: Schema.mutable(Schema.Array(UsageByThread)),
	/** Threads with any usage in the range (`byThread` may be cut short). */
	threadCount: Schema.Finite,
	/** Hours for `today`, days otherwise (zero-filled, oldest first). */
	trendUnit: Schema.Literals(["hour", "day"]),
	trend: Schema.mutable(Schema.Array(UsageTrendPoint)),
	/** ISO time of the oldest usage the ledger holds (absent when empty). */
	firstAt: Schema.optionalKey(Schema.String),
	/** What the numbers do not include, in plain words. */
	notes: Schema.mutable(Schema.Array(Schema.String)),
}).annotate({ identifier: "UsageSummaryResult" });
export interface UsageSummaryResult extends Schema.Schema.Type<typeof UsageSummaryResult> {}

export function emptyUsageTotals(): UsageTotals {
	return {
		calls: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0,
		subscriptionUsd: 0,
		apiUsd: 0,
	};
}

/** cacheRead / (input + cacheRead + cacheWrite), 0 without prompt tokens. */
export function cacheReadShare(t: UsageTotals): number {
	const prompt = t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
	return prompt > 0 ? t.cacheReadTokens / prompt : 0;
}

// ---------------------------------------------------------------- text (helm costs, /costs)

/** "today", "last 7 days", … */
export function usageRangeLabel(range: UsageRange): string {
	switch (range) {
		case "today":
			return "today";
		case "7d":
			return "last 7 days";
		case "30d":
			return "last 30 days";
		default:
			return "all time";
	}
}

export function formatUsd(usd: number): string {
	if (usd === 0) return "$0";
	if (usd < 0.01) return "<$0.01";
	if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
	return `$${usd.toFixed(2)}`;
}

export function formatTokenCount(n: number): string {
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}

function calls(n: number): string {
	return `${n.toLocaleString("en-US")} ${n === 1 ? "call" : "calls"}`;
}

function percent(part: number, whole: number): string {
	if (whole <= 0 || part <= 0) return "";
	const p = (part / whole) * 100;
	return p < 1 ? "<1%" : `${Math.round(p)}%`;
}

/** "claude-opus-5-5" from "anthropic/claude-opus-5-5" (classifier paths keep their last part). */
export function shortModel(model: string): string {
	return model.slice(model.lastIndexOf("/") + 1);
}

const padEnd = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));
const padStart = (s: string, n: number): string => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const UsageTextOptions = MutableStruct({
	/** Rows of the agent and thread lists (default 5 and 10). */
	agents: Schema.optionalKey(Schema.Finite),
	threads: Schema.optionalKey(Schema.Finite),
	/** Leave out the by-day bars (Orchestrator's compact /costs). */
	trend: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "UsageTextOptions" });
export interface UsageTextOptions extends Schema.Schema.Type<typeof UsageTextOptions> {}

/**
 * "billed at API rates: $1.20 · on a subscription login (API-equivalent): $4.87 · other: $0.10":
 * the split of a summary's cost by how it is paid for. Empty without the split (an older helmd)
 * or without cost.
 */
export function formatBillingLine(s: UsageSummaryResult): string {
	if (!s.byBilling || s.total.costUsd <= 0) return "";
	const get = (b: UsageBilling): number => s.byBilling?.find((x) => x.billing === b)?.costUsd ?? 0;
	const parts = [
		`billed at API rates: ${formatUsd(get("api"))}`,
		`on a subscription login (API-equivalent): ${formatUsd(get("subscription"))}`,
	];
	if (get("other") > 0) parts.push(`other (key from the environment, unknown): ${formatUsd(get("other"))}`);
	return parts.join(" · ");
}

/** A short cost for a status line: "$4.10", or "$0.20 API + $3.90 sub" when part ran on a subscription login. */
export function formatCostSplit(costUsd: number, subscriptionUsd: number | undefined): string {
	const sub = subscriptionUsd ?? 0;
	if (sub <= 0) return formatUsd(costUsd);
	const rest = Math.max(0, costUsd - sub);
	if (rest < 0.005) return `${formatUsd(sub)} sub`;
	return `${formatUsd(rest)} API + ${formatUsd(sub)} sub`;
}

/** An extra-usage amount: "$12.50", or "12.50 EUR" for another currency. */
export function formatCredits(amount: number, currency?: string): string {
	return currency === undefined ? formatUsd(amount) : `${amount.toFixed(2)} ${currency}`;
}

/** "$117.22 this month, no monthly limit", "$12.50 of $50.00 this month", "off (out of credits)". */
export function formatExtraUsage(x: ExtraUsage): string {
	const money = (v: number): string => formatCredits(v, x.currency);
	const used = x.usedUsd === undefined ? undefined : money(x.usedUsd);
	if (x.enabled === false) {
		const off = `off${x.reason ? ` (${x.reason})` : ""}`;
		return used !== undefined && (x.usedUsd ?? 0) > 0 ? `${off}, ${used} used this month` : off;
	}
	if (used === undefined) return "on, amount unknown";
	if (x.limitUsd === undefined) return `${used} this month, no monthly limit`;
	return `${used} of ${money(x.limitUsd)} this month${x.limitReached ? ", limit reached" : ""}`;
}

/** A summary's extra-usage section, apart from the API-equivalent dollars. Empty without a recorded login. */
function extraUsageLines(s: UsageSummaryResult): string[] {
	const logins = s.extraUsage ?? [];
	if (logins.length === 0) return [];
	const lines = ["", "Claude extra usage (credits Anthropic reports for the account; not part of the costs above)"];
	for (const h of logins) {
		const money = (v: number): string => formatCredits(v, h.current.currency);
		const who = `${h.profileName ?? h.profileId}${h.account ? ` (${h.account})` : ""}`;
		lines.push(`  ${who}: ${formatExtraUsage(h.current)}, as of ${formatLocalTime(h.asOf)}`);
		if (h.addedUsd <= 0) {
			if (h.current.enabled !== false)
				lines.push(`    nothing added in this range (recorded since ${formatLocalTime(h.since)})`);
			continue;
		}
		lines.push(`    added in this range: ${money(h.addedUsd)} (recorded since ${formatLocalTime(h.since)})`);
		for (const d of h.days) lines.push(`      ${padEnd(d.day.slice(5), 6)} ${padStart(money(d.addedUsd), 9)}`);
		for (const g of h.gaps)
			lines.push(
				`      ${money(g.addedUsd)} between ${formatLocalTime(g.from)} and ${formatLocalTime(g.to)} (not read in between, so the day is unknown)`,
			);
		lines.push("    estimate by agent (split by API-equivalent cost of calls in the same hours)");
		for (const a of h.byAgent)
			lines.push(`      ${padEnd(cut(a.name, 30), 30)} ${padStart(`~${money(a.estimatedUsd)}`, 9)}`);
		if (h.unattributedUsd > 0)
			lines.push(
				`      ${padEnd("unattributed", 30)} ${padStart(`~${money(h.unattributedUsd)}`, 9)}  (no Helm calls then; the account may be used elsewhere)`,
			);
	}
	return lines;
}

/** A plain-text breakdown of a summary: `helm costs` and Orchestrator's `/costs`. */
export function formatUsageSummary(s: UsageSummaryResult, options: UsageTextOptions = {}): string {
	const t = s.total;
	const lines: string[] = [];
	const since = s.since ? ` (since ${s.since.slice(0, 10)})` : s.firstAt ? ` (since ${s.firstAt.slice(0, 10)})` : "";
	const id = s.profileId;
	const profile = id === undefined ? "" : `, profile ${s.byProfile?.find((p) => p.profileId === id)?.name ?? id}`;
	lines.push(
		`Costs, ${usageRangeLabel(s.range)}${profile}${since}: ${formatUsd(t.costUsd)} · ${t.calls.toLocaleString("en-US")} model calls · cache reads ${Math.round(s.cacheReadShare * 100)}% of prompt tokens`,
	);
	lines.push(
		`tokens: ${formatTokenCount(t.inputTokens)} in · ${formatTokenCount(t.outputTokens)} out · ${formatTokenCount(t.cacheReadTokens)} cache read · ${formatTokenCount(t.cacheWriteTokens)} cache write`,
	);
	const billing = formatBillingLine(s);
	if (billing) lines.push(billing);
	if (t.calls === 0) {
		lines.push("", "No usage recorded in this range.", ...extraUsageLines(s));
		return `${lines.join("\n")}\n`;
	}
	lines.push("", "By role");
	for (const r of [...s.byRole].sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls)) {
		if (r.calls === 0) continue;
		const cost = r.role === "classifier" && r.costUsd === 0 ? "—" : formatUsd(r.costUsd);
		const note = r.role === "classifier" && r.costUsd === 0 ? " (no cost data)" : "";
		lines.push(
			`  ${padEnd(r.role, 11)} ${padStart(cost, 9)}  ${padStart(percent(r.costUsd, t.costUsd), 4)}  ${padStart(calls(r.calls), 12)}${note}`,
		);
	}
	lines.push("", "By model");
	for (const m of s.byModel) {
		lines.push(
			`  ${padEnd(cut(m.model, 44), 44)} ${padStart(formatUsd(m.costUsd), 9)}  ${padStart(percent(m.costUsd, t.costUsd), 4)}  ${padStart(calls(m.calls), 12)}`,
		);
	}
	if (options.trend !== false && s.trend.length > 0) {
		lines.push("", s.trendUnit === "hour" ? "By hour" : "By day");
		const max = Math.max(...s.trend.map((p) => p.costUsd));
		const points = s.trend.length > 31 ? s.trend.slice(-31) : s.trend;
		if (points.length < s.trend.length) lines.push(`  (last ${points.length} of ${s.trend.length} days)`);
		for (const p of points) {
			const label = s.trendUnit === "hour" ? formatHhmm(`${p.start.slice(11)}:00`) : p.start.slice(5);
			const bar = max > 0 ? "█".repeat(Math.round((p.costUsd / max) * 30)) : "";
			lines.push(
				`  ${s.trendUnit === "hour" ? padStart(label, 8) : padEnd(label, 6)} ${padStart(p.costUsd > 0 ? formatUsd(p.costUsd) : "·", 9)}  ${bar}`,
			);
		}
	}
	const agents = s.byAgent.slice(0, options.agents ?? 5);
	if (agents.length > 0) {
		lines.push("", "Top agents");
		for (const c of agents) {
			const name = `${c.name ?? c.agentId}${c.archived ? " (archived)" : ""}`;
			lines.push(
				`  ${padEnd(cut(name, 30), 30)} ${padStart(formatUsd(c.costUsd), 9)}  ${padStart(percent(c.costUsd, t.costUsd), 4)}`,
			);
		}
	}
	const profiles = s.byProfile ?? [];
	if (profiles.length > 1 || (profiles.length === 1 && profiles[0]!.profileId !== "main")) {
		lines.push("", "By profile");
		for (const c of profiles) {
			lines.push(
				`  ${padEnd(cut(c.name ?? c.profileId, 30), 30)} ${padStart(formatUsd(c.costUsd), 9)}  ${padStart(percent(c.costUsd, t.costUsd), 4)}`,
			);
		}
	}
	lines.push(...extraUsageLines(s));
	const threads = s.byThread.slice(0, options.threads ?? 10);
	if (threads.length > 0) {
		lines.push("", `Top threads (${threads.length} of ${s.threadCount})`);
		for (const th of threads) {
			const what = th.role === "agent" ? "agent" : (th.kind ?? "thread");
			const facts = [what, th.model ? shortModel(th.model) : "", th.archived ? "archived" : (th.state ?? "")]
				.filter(Boolean)
				.join(" · ");
			lines.push(
				`  ${padStart(formatUsd(th.costUsd), 9)}  ${padEnd(cut(th.threadId, 22), 22)} ${padEnd(cut(th.name ?? "", 36), 36)} ${facts}`,
			);
		}
	}
	if (s.notes.length > 0) lines.push("", ...s.notes.map((n) => `note: ${n}`));
	return `${lines.map((l) => l.trimEnd()).join("\n")}\n`;
}

// ---------------------------------------------------------------- subscription limits (usage.limits)

/** One rate-limit window of a subscription: how much of it is used and when it starts over. */
export const SubscriptionWindow = MutableStruct({
	/** `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, … (the provider's names). */
	id: Schema.String,
	/** "5-hour", "weekly", "weekly (Opus)". */
	label: Schema.String,
	/** Used, 0–100. Left is `100 - utilization`. */
	utilization: Schema.Finite,
	/** When the window starts over (ISO); absent when the provider gives none. */
	resetsAt: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "SubscriptionWindow" });
export interface SubscriptionWindow extends Schema.Schema.Type<typeof SubscriptionWindow> {}

/** Why helmd does not ask the service about a login's limits now, and when it asks again. */
export const LimitsWaiting = MutableStruct({
	/** `rate_limited`: told to ask less often. `error`: it answered with an error. `network`: it was not reached. */
	reason: Schema.Literals(["rate_limited", "error", "network"]),
	/** ISO. helmd asks on the first read after it. */
	nextTryAt: Schema.String,
}).annotate({ identifier: "LimitsWaiting" });
export interface LimitsWaiting extends Schema.Schema.Type<typeof LimitsWaiting> {}

/**
 * The limits of one subscription login: a Claude Pro/Max or ChatGPT Plus/Pro (Codex) OAuth credential
 * in a profile's auth.json.
 */
export const SubscriptionLimits = MutableStruct({
	profileId: Schema.String,
	profileName: Schema.optionalKey(Schema.String),
	/** Pi's provider id of the credential (`anthropic`, `pi-sub-anthropic`, `openai-codex`, …). */
	provider: Schema.String,
	/** `claude` (Claude Pro/Max) or `chatgpt` (ChatGPT Plus/Pro, the Codex allowance). */
	service: Schema.Literals(["claude", "chatgpt"]),
	/** The login's account email, when auth.json records it. */
	account: Schema.optionalKey(Schema.String),
	/**
	 * `ok`: windows filled in. `expired`: the service refused the login (`access` is `refused`; a helmd
	 * without `access` also said it of a token merely past its time). `error`: no numbers.
	 */
	status: Schema.Literals(["ok", "expired", "error"]),
	error: Schema.optionalKey(Schema.String),
	/** Active windows, shortest first. */
	windows: Schema.mutable(Schema.Array(SubscriptionWindow)),
	/** Credits past the plan limits, on or off. Absent when the answer does not mention them (unknown, not $0). */
	extraUsage: Schema.optionalKey(ExtraUsage),
	/** When the numbers were fetched (ISO). Old while `waiting`. */
	fetchedAt: Schema.String,
	/** The last read failed. With numbers (`ok`) they are the last good ones; without, the status is `error`. */
	waiting: Schema.optionalKey(LimitsWaiting),
	/**
	 * Why helmd cannot ask with this login. `lapsed`: its short-lived access token is past its time; Pi
	 * renews it when the login is next used, and until then the numbers are the last good ones (`ok`) or
	 * none (`error`). `refused`: the service rejected it, sign in again. Absent when nothing is wrong.
	 */
	access: Schema.optionalKey(Schema.Literals(["lapsed", "refused"])),
	/** Helm made no calls on it lately, so it is read once an hour unless the user looks. */
	idle: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "SubscriptionLimits" });
export interface SubscriptionLimits extends Schema.Schema.Type<typeof SubscriptionLimits> {}

export const UsageLimitsParams = MutableStruct({
	/** Ask again when the numbers are over 2 minutes old. Never ends a wait (`waiting`). */
	refresh: Schema.optionalKey(Schema.Boolean),
	/**
	 * The user is looking at the numbers: ask for any login whose are over 5 minutes old. Without it that
	 * holds for logins in use only, and an idle one is asked about once an hour. Not for a timer's reads.
	 */
	look: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "UsageLimitsParams" });
export interface UsageLimitsParams extends Schema.Schema.Type<typeof UsageLimitsParams> {}

export const UsageLimitsResult = MutableStruct({
	logins: Schema.mutable(Schema.Array(SubscriptionLimits)),
}).annotate({ identifier: "UsageLimitsResult" });
export interface UsageLimitsResult extends Schema.Schema.Type<typeof UsageLimitsResult> {}

/** "in 3h 20m", "in 2d 4h", "now". */
export function formatResetIn(resetsAt: string | undefined, now: number = Date.now()): string {
	if (!resetsAt) return "";
	const ms = Date.parse(resetsAt) - now;
	if (Number.isNaN(ms)) return "";
	if (ms <= 60_000) return "now";
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `in ${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return minutes % 60 === 0 ? `in ${hours}h` : `in ${hours}h ${minutes % 60}m`;
	const days = Math.floor(hours / 24);
	return hours % 24 === 0 ? `in ${days}d` : `in ${days}d ${hours % 24}h`;
}

/** Numbers older than this say so, also when nothing is wrong: older than helmd lets them get. */
const OLD_LIMITS_MS = 15 * 60_000;
/** The same for an `idle` login, read once an hour. */
const OLD_IDLE_LIMITS_MS = 75 * 60_000;

const inWords = (ms: number): string => {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	return minutes < 60 ? `${minutes} min` : formatResetIn(new Date(ms).toISOString(), 0).slice(3);
};

/** "Claude is limiting how often we can check, next try in 8 min". Empty when nothing is wrong. */
export function limitsWaitingText(l: SubscriptionLimits, now: number = Date.now()): string {
	if (!l.waiting) return "";
	const name = serviceName(l.service);
	const { reason, nextTryAt } = l.waiting;
	const why =
		reason === "rate_limited"
			? `${name} is limiting how often we can check`
			: reason === "network"
				? `could not reach ${name}`
				: `${name} could not answer`;
	const left = Date.parse(nextTryAt) - now;
	return `${why}, next try ${left > 0 ? `in ${inWords(left)}` : "soon"}`;
}

/** Why a login whose access token is past its time has no numbers. */
export const LIMITS_LAPSED_TEXT = "they come when the login is next used";

/** Why a login shows no numbers. "sign in again" only when the service refused it. */
export function limitsMissingText(l: SubscriptionLimits, now: number = Date.now()): string {
	if (l.access === "refused") return "login expired, sign in again";
	// `expired` alone is an older helmd's, which does not say whether the login was refused.
	const why = l.status === "expired" ? LIMITS_LAPSED_TEXT : limitsWaitingText(l, now) || (l.error ?? "unknown error");
	return `no numbers yet: ${why}`;
}

/** "as of 12 min ago · Claude is limiting …" for old numbers. Empty when they are recent. */
export function limitsAgeText(l: SubscriptionLimits, now: number = Date.now()): string {
	const age = now - Date.parse(l.fetchedAt);
	if (
		l.status !== "ok" ||
		(!l.waiting && l.access !== "lapsed" && !(age >= (l.idle ? OLD_IDLE_LIMITS_MS : OLD_LIMITS_MS)))
	)
		return "";
	const why = l.access === "lapsed" ? "updates when the login is next used" : limitsWaitingText(l, now);
	return [`as of ${inWords(age)} ago`, why].filter(Boolean).join(" · ");
}

/** Whether a window started over since its numbers were read, so its use is not known. */
export function windowStartedOver(w: SubscriptionWindow, now: number = Date.now()): boolean {
	return w.resetsAt !== undefined && Date.parse(w.resetsAt) <= now;
}

/** The subscription's name: "Claude", "ChatGPT". */
export function serviceName(service: SubscriptionLimits["service"]): string {
	return service === "chatgpt" ? "ChatGPT" : "Claude";
}

/** Who a login is, for a heading: "Claude (you@example.com) · profile Main · pi-sub-anthropic". */
export function subscriptionLabel(l: SubscriptionLimits): string {
	const name = serviceName(l.service);
	const who = l.account ? `${name} (${l.account})` : name;
	return `${who} · profile ${l.profileName ?? l.profileId} · ${l.provider}`;
}

/** Plain-text remaining allowance: `helm costs`, `helm doctor`, Orchestrator's /costs. */
export function formatSubscriptionLimits(r: UsageLimitsResult, now: number = Date.now()): string {
	if (r.logins.length === 0) return "";
	const lines = ["Subscription allowance left"];
	for (const l of r.logins) {
		lines.push(`  ${subscriptionLabel(l)}`);
		if (l.status !== "ok") {
			lines.push(`    ${limitsMissingText(l, now)}`);
			continue;
		}
		const old = limitsAgeText(l, now);
		if (old) lines.push(`    ${old}`);
		if (l.windows.length === 0) lines.push("    no active limit windows reported");
		for (const w of l.windows) {
			if (windowStartedOver(w, now)) {
				lines.push(`    ${padEnd(w.label, 16)} started over, not checked since`);
				continue;
			}
			const left = Math.max(0, 100 - w.utilization);
			const reset = formatResetIn(w.resetsAt, now);
			lines.push(
				`    ${padEnd(w.label, 16)} ${padStart(`${Math.round(left)}% left`, 9)}  (${Math.round(w.utilization)}% used${reset ? `, resets ${reset}` : ""})`,
			);
		}
		if (l.extraUsage) lines.push(`    ${padEnd("extra usage", 16)} ${formatExtraUsage(l.extraUsage)}`);
	}
	return `${lines.join("\n")}\n`;
}
