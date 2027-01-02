import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { limitChecks } from "../../src/cli/doctor.ts";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { FLOOR_MS, FRESH_MS, RETRY_AFTER_CAP_MS, retryAfterMs } from "../../src/daemon/usage/gate.ts";
import { type FetchLike, SubscriptionLimitsReader, type SubscriptionLogin } from "../../src/daemon/usage/limits.ts";
import { formatSubscriptionLimits, type SubscriptionLimits } from "../../src/protocol/usage.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { tempHome } from "../helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse("2026-11-25T17:00:00Z");
const TOKEN = "sk-ant-oat01-not-a-real-token";

type Answer = { status: number; retryAfter?: string; used?: number } | Error;

/** Readers over one home, a fake clock and a fake service. `restart` makes a new reader, as helmd does. */
function world(t: { after(fn: () => void): void }) {
	const { home, cleanup } = tempHome("helm-gate-");
	t.after(cleanup);
	const paths = helmPaths(home);
	const log = createMemoryLogger();
	const w = {
		now: START,
		sent: 0,
		answer: { status: 200, used: 42 } as Answer,
		hold: undefined as Promise<void> | undefined,
		log,
		file: paths.usageLimits,
		login: { profileId: "main", provider: "pi-sub-anthropic", service: "claude", access: TOKEN } as SubscriptionLogin,
		reader: undefined as unknown as SubscriptionLimitsReader,
		restart() {
			w.reader = new SubscriptionLimitsReader(paths, { env: {}, fetch, now: () => w.now, random: () => 0, log });
		},
		read: (refresh = false): Promise<SubscriptionLimits> => w.reader.one(w.login, refresh),
	};
	const fetch: FetchLike = async () => {
		w.sent++;
		await w.hold;
		const a = w.answer;
		if (a instanceof Error) throw a;
		return {
			ok: a.status === 200,
			status: a.status,
			headers: { get: (name) => (name.toLowerCase() === "retry-after" ? (a.retryAfter ?? null) : null) },
			json: async () => ({ five_hour: { utilization: a.used ?? 0, resets_at: "2026-11-25T20:20:00Z" } }),
		};
	};
	w.restart();
	return w;
}

const waitMin = (l: SubscriptionLimits, now: number): number => (Date.parse(l.waiting?.nextTryAt ?? "") - now) / MIN;

