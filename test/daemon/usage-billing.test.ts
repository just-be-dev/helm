/**
 * Billing modes and subscription limits: tagging ledger rows by the credential a provider ran on
 * (subscription login, API key, other), splitting summaries by it, the status-line formatter, and
 * `usage.limits` (parsing Anthropic's OAuth usage answer over a mock HTTP).
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { BillingResolver, billingOf, providerOf } from "../../src/daemon/usage/billing.ts";
import { sourceProfile, usagePlugin } from "../../src/daemon/usage/index.ts";
import { UsageLedger } from "../../src/daemon/usage/ledger.ts";
import {
	CLAUDE_USAGE_BETA,
	CHATGPT_USAGE_URL,
	CLAUDE_USAGE_URL,
	claudeLogins,
	type FetchLike,
	parseChatGptUsage,
	parseClaudeUsage,
	SubscriptionLimitsReader,
	subscriptionLogins,
} from "../../src/daemon/usage/limits.ts";
import { summarize } from "../../src/daemon/usage/summary.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { METHOD_ROLES } from "../../src/protocol/index.ts";
import {
	formatBillingLine,
	formatCostSplit,
	formatResetIn,
	formatSubscriptionLimits,
	type UsageLimitsResult,
} from "../../src/protocol/usage.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv } from "../helpers.ts";
import { neutralModel } from "../../src/protocol/provider-map.ts";

const SUB = "pi-sub-anthropic/claude-opus-5-5";
const KEY = "anthropic/claude-sonnet-5-5";
const ENV_ONLY = "openai/gpt-6";
const FAKE_TOKEN = "sk-ant-oat01-test-not-a-real-token";
const CHATGPT_TOKEN = "chatgpt-test-not-a-real-token";
/** A `wham/usage` answer recorded on 2026-12-15 (ids and email removed). */
const WHAM_ANSWER = {
	plan_type: "prolite",
	rate_limit: {
		allowed: true,
		limit_reached: false,
		primary_window: {
			used_percent: 3,
			limit_window_seconds: 604800,
			reset_after_seconds: 557638,
			reset_at: 1797896727,
		},
		secondary_window: null,
	},
	code_review_rate_limit: null,
	additional_rate_limits: null,
	credits: { has_credits: false, unlimited: false, overage_limit_reached: false, balance: "0" },
	spend_control: { reached: false, individual_limit: null },
	rate_limit_reached_type: null,
};

const jsonl = (entries: unknown[]): string => entries.map((e) => `${JSON.stringify(e)}\n`).join("");
function assistant(time: string, model: string, cost: number) {
	const [provider, id] = model.split("/");
	return {
		type: "message",
		id: `m-${Math.random().toString(36).slice(2, 8)}`,
		timestamp: time,
		message: {
			role: "assistant",
			provider,
			model: id,
			usage: { input: 10, output: 100, cacheRead: 1000, cacheWrite: 50, totalTokens: 1160, cost: { total: cost } },
		},
	};
}
function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}
const noLookup = { getThread: () => undefined, getAgent: () => undefined };

/** A Pi agent dir with a subscription login for pi-sub-anthropic and an API key for anthropic. */
function agentDir(home: string, extra: Record<string, unknown> = {}): string {
	const dir = join(home, "pi-agent");
	write(
		join(dir, "auth.json"),
		JSON.stringify({
			"pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, refresh: "r", expires: Date.now() + 3_600_000 },
			anthropic: { type: "api_key", key: "sk-ant-api-test" },
			...extra,
		}),
	);
	return dir;
}

describe("usage billing: which credential paid", () => {
	it("maps auth.json credential types to billing modes", () => {
		const auth = {
			"pi-sub-anthropic": { type: "oauth" },
			anthropic: { type: "api_key" },
			openrouter: { type: "oauth" },
			odd: { type: "something" },
		};
		assert.equal(billingOf(auth, "pi-sub-anthropic"), "subscription");
		assert.equal(billingOf(auth, "anthropic"), "api");
		assert.equal(billingOf(auth, "openrouter"), "api", "OpenRouter's login mints a metered key");
		assert.equal(billingOf(auth, "odd"), "other");
		assert.equal(billingOf(auth, "openai"), "other", "no stored credential: a key from the environment");
		assert.equal(billingOf(undefined, "anthropic"), "other");
		assert.equal(providerOf(SUB), "pi-sub-anthropic");
		assert.equal(providerOf("bare"), "bare");
	});

	it("re-reads a profile's auth.json when it changes", () => {
		const { home, cleanup } = tempHome("helm-bill-");
		try {
			const dir = agentDir(home);
			const resolver = new BillingResolver(helmPaths(home), { PI_CODING_AGENT_DIR: dir }, () => undefined);
			assert.equal(resolver.billing(undefined, KEY), "api");
			write(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "x", refresh: "y" } }));
			assert.equal(resolver.billing("board", KEY), "subscription");
		} finally {
			cleanup();
		}
	});
});

