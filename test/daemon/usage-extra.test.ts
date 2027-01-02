/**
 * Claude extra usage: reading its state (no limit, off, missing), the growth record (baseline, days,
 * gaps, month reset), the two notices, the estimate by agent, and the sampling, over fake fetches.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import {
	ACTIVE_SAMPLE_MS,
	addedBetween,
	attribute,
	byDay,
	ExtraUsageSampler,
	ExtraUsageStore,
	IDLE_SAMPLE_MS,
	loginKey,
} from "../../src/daemon/usage/extra.ts";
import { usagePlugin } from "../../src/daemon/usage/index.ts";
import type { OwnedRow } from "../../src/daemon/usage/ledger.ts";
import { parseClaudeUsage, type SubscriptionLogin } from "../../src/daemon/usage/limits.ts";
import { localDay, type SummaryLookup, summarize } from "../../src/daemon/usage/summary.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmEvent } from "../../src/protocol/events.ts";
import type { Agent } from "../../src/protocol/model.ts";
import {
	type ExtraUsage,
	formatExtraUsage,
	formatSubscriptionLimits,
	formatUsageSummary,
	type SubscriptionLimits,
} from "../../src/protocol/usage.ts";
import { tempHome, testEnv } from "../helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Local noon, mid-month, so days and months hold in any time zone. */
const NOON = new Date(2026, 10, 18, 12).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();

/** The `extra_usage` objects seen on 2026-12-22. */
const ON_NO_LIMIT = {
	is_enabled: true,
	monthly_limit: null,
	used_credits: 11722.0,
	utilization: null,
	currency: "USD",
	decimal_places: 2,
	disabled_reason: null,
	user_disabled: false,
	spend_limit_reached: false,
	credits_can_pay: "unknown",
	credits_ever_enabled: true,
	daily: null,
	weekly: null,
};
const OFF = {
	...ON_NO_LIMIT,
	is_enabled: false,
	monthly_limit: 10000,
	used_credits: 0,
	utilization: 0,
	disabled_reason: "out_of_credits",
};

const ON = (usedUsd: number): ExtraUsage => ({ enabled: true, usedUsd });
function read(at: number, extraUsage?: ExtraUsage, over: Partial<SubscriptionLimits> = {}): SubscriptionLimits {
	return {
		profileId: "main",
		profileName: "Main",
		provider: "anthropic",
		service: "claude",
		status: "ok",
		windows: [],
		fetchedAt: iso(at),
		...(extraUsage ? { extraUsage } : {}),
		...over,
	};
}
const weekly = (utilization: number, resetsAt?: number) => [
	{ id: "seven_day", label: "weekly", utilization, ...(resetsAt === undefined ? {} : { resetsAt: iso(resetsAt) }) },
];
function row(at: number, agentId: string | undefined, costUsd: number, over: Partial<OwnedRow> = {}): OwnedRow {
	return {
		hour: iso(at).slice(0, 13),
		model: "anthropic/claude-opus-5-5",
		kind: "turn",
		calls: 1,
		inputTokens: 1,
		outputTokens: 1,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd,
		billing: "subscription",
		profile: "main",
		role: agentId === undefined ? "dispatch" : "agent",
		...(agentId === undefined ? {} : { agentId }),
		...over,
	};
}
const lookup: SummaryLookup = {
	getThread: () => undefined,
	// SAFETY: summaries read an agent's name, state and profile only.
	getAgent: (id) => (id === "board" ? ({ id, name: "Board", state: "active" } as unknown as Agent) : undefined),
};

describe("extra usage: state", () => {
	it("tells no limit from a $0 limit, and reads why it is off", () => {
		const on = parseClaudeUsage({ extra_usage: ON_NO_LIMIT }).extraUsage;
		assert.deepEqual(on, { enabled: true, usedUsd: 117.22 });
		assert.equal(formatExtraUsage(on!), "$117.22 this month, no monthly limit");
		const zero = parseClaudeUsage({ extra_usage: { ...ON_NO_LIMIT, monthly_limit: 0 } }).extraUsage;
		assert.equal(formatExtraUsage(zero!), "$117.22 of $0 this month");
		const off = parseClaudeUsage({ extra_usage: OFF }).extraUsage;
		assert.deepEqual(off, {
			enabled: false,
			usedUsd: 0,
			limitUsd: 100,
			utilization: 0,
			reason: "out of credits",
		});
		assert.equal(formatExtraUsage(off!), "off (out of credits)");
		const yen = parseClaudeUsage({
			extra_usage: { is_enabled: true, used_credits: 500, decimal_places: 0, currency: "JPY" },
		}).extraUsage;
		assert.equal(formatExtraUsage(yen!), "500.00 JPY this month, no monthly limit");
	});

	it("says nothing when the answer has no extra usage, and unknown without an amount", () => {
		const parsed = parseClaudeUsage({ five_hour: { utilization: 1 }, spend: { utilization: 3, used: 1 } });
		assert.equal(parsed.extraUsage, undefined);
		assert.deepEqual(
			parsed.windows.map((w) => w.id),
			["five_hour"],
			"the spend object is not a limit window",
		);
		assert.doesNotMatch(formatSubscriptionLimits({ logins: [read(NOON)] }), /extra usage/);
		assert.equal(
			formatExtraUsage(parseClaudeUsage({ extra_usage: { is_enabled: true } }).extraUsage!),
			"on, amount unknown",
		);
	});
});

