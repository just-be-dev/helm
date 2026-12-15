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
	/** Part of `costUsd` covered by a subscription (API-equivalent, not billed). Absent from an older helmd. */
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
	/** Part of `costUsd` covered by a subscription. */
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
 * "billed at API rates: $1.20 · API-equivalent, covered by subscription: $4.87 · other: $0.10":
 * the split of a summary's cost by how it is paid for. Empty without the split (an older helmd)
 * or without cost.
 */
export function formatBillingLine(s: UsageSummaryResult): string {
	if (!s.byBilling || s.total.costUsd <= 0) return "";
	const get = (b: UsageBilling): number => s.byBilling?.find((x) => x.billing === b)?.costUsd ?? 0;
	const parts = [
		`billed at API rates: ${formatUsd(get("api"))}`,
		`API-equivalent, covered by subscription: ${formatUsd(get("subscription"))}`,
	];
	if (get("other") > 0) parts.push(`other (key from the environment, unknown): ${formatUsd(get("other"))}`);
	return parts.join(" · ");
}

/** A short cost for a status line: "$4.10", or "$0.20 API + $3.90 sub" when part is covered by a subscription. */
export function formatCostSplit(costUsd: number, subscriptionUsd: number | undefined): string {
	const sub = subscriptionUsd ?? 0;
	if (sub <= 0) return formatUsd(costUsd);
	const rest = Math.max(0, costUsd - sub);
	if (rest < 0.005) return `${formatUsd(sub)} sub`;
	return `${formatUsd(rest)} API + ${formatUsd(sub)} sub`;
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
		lines.push("", "No usage recorded in this range.");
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
			const label = s.trendUnit === "hour" ? `${p.start.slice(11)}:00` : p.start.slice(5);
			const bar = max > 0 ? "█".repeat(Math.round((p.costUsd / max) * 30)) : "";
			lines.push(`  ${padEnd(label, 6)} ${padStart(p.costUsd > 0 ? formatUsd(p.costUsd) : "·", 9)}  ${bar}`);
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
	/** `ok`: windows filled in. `expired`: the access token expired (Pi refreshes it the next time a model call uses it). `error`: the request failed. */
	status: Schema.Literals(["ok", "expired", "error"]),
	error: Schema.optionalKey(Schema.String),
	/** Active windows, shortest first. */
	windows: Schema.mutable(Schema.Array(SubscriptionWindow)),
	/** Pay-as-you-go credits past the plan limits, when enabled. */
	extraUsage: Schema.optionalKey(
		MutableStruct({
			usedUsd: Schema.Finite,
			limitUsd: Schema.Finite,
			utilization: Schema.Finite,
		}),
	),
	/** When the numbers were fetched (ISO). */
	fetchedAt: Schema.String,
}).annotate({ identifier: "SubscriptionLimits" });
export interface SubscriptionLimits extends Schema.Schema.Type<typeof SubscriptionLimits> {}

export const UsageLimitsParams = MutableStruct({
	/** Skip the cache (default: answers up to a minute old are reused). */
	refresh: Schema.optionalKey(Schema.Boolean),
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
		if (l.status === "expired") {
			lines.push("    login token expired; Pi refreshes it on the next call that uses it");
			continue;
		}
		if (l.status === "error") {
			lines.push(`    could not read limits: ${l.error ?? "unknown error"}`);
			continue;
		}
		if (l.windows.length === 0) lines.push("    no active limit windows reported");
		for (const w of l.windows) {
			const left = Math.max(0, 100 - w.utilization);
			const reset = formatResetIn(w.resetsAt, now);
			lines.push(
				`    ${padEnd(w.label, 16)} ${padStart(`${Math.round(left)}% left`, 9)}  (${Math.round(w.utilization)}% used${reset ? `, resets ${reset}` : ""})`,
			);
		}
		if (l.extraUsage)
			lines.push(
				`    ${padEnd("extra usage", 16)} ${formatUsd(l.extraUsage.usedUsd)} of ${formatUsd(l.extraUsage.limitUsd)} this month`,
			);
	}
	return `${lines.join("\n")}\n`;
}
