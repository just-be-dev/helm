/**
 * Dispatch while the network is down (src/extension/dispatch/offline.ts): one status line instead
 * of an error per attempt, messages held while offline, and one resume turn once the network is
 * back. Unit tests on DispatchOffline with fake hooks, then the whole module against helmd with an
 * injected probe (no real network).
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { DaemonPlugin } from "../../src/daemon/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import type { RouteClassifier, RouteInput } from "../../src/extension/dispatch/classifier.ts";
import { registerDispatch } from "../../src/extension/dispatch/index.ts";
import {
	DispatchOffline,
	HELD_MESSAGE_TYPE,
	MAX_ONLINE_RETRIES,
	NETWORK_RETRY_TYPE,
	networkFailure,
	type OfflineHooks,
} from "../../src/extension/dispatch/offline.ts";
import type { RouteScores } from "../../src/extension/dispatch/router.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { NetworkStatus } from "../../src/protocol/network.ts";
import { OFFLINE_TEXT } from "../../src/protocol/network.ts";
import { sleep, tempHome, testEnv, useClassifierRouter, waitFor } from "../helpers.ts";
import { FakeAgents, FakePi, testHelm } from "./helpers.ts";

const ENOTFOUND = "OAuth refresh failed for pi-sub-anthropic: getaddrinfo ENOTFOUND api.anthropic.com";

function failedRun(errorMessage: string): unknown[] {
	return [
		{ role: "user", content: "hi" },
		{ role: "assistant", content: [], stopReason: "error", errorMessage },
	];
}
const answered: unknown[] = [{ role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" }];

const OFFLINE: NetworkStatus = { state: "offline", since: "2026-01-01T00:00:00.000Z", error: "ENOTFOUND" };
const ONLINE: NetworkStatus = { state: "online", since: "2026-01-01T00:00:00.000Z" };

/** Fake hooks that record what DispatchOffline does. */
function fakeHooks(report: () => NetworkStatus | undefined) {
	const rec = {
		reports: [] as string[],
		resumes: 0,
		stored: [] as string[],
		status: [] as Array<string | undefined>,
		idle: true,
	};
	const hooks: OfflineHooks = {
		report: async (error) => {
			rec.reports.push(error);
			return report();
		},
		resume: () => {
			rec.resumes++;
		},
		store: (m) => {
			rec.stored.push(m.text);
		},
		status: (text) => {
			rec.status.push(text);
		},
		idle: () => rec.idle,
	};
	return { rec, hooks };
}

describe("DispatchOffline", () => {
	it("networkFailure: only a run whose last assistant message failed on the network", () => {
		assert.equal(networkFailure(failedRun(ENOTFOUND)), ENOTFOUND);
		assert.equal(networkFailure(failedRun("401 invalid x-api-key")), undefined);
		assert.equal(networkFailure(answered), undefined);
		assert.equal(networkFailure([]), undefined);
	});

	it("offline: one status line, held messages, no retries until helmd says online", async () => {
		const { rec, hooks } = fakeHooks(() => OFFLINE);
		const o = new DispatchOffline(hooks);
		try {
			o.onRunEnd(failedRun(ENOTFOUND));
			assert.equal(o.offline, true);
			await sleep(10);
			assert.deepEqual(rec.reports, [ENOTFOUND]);
			assert.equal(rec.status.at(-1), OFFLINE_TEXT);

			assert.equal(o.hold({ text: "are you there?" }), true);
			assert.equal(o.hold({ text: "hello?" }), true);
			assert.deepEqual(rec.stored, ["are you there?", "hello?"]);
			assert.equal(rec.status.at(-1), `${OFFLINE_TEXT} (2 messages held)`);
			await sleep(30);
			assert.equal(rec.resumes, 0, "no retry while helmd says offline");

			// Back online: one turn answers the failed message and the held ones.
			o.onEvent({ seq: 1, time: "", type: "network.changed", network: ONLINE });
			await waitFor(() => rec.resumes === 1);
			assert.equal(rec.status.at(-1), "Network is back: answering…");
			assert.equal(o.hold({ text: "too late to hold" }), false, "not held while answering");
			o.onRunEnd(answered);
			assert.equal(o.offline, false);
			assert.equal(rec.status.at(-1), undefined, "the status line clears");
		} finally {
			o.stop();
		}
	});

	it("a resume that falls due while the model runs waits for agent_settled", async () => {
		const { rec, hooks } = fakeHooks(() => OFFLINE);
		const o = new DispatchOffline(hooks);
		try {
			o.onRunEnd(failedRun(ENOTFOUND));
			await sleep(5);
			rec.idle = false;
			o.onEvent({ seq: 1, time: "", type: "network.changed", network: ONLINE });
			await sleep(20);
			assert.equal(rec.resumes, 0);
			rec.idle = true;
			o.onSettled();
			await waitFor(() => rec.resumes === 1);
		} finally {
			o.stop();
		}
	});

	it("failing while helmd says online: backs off, then gives up so the error shows", async () => {
		const { rec, hooks } = fakeHooks(() => ONLINE);
		const o = new DispatchOffline(hooks);
		const delays: number[] = [];
		// Collapse the backoff: record each delay and fire at once.
		const realSetTimeout = globalThis.setTimeout;
		globalThis.setTimeout = ((fn: () => void, ms: number) => {
			// waitFor polls every 10 ms through setTimeout too: leave those alone.
			if (ms < 1000) return realSetTimeout(fn, ms);
			delays.push(ms);
			return realSetTimeout(fn, 0);
		}) as typeof setTimeout;
		try {
			for (let i = 0; i <= MAX_ONLINE_RETRIES; i++) {
				o.onRunEnd(failedRun("socket hang up"));
				await waitFor(() => rec.resumes === i + 1 || !o.offline);
			}
			assert.equal(rec.resumes, MAX_ONLINE_RETRIES);
			assert.deepEqual(delays, [2000, 10_000, 30_000, 60_000]);
			assert.equal(o.offline, false);
			assert.match(rec.status.at(-1) ?? "", /not reachable: socket hang up/);
		} finally {
			globalThis.setTimeout = realSetTimeout;
			o.stop();
		}
	});

	it("a real error is not a network wait", () => {
		const { rec, hooks } = fakeHooks(() => OFFLINE);
		const o = new DispatchOffline(hooks);
		o.onRunEnd(failedRun("401 Unauthorized"));
		assert.equal(o.offline, false);
		assert.equal(o.hold({ text: "x" }), false);
		assert.deepEqual(rec.reports, []);
		o.stop();
	});
});

