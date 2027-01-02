/** How many requests a simulated day sends, for a login in use, an idle one and one the user looks at. */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";
import { type FetchLike, SubscriptionLimitsReader, type SubscriptionLogin } from "../../src/daemon/usage/limits.ts";
import type { RenewOutcome } from "../../src/daemon/usage/renew.ts";
import { LoginUse, USE_MS } from "../../src/daemon/usage/use.ts";
import { limitsAgeText } from "../../src/protocol/usage.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { profileAuthPath } from "../../src/store/profiles.ts";
import { tempHome } from "../helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-25T00:00:00Z");

const mostIn = (times: number[]): number =>
	Math.max(0, ...times.map((a) => times.filter((b) => b >= a && b < a + HOUR).length));

function world(t: { after(fn: () => void): void }, tokenMs = 365 * DAY) {
	const { home, cleanup } = tempHome("helm-cadence-");
	t.after(cleanup);
	const paths = helmPaths(home);
	const env = { PI_CODING_AGENT_DIR: `${home}/pi-agent` };
	const auth = profileAuthPath(paths, "main", env);
	const save = (expires: number): void => {
		mkdirSync(dirname(auth), { recursive: true });
		const login = { type: "oauth", access: `sk-ant-oat-${expires}`, refresh: "r", expires };
		writeFileSync(auth, JSON.stringify({ "pi-sub-anthropic": login }));
	};
	save(START + tokenMs);
	const w = {
		now: START,
		busy: false,
		sent: [] as number[],
		renewals: [] as number[],
		status: 200,
		retryAfter: undefined as string | undefined,
		renewal: { kind: "ok", detail: "renewed" } as RenewOutcome,
		/** Ends of the login's windows after `at`. */
		resets: (_at: number): number[] => [],
		reader: undefined as unknown as SubscriptionLimitsReader,
		start() {
			w.reader = new SubscriptionLimitsReader(paths, {
				env,
				fetch,
				now: () => w.now,
				random: () => 0,
				busy: () => w.busy,
				renew: async () => {
					w.renewals.push(w.now);
					if (w.renewal.kind === "ok") save(w.now + tokenMs);
					return w.renewal;
				},
			});
		},
		async read(look = false) {
			const [login] = (await w.reader.read({ look })).logins;
			assert.ok(login);
			return login;
		},
		/** The app's poll every 5 minutes, and a look every `lookEvery` minutes. */
		async run(ms: number, lookEvery = 0) {
			for (const end = w.now + ms; w.now < end; w.now += MIN) {
				const minute = (w.now - START) / MIN;
				if (minute % 5 === 0) await w.read();
				if (lookEvery && minute % lookEvery === 0) await w.read(true);
			}
		},
		mostAnHour: (times?: number[]): number => mostIn(times ?? w.sent),
	};
	const fetch: FetchLike = async () => {
		w.sent.push(w.now);
		const windows = w.resets(w.now).map((at, i) => [i ? "seven_day" : "five_hour", at] as const);
		return {
			ok: w.status === 200,
			status: w.status,
			headers: { get: () => w.retryAfter ?? null },
			json: async () =>
				Object.fromEntries(windows.map(([id, at]) => [id, { utilization: 5, resets_at: new Date(at).toISOString() }])),
		};
	};
	w.start();
	return w;
}

const nextOf = (span: number) => (at: number) => [START + (Math.floor((at - START) / span) + 1) * span];