describe("usage billing: ledger rows and summaries", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-billsum-"));
	});
	afterEach(() => cleanup());

	it("tags each row by billing mode and splits totals, breakdowns and the trend", () => {
		const paths = helmPaths(home);
		const now = new Date().toISOString();
		write(
			join(home, "agents", "board", "sessions", "board-1.jsonl"),
			jsonl([assistant(now, SUB, 4), assistant(now, SUB, 0.5), assistant(now, KEY, 1), assistant(now, ENV_ONLY, 0.25)]),
		);
		const resolver = new BillingResolver(paths, { PI_CODING_AGENT_DIR: agentDir(home) }, () => undefined);
		const ledger = new UsageLedger(paths, { billing: (c, m) => resolver.billing(c, m) });
		ledger.scan();
		const rows = [...ledger.rows()];
		assert.deepEqual(
			new Set(rows.map((r) => `${r.model}:${r.billing}`)),
			new Set([`${SUB}:subscription`, `${KEY}:api`, `${ENV_ONLY}:other`]),
		);

		const line = readFileSync(paths.usage, "utf8").trim().split("\n").at(-1)!;
		assert.ok(line.includes('"subscription"]'), "the billing mode is written as the tuple's last field");
		assert.ok(!line.includes(FAKE_TOKEN) && !line.includes("sk-ant-api"), "no secret reaches the ledger");

		const s = summarize(ledger.rows(), noLookup, { range: "today" });
		assert.equal(s.total.costUsd, 5.75);
		assert.equal(s.total.subscriptionUsd, 4.5);
		assert.equal(s.total.apiUsd, 1);
		assert.deepEqual(
			s.byBilling?.map((b) => [b.billing, b.calls, b.costUsd]),
			[
				["subscription", 2, 4.5],
				["api", 1, 1],
				["other", 1, 0.25],
			],
		);
		assert.equal(s.byModel.find((m) => m.model === neutralModel(SUB))?.subscriptionUsd, 4.5);
		assert.equal(
			s.trend.reduce((sum, p) => sum + (p.subscriptionUsd ?? 0), 0),
			4.5,
		);
		assert.equal(
			formatBillingLine(s),
			"billed at API rates: $1.00 · on a subscription login (API-equivalent): $4.50 · other (key from the environment, unknown): $0.25",
		);

		// Reloaded from usage.jsonl, the tags survive without a resolver.
		const reloaded = summarize(new UsageLedger(paths).rows(), noLookup, { range: "today" });
		assert.equal(reloaded.total.subscriptionUsd, 4.5);
	});

	it("resolves rows written before the tag existed when they are read", () => {
		const paths = helmPaths(home);
		const hour = new Date().toISOString().slice(0, 13);
		const old = {
			src: "agents/board/sessions/board-1.jsonl",
			to: 10,
			seen: [],
			c: "board",
			t: "board-1",
			r: "thread",
			rows: [
				[hour, SUB, "turn", 2, 10, 10, 0, 0, 3],
				[hour, KEY, "turn", 1, 10, 10, 0, 0, 1],
			],
		};
		write(paths.usage, `${JSON.stringify(old)}\n`);
		const untagged = summarize(new UsageLedger(paths).rows(), noLookup, { range: "today" });
		assert.equal(untagged.byBilling?.find((b) => b.billing === "other")?.costUsd, 4, "no resolver: other");
		const resolver = new BillingResolver(paths, { PI_CODING_AGENT_DIR: agentDir(home) }, () => undefined);
		const ledger = new UsageLedger(paths, { billing: (c, m) => resolver.billing(c, m) });
		const s = summarize(ledger.rows(), noLookup, { range: "today" });
		assert.equal(s.total.subscriptionUsd, 3);
		assert.equal(s.total.apiUsd, 1);
	});

	it("tags rows with the profile whose login made them; a later move keeps them there", () => {
		const paths = helmPaths(home);
		const env = { PI_CODING_AGENT_DIR: agentDir(home) };
		// Warp's own login: a subscription for anthropic, nothing for pi-sub-anthropic.
		write(join(home, "profiles", "warp", "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "x" } }));
		const session = join(home, "agents", "warp", "sessions", "warp-agent.jsonl");
		const now = new Date().toISOString();
		let current = "main";
		const lookup = {
			getThread: () => undefined,
			getAgent: (id: string) =>
				id === "warp" ? ({ name: "Warp", state: "idle", profile: current } as never) : undefined,
		};
		const resolver = new BillingResolver(paths, env, () => current);
		const ledger = new UsageLedger(paths, {
			billing: (a, m, p) => resolver.billing(a, m, p),
			profile: (o) => resolver.profile(o.agentId),
		});
		// On Main, the agent ran on Main's pi-sub-anthropic login.
		write(session, jsonl([assistant(now, SUB, 2)]));
		ledger.scan();
		// Moved to Warp, its next run used Warp's anthropic login.
		current = "warp";
		write(session, jsonl([assistant(now, SUB, 2), assistant(now, KEY, 3)]));
		ledger.scan();

		const rows = [...ledger.rows()].map((r) => `${r.model}:${r.profile}:${r.billing}`).sort();
		assert.deepEqual(rows, [`${KEY}:warp:subscription`, `${SUB}:main:subscription`]);
		const s = summarize(ledger.rows(), lookup, { range: "today" });
		assert.deepEqual(
			s.byProfile?.map((p) => [p.profileId, p.costUsd]),
			[
				["warp", 3],
				["main", 2],
			],
		);
		const warp = summarize(ledger.rows(), lookup, { range: "today", profileId: "warp" });
		assert.equal(warp.total.costUsd, 3);
		assert.deepEqual(
			warp.byProfile?.map((p) => p.profileId),
			["warp"],
		);
		assert.equal(summarize(ledger.rows(), lookup, { range: "today", profileId: "main" }).total.costUsd, 2);

		// The tags survive a reload; an untagged row of before counts under the agent's profile now.
		const hour = now.slice(0, 13);
		const old = {
			src: "agents/warp/sessions/old.jsonl",
			to: 1,
			c: "warp",
			r: "agent",
			rows: [[hour, KEY, "turn", 1, 0, 0, 0, 0, 7]],
		};
		write(paths.usage, `${readFileSync(paths.usage, "utf8")}${JSON.stringify(old)}\n`);
		const reloaded = summarize(new UsageLedger(paths).rows(), lookup, { range: "today" });
		assert.deepEqual(
			reloaded.byProfile?.map((p) => [p.profileId, p.costUsd]),
			[
				["warp", 10],
				["main", 2],
			],
		);
	});

	it("rows of a run that ended after the agent moved count under the login its Pi was started on", () => {
		// The warp agent was created on Main and moved to Warp while its first run was going.
		const resolver = { profile: () => "warp" };
		const threads = new Map<string, { profile?: string }>([["warp-agent", { profile: "main" }]]);
		const store = { getThread: (id: string) => threads.get(id) };
		const owner = { role: "agent" as const, agentId: "warp", threadId: "warp-agent" };
		assert.equal(sourceProfile(owner, store, resolver), "main");
		// Its next Pi starts on Warp.
		threads.set("warp-agent", { profile: "warp" });
		assert.equal(sourceProfile(owner, store, resolver), "warp");
		// Sources without a thread record (the work summarizer, older threads): the agent's profile.
		assert.equal(sourceProfile({ role: "agent", agentId: "warp" }, store, resolver), "warp");
		assert.equal(sourceProfile({ ...owner, threadId: "old" }, store, resolver), "warp");
	});

	it("status lines say what a subscription covers", () => {
		assert.equal(formatCostSplit(4.1, undefined), "$4.10");
		assert.equal(formatCostSplit(4.1, 0), "$4.10");
		assert.equal(formatCostSplit(4.1, 4.1), "$4.10 sub");
		assert.equal(formatCostSplit(4.1, 3.9), "$0.20 API + $3.90 sub");
	});
});