describe("extra usage: growth record", () => {
	let home: string;
	let cleanup: () => void;
	let path: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-extra-"));
		path = join(home, "extra-usage.json");
	});
	afterEach(() => cleanup());
	const history = (s: ExtraUsageStore, now: number, rows: OwnedRow[] = [], profileId?: string) =>
		s.history(rows, lookup, { range: "30d", ...(profileId ? { profileId } : {}) }, now);

	it("takes the first read as a baseline and adds growth to its day", () => {
		const s = new ExtraUsageStore(path);
		assert.deepEqual(s.record(read(NOON, ON(117.22))), []);
		let [h] = history(s, NOON);
		assert.equal(h?.addedUsd, 0, "what was used before the first read is not today's");
		assert.equal(h?.since, iso(NOON));
		s.record(read(NOON + 10 * MIN, ON(118.22)));
		s.record(read(NOON + 20 * MIN, ON(120)));
		s.record(read(NOON + DAY, ON(120)));
		s.record(read(NOON + DAY + 10 * MIN, ON(121)));
		[h] = history(s, NOON + DAY + HOUR);
		assert.deepEqual(h?.days, [
			{ day: localDay(NOON), addedUsd: 2.78 },
			{ day: localDay(NOON + DAY), addedUsd: 1 },
		]);
		assert.deepEqual(h?.gaps, []);
		assert.equal(h?.addedUsd, 3.78);
		const today = s.history([], lookup, { range: "today" }, NOON + DAY + HOUR);
		assert.equal(today[0]?.addedUsd, 1, "the range narrows it");
	});

	it("says when growth spans a gap instead of picking a day", () => {
		const s = new ExtraUsageStore(path);
		s.record(read(NOON, ON(10)));
		s.record(read(NOON + 2 * DAY, ON(15)));
		const [h] = history(s, NOON + 2 * DAY);
		assert.deepEqual(h?.days, []);
		assert.deepEqual(h?.gaps, [{ from: iso(NOON), to: iso(NOON + 2 * DAY), addedUsd: 5 }]);
		assert.equal(h?.addedUsd, 5);
		// A long gap within one day still has a known day; a short one over midnight counts where it was seen.
		const same = byDay([{ from: iso(NOON), to: iso(NOON + 5 * HOUR), added: 1 }]);
		assert.deepEqual(same, { days: [{ day: localDay(NOON), addedUsd: 1 }], gaps: [] });
		const midnight = new Date(2026, 10, 19).getTime();
		const night = byDay([{ from: iso(midnight - 5 * MIN), to: iso(midnight + 5 * MIN), added: 1 }]);
		assert.deepEqual(night.days, [{ day: localDay(midnight), addedUsd: 1 }]);
	});

	it("does not end a span on a read without an amount or a failed one", () => {
		const s = new ExtraUsageStore(path);
		s.record(read(NOON, ON(10)));
		s.record(read(NOON + DAY));
		s.record(read(NOON + DAY, undefined, { status: "expired" }));
		s.record(read(NOON + DAY, undefined, { status: "error" }));
		s.record(read(NOON + 2 * DAY, ON(11)));
		assert.equal(history(s, NOON + 2 * DAY)[0]?.gaps[0]?.from, iso(NOON));
	});

	it("starts a new period when the month resets, never negative spend", () => {
		const end = new Date(2026, 10, 30, 12).getTime();
		const s = new ExtraUsageStore(path);
		s.record(read(end, ON(117)));
		s.record(read(end + DAY, ON(3)));
		s.record(read(end + DAY + 10 * MIN, ON(4)));
		const [h] = history(s, end + DAY + HOUR);
		assert.equal(h?.addedUsd, 4, "3 since the reset, then 1");
		assert.equal(h?.current.usedUsd, 4);
		assert.equal(h?.gaps[0]?.addedUsd, 3);
		assert.equal(addedBetween(117, 0, iso(end), iso(end + DAY)), 0);
		assert.equal(addedBetween(117, 110, iso(NOON), iso(NOON + HOUR)), 0, "a drop within a month is a correction");
	});

	it("writes on change and hourly, survives a restart, and keeps a broken file aside", () => {
		const s = new ExtraUsageStore(path);
		s.record(read(NOON, ON(10)));
		const first = readFileSync(path, "utf8");
		s.record(read(NOON + 10 * MIN, ON(10)));
		assert.equal(readFileSync(path, "utf8"), first, "nothing changed: not written");
		s.record(read(NOON + 61 * MIN, ON(10)));
		assert.notEqual(readFileSync(path, "utf8"), first, "the coverage is, hourly");
		s.record(read(NOON + 70 * MIN, ON(10)));
		s.flush();
		const again = new ExtraUsageStore(path);
		again.record(read(NOON + 2 * DAY, ON(12)));
		assert.equal(history(again, NOON + 2 * DAY)[0]?.gaps[0]?.from, iso(NOON + 70 * MIN));
		writeFileSync(path, "{ nope");
		assert.deepEqual(history(new ExtraUsageStore(path), NOON), []);
		assert.ok(existsSync(`${path}.bad`));
	});

	it("keeps two profiles, and two accounts of one, apart", () => {
		const s = new ExtraUsageStore(path);
		const work = { profileId: "work", profileName: "Work" };
		s.record(read(NOON, ON(10)));
		s.record(read(NOON, ON(200), work));
		s.record(read(NOON + 10 * MIN, ON(11)));
		s.record(read(NOON + 10 * MIN, ON(205), work));
		s.record(read(NOON + 20 * MIN, ON(900), { account: "other@example.com" }));
		const rows = [row(NOON, "board", 1), row(NOON, "docs", 1, { profile: "work" })];
		const all = history(s, NOON + HOUR, rows);
		assert.deepEqual(
			all.map((h) => [h.profileId, h.account, h.addedUsd, h.byAgent.map((a) => a.name)]),
			[
				["work", undefined, 5, ["docs"]],
				["main", undefined, 1, ["Board"]],
				["main", "other@example.com", 0, []],
			],
		);
		assert.deepEqual(
			history(s, NOON + HOUR, rows, "work").map((h) => h.profileId),
			["work"],
		);
	});
});