describe("usage limits: requests over a day", () => {
	it("idle with the app open: one an hour", async (t) => {
		const w = world(t);
		await w.run(DAY);
		assert.equal(w.sent.length, 24);
		assert.equal(w.mostAnHour(), 1);
	});

	it("idle, its 5-hour window starting over: read once soon after each time", async (t) => {
		const w = world(t);
		w.resets = nextOf(5 * HOUR + 20 * MIN);
		await w.run(DAY);
		for (const reset of [1, 2, 3, 4].map((n) => START + n * (5 * HOUR + 20 * MIN)))
			assert.equal(w.sent.filter((at) => at >= reset && at <= reset + 10 * MIN).length, 1);
		assert.ok(w.sent.length <= 28, `${w.sent.length}`);
		assert.equal(w.mostAnHour(), 2);
	});

	it("in use: one per 5 minutes", async (t) => {
		const w = world(t);
		w.busy = true;
		await w.run(DAY, 1);
		assert.equal(w.sent.length, 288);
		assert.equal(w.mostAnHour(), 12);
	});

	it("idle, the card opened every minute for 2 hours: one per 5 minutes, then one an hour again", async (t) => {
		const w = world(t);
		await w.run(2 * HOUR, 1);
		assert.equal(w.sent.length, 24);
		assert.equal(w.mostAnHour(), 12);
		await w.run(22 * HOUR);
		assert.equal(w.sent.length, 24 + 22);
	});

	it("a look reads an idle login over 5 minutes old, and hovering again sends nothing", async (t) => {
		const w = world(t);
		await w.read();
		w.now += 40 * MIN;
		const polled = await w.read();
		assert.equal(w.sent.length, 1);
		assert.equal(polled.idle, true);
		assert.equal(limitsAgeText(polled, w.now), "", "40 minutes is what an idle login is promised");
		for (let i = 0; i < 20; i++) await w.read(true);
		assert.equal(w.sent.length, 2);
		w.now += 80 * MIN;
		assert.match(limitsAgeText({ ...polled, fetchedAt: new Date(w.now - 80 * MIN).toISOString() }, w.now), /^as of/);
	});

	it("a 429 is waited out: idle, in use, looked at, after a reset, renewed and restarted", async (t) => {
		for (const state of ["idle", "busy", "look"] as const) {
			const w = world(t, 2 * HOUR);
			w.busy = state === "busy";
			w.resets = nextOf(30 * MIN);
			await w.read();
			w.now += 70 * MIN;
			w.status = 429;
			w.retryAfter = "10800";
			await w.read();
			assert.equal(w.sent.length, 2);
			w.status = 200;
			// The token runs out meanwhile.
			for (const end = w.now + 3 * HOUR; w.now < end; w.now += MIN) {
				if (w.now % HOUR === 0) w.start();
				await w.read(state === "look");
			}
			assert.equal(w.sent.length, 2, state);
			assert.equal(w.renewals.length, 0, state);
			await w.run(HOUR, state === "look" ? 1 : 0);
			assert.ok(w.sent.length > 2, state);
			assert.equal(w.renewals.length, 1, state);
		}
	});

	it("idle with errors: still one an hour", async (t) => {
		const w = world(t);
		w.status = 500;
		await w.run(DAY);
		assert.equal(w.mostAnHour(), 1);
	});

	it("an idle login is renewed only for a read that is due", async (t) => {
		const w = world(t, 8 * HOUR);
		await w.run(DAY);
		assert.equal(w.sent.length, 24);
		assert.equal(w.renewals.length, 2);
	});

	it("a failing renewal backs off on its own, whoever reads, over a restart", async (t) => {
		for (const kind of ["error", "network"] as const) {
			const w = world(t, HOUR);
			await w.read();
			w.now += 2 * HOUR;
			w.busy = true;
			w.renewal = { kind, detail: "no" };
			const from = w.now;
			for (; w.now < from + DAY; w.now += MIN) {
				if (w.now % HOUR === 0) w.start();
				await w.read(true);
			}
			const gaps = w.renewals.map((at) => (at - from) / MIN);
			assert.deepEqual(gaps.slice(0, 5), [0, 10, 30, 70, 150]);
			assert.ok(w.renewals.length <= 16, `${w.renewals.length}`);
			assert.equal(w.sent.length, 1);
			assert.equal((await w.read()).waiting?.reason, kind);
		}
		const idle = world(t, HOUR);
		await idle.read();
		idle.renewal = { kind: "error", detail: "no" };
		await idle.run(DAY);
		assert.equal(idle.mostAnHour(idle.renewals), 1);
	});

	it("a login is in use for 15 minutes after a call, also one made on another profile of its account", () => {
		let now = START;
		const use = new LoginUse({ getAgent: () => undefined, getThread: () => undefined }, () => now);
		const login = {
			profileId: "main",
			provider: "pi-sub-anthropic",
			sharedWith: [{ profileId: "work", provider: "pi-sub-anthropic" }],
		} as SubscriptionLogin;
		const rows = (calls: number, profile = "work") =>
			[{ billing: "subscription", model: "pi-sub-anthropic/claude", profile, calls }] as unknown as Parameters<
				LoginUse["look"]
			>[1];
		use.look([login], rows(5));
		assert.equal(use.busy(login), false, "calls from before helmd started");
		use.look([login], rows(6));
		assert.equal(use.busy(login), true);
		now += USE_MS - 1;
		use.look([login], rows(6));
		assert.equal(use.busy(login), true);
		now += 1;
		assert.equal(use.busy(login), false);
		use.look([login], rows(6, "other"));
		now += USE_MS;
		use.look([login], rows(9, "other"));
		assert.equal(use.busy(login), false, "another login's calls");
	});
});