/** A fetch that answers from a function and records what it was asked (without keeping tokens around). */
function mockFetch(answer: (auth: string) => { status: number; body?: unknown } | Error) {
	const calls: Array<{ url: string; headers: Record<string, string> }> = [];
	const fetch: FetchLike = async (url, init) => {
		calls.push({ url, headers: init.headers });
		const a = answer(init.headers.authorization ?? "");
		if (a instanceof Error) throw a;
		return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
	};
	return { fetch, calls };
}

const USAGE_ANSWER = {
	five_hour: { utilization: 42, resets_at: "2026-11-25T20:20:00.123456+00:00" },
	seven_day: { utilization: 8, resets_at: "2026-11-29T22:59:59.727870+00:00", limit_dollars: null },
	seven_day_opus: null,
	seven_day_sonnet: { utilization: 3, resets_at: null },
	extra_usage: { is_enabled: false, disabled_reason: "out_of_credits" },
	limits: [{ kind: "weekly_all", percent: 8 }],
};

describe("usage limits: Claude and ChatGPT subscription allowance", () => {
	it("parses the OAuth usage answer leniently", () => {
		const parsed = parseClaudeUsage(USAGE_ANSWER);
		assert.deepEqual(parsed.windows, [
			{ id: "five_hour", label: "5-hour", utilization: 42, resetsAt: "2026-11-25T20:20:00.123Z" },
			{ id: "seven_day", label: "weekly", utilization: 8, resetsAt: "2026-11-29T22:59:59.727Z" },
			{ id: "seven_day_sonnet", label: "weekly (Sonnet)", utilization: 3 },
		]);
		assert.deepEqual(parsed.extraUsage, { enabled: false, reason: "out of credits" });
		const extra = parseClaudeUsage({
			extra_usage: { is_enabled: true, used_credits: 1250, monthly_limit: 5000, utilization: 25 },
			seven_day_new_thing: { utilization: 150 },
		});
		assert.deepEqual(extra.extraUsage, { enabled: true, usedUsd: 12.5, limitUsd: 50, utilization: 25 });
		assert.deepEqual(extra.windows, [{ id: "seven_day_new_thing", label: "seven day new thing", utilization: 100 }]);
		assert.throws(() => parseClaudeUsage([1]));
		assert.deepEqual(parseClaudeUsage({}).windows, []);
	});

	it("finds Claude subscription logins only", () => {
		const logins = claudeLogins(
			{
				"pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, expires: 5, email: "me@example.com" },
				anthropic: { type: "api_key", key: "sk-ant-api" },
				"github-copilot": { type: "oauth", access: "gho_x" },
				openai: { type: "oauth" },
			},
			"main",
			"Main",
		);
		assert.deepEqual(
			logins.map((l) => [l.provider, l.account, l.expires, l.profileName]),
			[["pi-sub-anthropic", "me@example.com", 5, "Main"]],
		);
		assert.equal(claudeLogins({ anthropic: { type: "oauth", access: "any" } }, "main").length, 1);
		assert.deepEqual(claudeLogins(null, "main"), []);
	});

	it("finds ChatGPT (Codex) logins next to Claude ones", () => {
		const jwt = (claims: unknown) =>
			`eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
		const logins = subscriptionLogins(
			{
				"openai-codex": { type: "oauth", access: CHATGPT_TOKEN, accountId: "acct-1", expires: 7 },
				"my-codex": { type: "oauth", access: jwt({ iss: "https://auth.openai.com" }), accountId: "acct-2" },
				"helm-cloudflare-oauth": { type: "oauth", access: "cf-token", accountId: "cf-account" },
				other: { type: "oauth", access: jwt({ iss: "https://example.com" }), accountId: "x" },
				"pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, accountId: "anthropic-account" },
			},
			"main",
			"Main",
		);
		assert.deepEqual(
			logins.map((l) => [l.service, l.provider, l.accountId]),
			[
				["chatgpt", "my-codex", "acct-2"],
				["chatgpt", "openai-codex", "acct-1"],
				["claude", "pi-sub-anthropic", undefined],
			],
		);
		// Without an account id the endpoint cannot be asked.
		assert.deepEqual(subscriptionLogins({ "openai-codex": { type: "oauth", access: CHATGPT_TOKEN } }, "main"), []);
		assert.equal(
			claudeLogins({ "openai-codex": { type: "oauth", access: CHATGPT_TOKEN, accountId: "a" } }, "main").length,
			0,
		);
	});

	it("parses a wham/usage answer into windows", () => {
		assert.deepEqual(parseChatGptUsage(WHAM_ANSWER).windows, [
			{ id: "seven_day", label: "weekly", utilization: 3, resetsAt: "2026-12-21T23:45:27.000Z" },
		]);
		const both = parseChatGptUsage({
			rate_limit: {
				primary_window: { used_percent: 61, limit_window_seconds: 604800, reset_at: 1798000000 },
				secondary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 1797900000 },
			},
			additional_rate_limits: [
				{
					limit_name: "GPT-6 Astra",
					rate_limit: { primary_window: { used_percent: 140, limit_window_seconds: 2592000, reset_at: 0 } },
				},
			],
		});
		assert.deepEqual(
			both.windows.map((w) => [w.id, w.label, w.utilization, w.resetsAt !== undefined]),
			[
				["five_hour", "5-hour", 12, true],
				["seven_day", "weekly", 61, true],
				["30_day_gpt_6_astra", "30-day (GPT-6 Astra)", 100, false],
			],
		);
		assert.deepEqual(parseChatGptUsage({ rate_limit: null }).windows, []);
		assert.throws(() => parseChatGptUsage("nope"));
	});

	it("reads a ChatGPT login from wham/usage with its account id", async () => {
		const { home, cleanup } = tempHome("helm-lim-");
		try {
			const paths = helmPaths(home);
			const dir = join(home, "pi-agent");
			const now = Date.parse("2026-12-15T12:51:29Z");
			write(
				join(dir, "auth.json"),
				JSON.stringify({
					"openai-codex": { type: "oauth", access: CHATGPT_TOKEN, accountId: "acct-1", expires: now + 3_600_000 },
					"pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, expires: now + 3_600_000 },
				}),
			);
			const mock = mockFetch((auth) => ({
				status: 200,
				body: auth.includes(CHATGPT_TOKEN) ? WHAM_ANSWER : USAGE_ANSWER,
			}));
			const r = await new SubscriptionLimitsReader(paths, {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: mock.fetch,
				now: () => now,
			}).read();
			assert.deepEqual(
				r.logins.map((l) => [l.service, l.provider, l.status, l.windows.length]),
				[
					["chatgpt", "openai-codex", "ok", 1],
					["claude", "pi-sub-anthropic", "ok", 3],
				],
			);
			const call = mock.calls.find((c) => c.url === CHATGPT_USAGE_URL)!;
			assert.equal(call.headers["chatgpt-account-id"], "acct-1");
			assert.equal(call.headers.authorization, `Bearer ${CHATGPT_TOKEN}`);
			assert.equal(call.headers["anthropic-beta"], undefined);
			assert.ok(!JSON.stringify(r).includes(CHATGPT_TOKEN), "the token never leaves helmd");
			const text = formatSubscriptionLimits(r, now);
			assert.match(
				text,
				/\n {2}ChatGPT · profile Main · openai-codex\n {4}weekly\s+97% left {2}\(3% used, resets in 6d 10h\)/,
			);

			// Past its `expires`: no request.
			const stale = mockFetch(() => ({ status: 200, body: WHAM_ANSWER }));
			const later = await new SubscriptionLimitsReader(paths, {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: stale.fetch,
				now: () => now + 7_200_000,
			}).read();
			assert.equal(later.logins[0]?.access, "lapsed");
			assert.equal(stale.calls.length, 0);
		} finally {
			cleanup();
		}
	});

	it("asks the endpoint per login, caches, and reports expiry and errors without the token", async () => {
		const { home, cleanup } = tempHome("helm-lim-");
		try {
			const paths = helmPaths(home);
			const dir = agentDir(home);
			const mock = mockFetch(() => ({ status: 200, body: USAGE_ANSWER }));
			let now = Date.parse("2026-11-25T17:00:00Z");
			const reader = new SubscriptionLimitsReader(paths, {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: mock.fetch,
				now: () => now,
			});
			// The token's expiry is in real time; make it valid at the fake now.
			write(
				join(dir, "auth.json"),
				JSON.stringify({ "pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, expires: now + 3_600_000 } }),
			);
			const r = await reader.read();
			assert.equal(r.logins.length, 1);
			const l = r.logins[0]!;
			assert.equal(l.status, "ok");
			assert.equal(l.profileId, "main");
			assert.equal(l.provider, "pi-sub-anthropic");
			assert.deepEqual(
				l.windows.map((w) => [w.label, w.utilization]),
				[
					["5-hour", 42],
					["weekly", 8],
					["weekly (Sonnet)", 3],
				],
			);
			assert.equal(mock.calls.length, 1);
			assert.equal(mock.calls[0]!.url, CLAUDE_USAGE_URL);
			assert.equal(mock.calls[0]!.headers["anthropic-beta"], CLAUDE_USAGE_BETA);
			assert.equal(mock.calls[0]!.headers.authorization, `Bearer ${FAKE_TOKEN}`);
			assert.ok(!JSON.stringify(r).includes(FAKE_TOKEN), "the token never leaves helmd");

			await reader.read();
			assert.equal(mock.calls.length, 1, "cached");
			await reader.read({ refresh: true });
			assert.equal(mock.calls.length, 1, "refresh too, right after a read");
			now += 2 * 60_000;
			await reader.read();
			assert.equal(mock.calls.length, 1);
			await reader.read({ refresh: true });
			assert.equal(mock.calls.length, 2, "refresh asks sooner");
			now += 5 * 60_000;
			await reader.read();
			assert.equal(mock.calls.length, 3, "numbers get old");

			const text = formatSubscriptionLimits(r, Date.parse("2026-11-25T17:00:00Z"));
			assert.match(text, /^Subscription allowance left\n {2}Claude · profile Main · pi-sub-anthropic\n/);
			assert.match(text, /5-hour\s+58% left {2}\(42% used, resets in 3h 20m\)/);
			assert.match(text, /weekly\s+92% left {2}\(8% used, resets in 4d 6h\)/);

			// Each with nothing remembered from the reads above.
			let n = 0;
			const apart = () => ({ ...paths, usageLimits: join(home, `limits-${n++}.json`) });
			// 401: the service refused the login.
			const expiredFetch = mockFetch(() => ({ status: 401, body: { error: "x" } }));
			const r401 = await new SubscriptionLimitsReader(apart(), {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: expiredFetch.fetch,
				now: () => now,
			}).read();
			assert.equal(r401.logins[0]?.status, "expired");
			assert.equal(r401.logins[0]?.access, "refused");

			const failing = mockFetch(() => new Error("connect ECONNREFUSED"));
			const rErr = await new SubscriptionLimitsReader(apart(), {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: failing.fetch,
				now: () => now,
			}).read();
			assert.equal(rErr.logins[0]?.status, "error");
			assert.equal(rErr.logins[0]?.error, "could not reach Claude, next try in 2 min");
			assert.match(formatSubscriptionLimits(rErr, now), /no numbers yet: could not reach Claude, next try in 2 min/);

			// A token past its expiry is not sent at all.
			write(
				join(dir, "auth.json"),
				JSON.stringify({ "pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, expires: now - 1 } }),
			);
			const quiet = mockFetch(() => ({ status: 200, body: USAGE_ANSWER }));
			const rOld = await new SubscriptionLimitsReader(apart(), {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: quiet.fetch,
				now: () => now,
			}).read();
			assert.equal(rOld.logins[0]?.access, "lapsed");
			assert.equal(quiet.calls.length, 0);
		} finally {
			cleanup();
		}
	});

	it("offline: keeps the last numbers and tells helmd's network monitor, quietly", async () => {
		const { home, cleanup } = tempHome("helm-limoff-");
		try {
			const paths = helmPaths(home);
			const dir = agentDir(home);
			let offline = false;
			const mock = mockFetch(() =>
				offline
					? new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.anthropic.com") })
					: { status: 200, body: USAGE_ANSWER },
			);
			let now = Date.parse("2026-11-25T17:00:00Z");
			const reported: unknown[] = [];
			const reader = new SubscriptionLimitsReader(paths, {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: mock.fetch,
				now: () => now,
				onNetworkError: (error) => reported.push(error),
			});
			write(
				join(dir, "auth.json"),
				JSON.stringify({ "pi-sub-anthropic": { type: "oauth", access: FAKE_TOKEN, expires: now + 3_600_000 } }),
			);
			assert.equal((await reader.read()).logins[0]?.status, "ok");
			offline = true;
			now += 5 * 60_000;
			const r = await reader.read();
			assert.equal(r.logins[0]?.status, "ok", "the cached numbers, not an error");
			assert.equal(r.logins[0]?.windows[0]?.utilization, 42);
			assert.equal(r.logins[0]?.waiting?.reason, "network");
			assert.equal(reported.length, 1);
		} finally {
			cleanup();
		}
	});

	it("covers every profile's logins, once per token", async () => {
		const { home, cleanup } = tempHome("helm-lim2-");
		try {
			const paths = helmPaths(home);
			const dir = agentDir(home);
			const stamp = new Date().toISOString();
			write(
				join(home, "profiles", "profiles.json"),
				JSON.stringify({
					version: 1,
					defaultId: "main",
					profiles: [
						{ id: "main", name: "Main", createdAt: stamp, updatedAt: stamp },
						{ id: "work", name: "Work", createdAt: stamp, updatedAt: stamp },
						{ id: "copy", name: "Copy", createdAt: stamp, updatedAt: stamp },
					],
				}),
			);
			write(
				join(home, "profiles", "work", "auth.json"),
				JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-work", expires: Date.now() + 60_000 } }),
			);
			write(join(home, "profiles", "copy", "auth.json"), readFileSync(join(dir, "auth.json"), "utf8"));
			const seen: string[] = [];
			const mock = mockFetch((auth) => {
				seen.push(auth === `Bearer ${FAKE_TOKEN}` ? "main" : "work");
				return { status: 200, body: { five_hour: { utilization: auth.includes("work") ? 90 : 10 } } };
			});
			const r = await new SubscriptionLimitsReader(paths, {
				env: { PI_CODING_AGENT_DIR: dir },
				fetch: mock.fetch,
			}).read();
			assert.deepEqual(
				r.logins.map((l) => [l.profileId, l.provider, l.windows[0]?.utilization]),
				[
					["main", "pi-sub-anthropic", 10],
					["work", "anthropic", 90],
				],
			);
			assert.deepEqual(seen.sort(), ["main", "work"]);
		} finally {
			cleanup();
		}
	});

	it("formats time to a reset", () => {
		const now = Date.parse("2026-11-25T17:00:00Z");
		assert.equal(formatResetIn(undefined, now), "");
		assert.equal(formatResetIn("nonsense", now), "");
		assert.equal(formatResetIn("2026-11-25T16:00:00Z", now), "now");
		assert.equal(formatResetIn("2026-11-25T17:45:00Z", now), "in 45m");
		assert.equal(formatResetIn("2026-11-25T20:00:00Z", now), "in 3h");
		assert.equal(formatResetIn("2026-11-28T21:00:00Z", now), "in 3d 4h");
		const empty: UsageLimitsResult = { logins: [] };
		assert.equal(formatSubscriptionLimits(empty), "");
	});
});

describe("usage limits: usage.limits in helmd", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-limd-"));
	});
	afterEach(async () => {
		await client?.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		client = undefined;
		cleanup();
	});

	it("answers the user's clients with each login's windows", async () => {
		assert.deepEqual([...METHOD_ROLES["usage.limits"]].sort(), ["cli", "dispatch"]);
		const env = { ...testEnv(home), PI_CODING_AGENT_DIR: agentDir(home) };
		const mock = mockFetch(() => ({ status: 200, body: USAGE_ANSWER }));
		daemon = await startDaemon({
			home,
			env,
			plugins: [usagePlugin({ intervalMs: 0, env, fetch: mock.fetch })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
		const r = await client.request("usage.limits", {});
		assert.equal(r.logins.length, 1);
		assert.equal(r.logins[0]?.windows[0]?.label, "5-hour");
		await assert.rejects(client.request("usage.limits", { refresh: "yes" as unknown as boolean }));
	});
});