describe("extra usage: estimate by agent", () => {
	it("splits each rise by cost in its hours and leaves the rest unattributed", () => {
		const login = { profileId: "main", provider: "anthropic" };
		const rises = [
			{ from: iso(NOON), to: iso(NOON + 10 * MIN), added: 8 },
			{ from: iso(NOON + 3 * HOUR), to: iso(NOON + 3 * HOUR + 10 * MIN), added: 2 },
		];
		const rows = [
			row(NOON, "board", 3),
			row(NOON, "docs", 0.5),
			row(NOON, undefined, 0.5),
			// None of these are calls on the login in a rising hour.
			row(NOON + HOUR, "docs", 50),
			row(NOON, "docs", 50, { profile: "work" }),
			row(NOON, "docs", 50, { billing: "api" }),
			row(NOON, "docs", 50, { model: "openai-codex/gpt-6" }),
		];
		assert.deepEqual(attribute(rises, rows, login, lookup), {
			byAgent: [
				{ agentId: "board", name: "Board", estimatedUsd: 6 },
				{ agentId: "docs", name: "docs", estimatedUsd: 1 },
				{ name: "Orchestrator", estimatedUsd: 1 },
			],
			unattributedUsd: 2,
		});
	});

	it("prints apart from the API-equivalent dollars, labelled an estimate", () => {
		const s = summarize([row(NOON, "board", 3)], lookup, { range: "7d" }, NOON + HOUR);
		s.extraUsage = [
			{
				profileId: "main",
				profileName: "Main",
				provider: "anthropic",
				current: { enabled: true, usedUsd: 117.22 },
				asOf: iso(NOON),
				since: iso(NOON - 2 * DAY),
				addedUsd: 6,
				days: [{ day: localDay(NOON), addedUsd: 4 }],
				gaps: [{ from: iso(NOON - 2 * DAY), to: iso(NOON - DAY), addedUsd: 2 }],
				byAgent: [{ agentId: "board", name: "Board", estimatedUsd: 4 }],
				unattributedUsd: 2,
			},
		];
		const text = formatUsageSummary(s);
		assert.match(text, /^Costs, last 7 days.*: \$3\.00 /u, "credits are not in the total");
		assert.match(text, /Main: \$117\.22 this month, no monthly limit, as of Nov 18 12:00 PM/);
		assert.match(text, /added in this range: \$6\.00/);
		assert.match(text, /11-18 +\$4\.00/);
		assert.match(text, /\$2\.00 between Nov 16 12:00 PM and Nov 17 12:00 PM \(not read in between/);
		assert.match(text, /estimate by agent[^\n]*\n +Board +~\$4\.00\n +unattributed +~\$2\.00/);
		assert.doesNotMatch(text, /covered by|not billed/);
	});
});

describe("extra usage: notices", () => {
	let home: string;
	let cleanup: () => void;
	let path: string;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-extran-"));
		path = join(home, "extra-usage.json");
	});
	afterEach(() => cleanup());

	it("tells once per rising episode, also over a restart", () => {
		const s = new ExtraUsageStore(path);
		assert.deepEqual(s.record(read(NOON, ON(10))), []);
		const [n, ...rest] = s.record(read(NOON + 10 * MIN, ON(12)));
		assert.deepEqual(rest, []);
		assert.equal(n?.notice, "extra_usage_rising");
		assert.match(
			n!.text,
			/^Claude on Main: extra usage is rising, \+\$2\.00 since Nov 18 12:00 PM \(now \$12\.00 this month/,
		);
		assert.deepEqual(s.record(read(NOON + 20 * MIN, ON(13))), []);
		const again = new ExtraUsageStore(path);
		assert.deepEqual(again.record(read(NOON + 5 * HOUR, ON(14))), [], "still the same episode");
		assert.deepEqual(again.record(read(NOON + 11 * HOUR, ON(14))), []);
		assert.equal(again.record(read(NOON + 11 * HOUR + 10 * MIN, ON(15))).length, 1, "quiet for 6 h: a new one");
	});

	it("tells once per weekly reset, and says refused when extra usage is off", () => {
		const reset = NOON + 3 * DAY;
		const off = parseClaudeUsage({ extra_usage: OFF }).extraUsage;
		const s = new ExtraUsageStore(path);
		assert.deepEqual(s.record(read(NOON, off, { windows: weekly(99, reset) })), []);
		const [n] = s.record(read(NOON + 10 * MIN, off, { windows: weekly(100, reset) }));
		assert.equal(n?.notice, "allowance_out");
		assert.match(n!.text, /^Claude on Main: weekly allowance used up, .* Resets Nov 21 12:00 PM\.$/);
		assert.match(n!.text, /extra usage off \(out of credits\): calls that need it will likely be refused, not charged/);
		const again = new ExtraUsageStore(path);
		assert.deepEqual(again.record(read(NOON + 20 * MIN, off, { windows: weekly(100, reset + 900) })), []);
		const next = again.record(read(reset + DAY, ON(5), { windows: weekly(100, reset + 7 * DAY) }));
		assert.match(next[0]!.text, /extra usage on: further calls can use credits/);
		const five = [{ id: "five_hour", label: "5-hour", utilization: 100 }];
		assert.deepEqual(again.record(read(reset + 2 * DAY, ON(5), { windows: five })), [], "weekly windows only");
	});

	it("claims neither charge nor refusal when it cannot tell, and refusal at the limit", () => {
		const s = new ExtraUsageStore(path);
		assert.match(s.record(read(NOON, undefined, { windows: weekly(100) }))[0]!.text, /could not read whether/);
		assert.deepEqual(s.record(read(NOON + HOUR, undefined, { windows: weekly(100) })), []);
		s.record(read(NOON + 2 * HOUR, undefined, { windows: weekly(1) }));
		const full = { ...ON(50), limitUsd: 50 };
		assert.match(s.record(read(NOON + 3 * HOUR, full, { windows: weekly(100) }))[0]!.text, /limit reached.*refused/);
	});
});