describe("usage limits: how often the service is asked", () => {
	it("follows Retry-After, keeps the numbers, and no refresh, new token or restart gets past the wait", async (t) => {
		const w = world(t);
		await w.read();
		w.now += FRESH_MS;
		w.answer = { status: 429, retryAfter: "1200" };
		const l = await w.read();
		assert.equal(w.sent, 2);
		assert.equal(l.status, "ok");
		assert.equal(l.windows[0]?.utilization, 42);
		assert.equal(l.fetchedAt, new Date(START).toISOString());
		assert.equal(l.waiting?.reason, "rate_limited");
		assert.equal(waitMin(l, w.now), 20);

		w.answer = { status: 200, used: 50 };
		w.now += 20 * MIN - 1;
		await w.read(true);
		w.login = { ...w.login, access: `${TOKEN}-2` };
		await w.read(true);
		w.restart();
		assert.equal((await w.read(true)).windows[0]?.utilization, 42);
		assert.equal(w.sent, 2, "nothing sent during the wait");
		w.now += 1;
		const back = await w.read();
		assert.equal(w.sent, 3);
		assert.equal(back.windows[0]?.utilization, 50);
		assert.equal(back.waiting, undefined);
	});

	it("without Retry-After waits 5 min, doubling to 2 h, and starts over after a good read", async (t) => {
		const w = world(t);
		w.answer = { status: 429 };
		const waits: number[] = [];
		for (let i = 0; i < 7; i++) {
			const l = await w.read();
			assert.equal(l.status, "error");
			waits.push(waitMin(l, w.now));
			w.now = Date.parse(l.waiting!.nextTryAt);
			w.restart();
		}
		assert.deepEqual(waits, [5, 10, 20, 40, 80, 120, 120]);
		assert.equal(w.sent, 7);
		w.answer = { status: 200 };
		await w.read();
		w.now += FRESH_MS;
		w.answer = { status: 429 };
		assert.equal(waitMin(await w.read(), w.now), 5);
	});

	it("never waits less than the backoff for a short Retry-After, and reads every form of it", async (t) => {
		const w = world(t);
		w.answer = { status: 429, retryAfter: "0" };
		assert.equal(waitMin(await w.read(), w.now), 5);
		assert.equal(retryAfterMs("90", START), 90_000);
		assert.equal(retryAfterMs(new Date(START + HOUR).toUTCString(), START), HOUR);
		assert.equal(retryAfterMs("999999", START), RETRY_AFTER_CAP_MS);
		for (const none of [undefined, "", "0", "soon", new Date(START - HOUR).toUTCString()]) {
			assert.equal(retryAfterMs(none, START), undefined);
		}
	});

	it("shares one request between reads at once, and keeps numbers over a restart", async (t) => {
		const w = world(t);
		let go = (): void => undefined;
		w.hold = new Promise((resolve) => {
			go = resolve;
		});
		const reads = [w.read(), w.read(true), w.read()];
		go();
		for (const l of await Promise.all(reads)) assert.equal(l.windows[0]?.utilization, 42);
		assert.equal(w.sent, 1);
		w.now += FRESH_MS - 1;
		w.restart();
		assert.equal((await w.read()).windows[0]?.utilization, 42);
		assert.equal(w.sent, 1);
	});

	it("does not ask again at once when helmd dies during a request", async (t) => {
		const w = world(t);
		w.hold = new Promise(() => undefined);
		void w.read();
		assert.equal(w.sent, 1);
		w.hold = undefined;
		w.restart();
		assert.equal((await w.read(true)).status, "error");
		assert.equal(w.sent, 1);
		w.now += FLOOR_MS;
		assert.equal((await w.read()).status, "ok");
	});

	it("keeps a 429 wait when the profile signs in another way, without the old numbers", async (t) => {
		const w = world(t);
		await w.read();
		w.now += FRESH_MS;
		w.answer = { status: 429 };
		await w.read();
		w.login = { ...w.login, provider: "anthropic", access: "other" };
		const l = await w.read();
		assert.equal(w.sent, 2);
		assert.equal(l.status, "error");
		assert.deepEqual(l.windows, []);
		assert.equal(l.waiting?.reason, "rate_limited");
	});

	it("sends nothing with a token past its time: the last numbers stay, also after a restart", async (t) => {
		const w = world(t);
		w.login = { ...w.login, expires: START + HOUR };
		const none = await w.reader.one({ ...w.login, expires: START });
		assert.deepEqual([none.status, none.access, none.windows], ["error", "lapsed", []]);
		assert.match(
			formatSubscriptionLimits({ logins: [none] }, w.now),
			/no numbers yet: they come when the login is next/,
		);
		assert.equal(w.sent, 0);

		await w.read();
		w.now += 4 * HOUR;
		w.restart();
		const l = await w.read(true);
		assert.equal(w.sent, 1);
		assert.deepEqual([l.status, l.access, l.windows[0]?.utilization], ["ok", "lapsed", 42]);
		assert.equal(l.fetchedAt, new Date(START).toISOString());
		const text = formatSubscriptionLimits({ logins: [l] }, w.now);
		assert.match(text, /as of 4h ago · updates when the login is next used/);
		assert.match(text, /5-hour\s+started over, not checked since/);
		assert.doesNotMatch(text, /42%|expired|sign in/);

		// SAFETY: limitChecks asks only for usage.limits.
		const client = { request: async () => ({ logins: [none] }) } as unknown as Parameters<typeof limitChecks>[0];
		assert.equal((await limitChecks(client))[0]?.level, "ok");

		// Pi renewed it: asked again.
		w.login = { ...w.login, access: `${TOKEN}-2`, expires: w.now + HOUR };
		const renewed = await w.read();
		assert.deepEqual([renewed.access, w.sent], [undefined, 2]);
	});

	it("a refused login stays refused once its token is past its time", async (t) => {
		const w = world(t);
		w.login = { ...w.login, expires: START + HOUR };
		w.answer = { status: 401 };
		await w.read();
		w.now += 2 * HOUR;
		w.restart();
		const l = await w.read();
		assert.deepEqual([l.status, l.access, w.sent], ["expired", "refused", 1]);
		assert.match(formatSubscriptionLimits({ logins: [l] }, w.now), /login expired, sign in again/);
	});

	it("asks again with a new token after a refused one, not with the same", async (t) => {
		const w = world(t);
		w.answer = { status: 401 };
		assert.equal((await w.read()).status, "expired");
		assert.equal((await w.read(true)).status, "expired");
		assert.equal(w.sent, 1);
		w.answer = { status: 200 };
		w.login = { ...w.login, access: "fresh" };
		assert.equal((await w.read()).status, "ok");
		assert.equal(w.sent, 2);
	});

	it("waits after errors and lost connections too", async (t) => {
		const w = world(t);
		w.answer = { status: 500 };
		const l = await w.read();
		assert.deepEqual([l.waiting?.reason, waitMin(l, w.now)], ["error", 5]);
		w.now += 5 * MIN;
		w.answer = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.anthropic.com") });
		const off = await w.read();
		assert.deepEqual([off.waiting?.reason, waitMin(off, w.now)], ["network", 2]);
	});

	it("starts over from a broken file", async (t) => {
		const w = world(t);
		await w.read();
		writeFileSync(w.file, "{ nope");
		w.restart();
		assert.equal((await w.read()).status, "ok");
		assert.equal(w.sent, 2);
	});

	it("sends at most 12 requests an hour, and 4 in the first hour of 429s, however often it is read", async (t) => {
		for (const [answer, most] of [
			[{ status: 200 }, 12],
			[{ status: 429 }, 4],
		] as const) {
			const w = world(t);
			w.answer = answer;
			for (let s = 0; s < 3600; s += 10) {
				if (s % 600 === 0) w.restart();
				await w.read();
				w.now += 10_000;
			}
			assert.equal(w.sent, most);
		}
	});

	it("logs the code, the header, the wait and the count, and never the token", async (t) => {
		const w = world(t);
		w.answer = { status: 429, retryAfter: "1200" };
		await w.read();
		w.now += 20 * MIN;
		w.answer = new Error(`bad header Bearer ${TOKEN}`);
		await w.read();
		const text = w.log.lines.join("\n");
		assert.match(text, /HTTP 429 from https:.*Retry-After "1200"; waiting until 2026-11-25T17:20:00.000Z \(request 1/);
		assert.match(text, /the wait is over, asking again/);
		assert.match(text, /request 2 in the last hour, 2 failed in a row/);
		assert.ok(!text.includes(TOKEN));
		assert.ok(!readFileSync(w.file, "utf8").includes(TOKEN));
	});

	it("says it in plain words in the CLI and doctor", async (t) => {
		const w = world(t);
		await w.read();
		w.now += 12 * MIN;
		w.answer = { status: 429, retryAfter: "480" };
		const old = await w.read();
		assert.match(
			formatSubscriptionLimits({ logins: [old] }, w.now),
			/ {4}as of 12 min ago · Claude is limiting how often we can check, next try in 8 min\n {4}5-hour\s+58% left/,
		);
		assert.match(
			formatSubscriptionLimits({ logins: [old] }, w.now + 5 * HOUR),
			/5-hour\s+started over, not checked since/,
		);
		const none: SubscriptionLimits = { ...old, status: "error", windows: [] };
		// SAFETY: limitChecks asks only for usage.limits.
		const client = { request: async () => ({ logins: [none] }) } as unknown as Parameters<typeof limitChecks>[0];
		const [check] = await limitChecks(client);
		assert.match(check?.detail ?? "", /^no numbers yet: Claude is limiting how often we can check/);
		assert.doesNotMatch(check?.detail ?? "", /429|http/);
	});
});