/** No scores: every message goes to the Orchestrator model. */
class NoClassifier implements RouteClassifier {
	readonly label = "none";
	lastError: string | undefined = "no credentials";
	async classify(_input: RouteInput): Promise<RouteScores | undefined> {
		return undefined;
	}
	async describe() {
		return { model: "test", endpoint: "test", tried: [] };
	}
}

describe("Dispatch module offline → online", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let helm: ReturnType<typeof testHelm>;
	let up: boolean;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-doff-"));
		useClassifierRouter(home);
		up = true;
	});
	afterEach(async () => {
		await helm?.dispose();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("holds what the user types while offline and answers it in one turn once the network is back", async () => {
		const world = new FakeAgents();
		world.add("board", "Board", "The board web app");
		const plugins: DaemonPlugin[] = [world.plugin];
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins,
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
			network: {
				probe: async () => {
					if (!up) throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
				},
				backoffMs: [20],
			},
		});
		const pi = new FakePi();
		helm = testHelm(home);
		const dispatch = registerDispatch(pi.api, helm, {
			createClassifier: () => new NoClassifier(),
			catchUpTimeoutMs: 100,
			connectTimeoutMs: 1000,
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;

		// The user asks; the Orchestrator model's run fails on the network (Pi gave up retrying).
		assert.equal((await pi.input("what is Board doing?")).action, "continue");
		up = false;
		await pi.emit("agent_end", { type: "agent_end", messages: failedRun(ENOTFOUND) });
		await waitFor(() => daemon?.ctx.network.online === false);
		const status = () => pi.rec.status.get("helm-router");
		await waitFor(() => status()?.startsWith(OFFLINE_TEXT));
		assert.equal(pi.rec.notifications.filter((n) => n.type === "error").length, 0, "no red error");

		// Typed while offline: held in the thread, no model turn.
		assert.equal((await pi.input("and the docs?")).action, "handled");
		const held = pi.messagesOf(HELD_MESSAGE_TYPE);
		assert.equal(held.length, 1);
		assert.equal(held[0]?.content, "and the docs?");
		assert.deepEqual(held[0]?.options, { triggerTurn: false });
		assert.match(status() ?? "", /1 message held/);
		await sleep(60);
		assert.equal(pi.messagesOf(NETWORK_RETRY_TYPE).length, 0, "no retry while offline");

		// The network comes back: helmd's monitor says so, Dispatch starts one turn.
		up = true;
		await waitFor(() => pi.messagesOf(NETWORK_RETRY_TYPE).length === 1, 3000);
		const retry = pi.messagesOf(NETWORK_RETRY_TYPE)[0];
		assert.equal(retry?.display, false);
		assert.deepEqual(retry?.options, { triggerTurn: true });
		await pi.emit("agent_end", { type: "agent_end", messages: answered });
		assert.equal(dispatch.offline.offline, false);
		assert.equal(status(), undefined);
		// Typing goes to the model as usual again.
		assert.equal((await pi.input("thanks")).action, "continue");
		await sleep(30);
		assert.equal(pi.messagesOf(NETWORK_RETRY_TYPE).length, 1, "one resume, not one per attempt");
	});
});