describe("extra usage: sampling", () => {
	it("reads often while Helm calls, hourly while extra usage is on, else not at all", async () => {
		const { home, cleanup } = tempHome("helm-extras-");
		try {
			let now = NOON;
			let offline = false;
			let calls = 1;
			const login = (over: Partial<SubscriptionLogin>): SubscriptionLogin => ({
				profileId: "main",
				provider: "anthropic",
				service: "claude",
				access: "x",
				...over,
			});
			const logins = [
				login({}),
				login({ profileId: "off" }),
				login({ profileId: "expired", expires: NOON - 1 }),
				login({ provider: "openai-codex", service: "chatgpt" }),
			];
			const reads: string[] = [];
			const store = new ExtraUsageStore(join(home, "x.json"));
			const sampler = new ExtraUsageSampler({
				store,
				logins: () => logins,
				read: async (l) => {
					reads.push(loginKey(l).split("|")[0]!);
					const r = read(now, l.profileId === "off" ? { enabled: false, usedUsd: 0 } : ON(1), {
						profileId: l.profileId,
					});
					store.record(r);
					sampler.onRead(r);
				},
				rows: () => [
					row(NOON, "board", 1, { calls, profile: "main" }),
					row(NOON, "board", 1, { calls, profile: "off" }),
				],
				lookup,
				offline: () => offline,
				now: () => now,
			});
			const tick = async (ms: number): Promise<string[]> => {
				now += ms;
				reads.length = 0;
				await sampler.tick();
				return [...reads];
			};
			assert.deepEqual(await tick(0), ["main", "off"], "a first look; expired and ChatGPT logins never");
			assert.deepEqual(await tick(ACTIVE_SAMPLE_MS), [], "no calls since");
			calls = 2;
			assert.deepEqual(await tick(MIN), ["main", "off"]);
			calls = 3;
			assert.deepEqual(await tick(ACTIVE_SAMPLE_MS - 5 * MIN), [], "not sooner than the interval");
			assert.deepEqual(await tick(5 * MIN - 1), ["main", "off"], "a tick a moment early still counts");
			assert.deepEqual(await tick(IDLE_SAMPLE_MS), ["main"], "idle: only where extra usage is on");
			offline = true;
			calls = 4;
			assert.deepEqual(await tick(DAY), []);
		} finally {
			cleanup();
		}
	});

	it("records and warns in helmd without a costs view, and once over a restart", async () => {
		const { home, cleanup } = tempHome("helm-extrad-");
		let daemon: RunningDaemon | undefined;
		let client: HelmClient | undefined;
		try {
			const env = { ...testEnv(home), PI_CODING_AGENT_DIR: join(home, "pi-agent") };
			const auth = join(home, "pi-agent", "auth.json");
			mkdirSync(dirname(auth), { recursive: true });
			writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-fake" } }));
			let now = Date.now();
			let used = 11722;
			let run: () => Promise<void> = async () => {};
			const start = () =>
				startDaemon({
					home,
					env,
					plugins: [
						usagePlugin({
							intervalMs: 0,
							env,
							now: () => now,
							fetch: async () => ({
								ok: true,
								status: 200,
								json: async () => ({
									seven_day: { utilization: 100, resets_at: iso(NOON + 400 * DAY) },
									extra_usage: { ...ON_NO_LIMIT, used_credits: used },
								}),
							}),
							onReady: (_ledger, tick) => {
								run = tick;
							},
						}),
					],
					logger: createMemoryLogger(),
					piChildFactory: new FakePiWorld().factory,
				});
			const notices = (): string[] =>
				readFileSync(join(home, "events.jsonl"), "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l) as HelmEvent)
					.flatMap((e) => (e.type === "usage.notice" ? [e.notice] : []));
			daemon = await start();
			await run();
			assert.deepEqual(notices(), ["allowance_out"]);
			await daemon.shutdown("restart");
			daemon = await start();
			now += HOUR; // the restart keeps the numbers until they are due: an hour for a login not in use
			used += 300;
			await run();
			assert.deepEqual(notices(), ["allowance_out", "extra_usage_rising"]);
			client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
			const s = await client.request("usage.summary", { range: "30d" });
			assert.equal(s.extraUsage?.[0]?.profileName, "Main");
			assert.equal(s.extraUsage?.[0]?.addedUsd, 3);
			assert.equal(s.extraUsage?.[0]?.unattributedUsd, 3);
			assert.equal(s.total.costUsd, 0);
			assert.equal((await client.request("usage.summary", { profileId: "work" })).extraUsage, undefined);
			assert.equal((await client.request("usage.summary", { agentId: "board" })).extraUsage, undefined);
			assert.doesNotMatch(readFileSync(join(home, "extra-usage.json"), "utf8"), /sk-ant/);
		} finally {
			await client?.close();
			await daemon?.shutdown("test done");
			cleanup();
		}
	});
});
