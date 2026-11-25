/**
 * The bridge's activity widget and `/activity` text (pure), and `ActivitySync` against a fake
 * client: subscribe, take pushes, re-subscribe after a reconnect, and an old helmd.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	activityLabel,
	activityText,
	cost,
	elapsed,
	formatActivityWidget,
} from "../../src/extension/ui/activity-model.ts";
import { type ActivityClient, ActivitySync } from "../../src/extension/ui/activity-sync.ts";
import type { ThreadActivity } from "../../src/protocol/activity.ts";
import { ErrorCode, HelmError } from "../../src/protocol/errors.ts";
import { visibleWidth } from "../../src/extension/ui/text.ts";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");
const ago = (sec: number) => new Date(NOW - sec * 1000).toISOString();

function act(threadId: string, patch: Partial<ThreadActivity> = {}): ThreadActivity {
	const captain = threadId.endsWith("-captain");
	return {
		threadId,
		captainId: threadId.split("-")[0]!,
		role: captain ? "captain" : "crew",
		name: captain ? "Board" : "Fix login",
		state: "running",
		runStartedAt: ago(130),
		doing: "thinking",
		doingSince: ago(5),
		toolCalls: 0,
		costUsd: 0,
		recent: [],
		...patch,
	};
}

describe("activity widget", () => {
	it("is empty when nothing runs", () => {
		assert.deepEqual(formatActivityWidget([], 100, NOW), []);
	});

	it("shows one line per running thread: who, what now, how long, how much", () => {
		const lines = formatActivityWidget(
			[
				act("board-captain", { doing: "checking on board-3", costUsd: 0.42 }),
				act("board-3", { doing: "running mise run check", runStartedAt: ago(725), costUsd: 1.841 }),
				act("docs-2", {
					name: "Changelog",
					runStartedAt: undefined,
					doing: "waiting for a free slot",
					doingSince: ago(70),
				}),
			],
			90,
			NOW,
		);
		assert.deepEqual(lines, [
			"● Board              checking on board-3                                        2m · $0.42",
			"● board-3 Fix login  running mise run check                                    12m · $1.84",
			"◌ docs-2 Changelog   waiting for a free slot                                     queued 1m",
		]);
	});

	it("folds what does not fit into a last line, and never exceeds the width", () => {
		const many = Array.from({ length: 6 }, (_, i) => act(`board-${i + 1}`, { doing: `editing src/file-${i}.ts` }));
		const lines = formatActivityWidget(many, 60, NOW, undefined, 4);
		assert.equal(lines.length, 4);
		assert.equal(lines[3], "… 3 more running · /activity");
		for (const width of [20, 40, 60]) {
			for (const line of formatActivityWidget(many, width, NOW)) assert.ok(visibleWidth(line) <= width, line);
		}
		// Narrow: the info column goes before the doing text is squeezed away.
		assert.doesNotMatch(formatActivityWidget([act("board-3")], 30, NOW)[0]!, /2m/);
	});

	it("formats elapsed time, cost and labels", () => {
		assert.equal(elapsed(ago(2), NOW), "now");
		assert.equal(elapsed(ago(42), NOW), "42s");
		assert.equal(elapsed(ago(4 * 60 + 59), NOW), "4m");
		assert.equal(elapsed(ago(65 * 60), NOW), "1h 05m");
		assert.equal(elapsed(undefined, NOW), "");
		assert.equal(cost(0), "");
		assert.equal(cost(0.004), "<$0.01");
		assert.equal(cost(12.4), "$12");
		assert.equal(activityLabel(act("board-captain")), "Board");
		assert.equal(activityLabel(act("board-3", { name: "board-3" })), "board-3");
	});

	it("/activity text: threads with their newest steps; one thread in full", () => {
		const a = act("board-3", {
			doing: "running mise run check",
			toolCalls: 3,
			recent: [
				{ at: ago(60), text: "reading src/a.ts", tool: "read", durationMs: 12 },
				{ at: ago(40), text: "editing src/a.ts", tool: "edit", durationMs: 2000, error: true },
				{ at: ago(5), text: "running mise run check", tool: "bash" },
			],
		});
		assert.deepEqual(activityText([a], NOW), [
			"● board-3 Fix login · 2m",
			"  now: running mise run check · 3 tool calls",
			"    ▸ running mise run check  (…, 5s ago)",
			"    ✗ editing src/a.ts  (2s, 40s ago)",
			"    · reading src/a.ts  (12ms, 1m ago)",
		]);
		assert.deepEqual(activityText([], NOW), ["Nothing is running."]);
		const ended = activityText([{ ...a, state: "idle", doing: "finished", runEndedAt: ago(30) }], NOW, true);
		assert.equal(ended[1], "  now: finished 30s ago · 3 tool calls");
	});
});

/** A client whose requests and notifications the test drives. */
function fakeClient(opts: { fail?: number } = {}) {
	const notifications = new Map<string, Set<(p: unknown) => void>>();
	const statuses = new Set<(s: string) => void>();
	const requests: string[] = [];
	let n = 0;
	const client = {
		request: async (method: string) => {
			requests.push(method);
			if (opts.fail !== undefined) throw new HelmError(opts.fail, "nope");
			if (method === "activity.subscribe") return { subscriptionId: `s${++n}`, threads: [act("board-3")] };
			if (method === "activity.get") return { threads: [act("board-3", { doing: "x" })] };
			return { unsubscribed: true };
		},
		onNotification: (method: string, fn: (p: unknown) => void) => {
			const set = notifications.get(method) ?? new Set();
			set.add(fn);
			notifications.set(method, set);
			return () => set.delete(fn);
		},
		onStatus: (fn: (s: string) => void) => {
			statuses.add(fn);
			return () => statuses.delete(fn);
		},
	};
	return {
		// SAFETY: ActivitySync calls only request, onNotification and onStatus, implemented above.
		client: client as unknown as ActivityClient,
		requests,
		push: (params: unknown) => {
			for (const fn of notifications.get("activity") ?? []) fn(params);
		},
		status: (s: string) => {
			for (const fn of statuses) fn(s);
		},
	};
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("activity sync", () => {
	it("subscribes, takes pushes for its subscription, and re-subscribes after a reconnect", async () => {
		const fc = fakeClient();
		const sync = new ActivitySync(async () => fc.client);
		const seen: number[] = [];
		sync.onChange((threads) => seen.push(threads.length));
		sync.start();
		await tick();
		assert.equal(sync.threads.length, 1);
		fc.push({ subscriptionId: "other", threads: [] });
		assert.equal(sync.threads.length, 1, "pushes of another subscription are ignored");
		fc.push({ subscriptionId: "s1", threads: [act("a-captain"), act("a-1")] });
		assert.equal(sync.threads.length, 2);

		fc.status("reconnecting");
		assert.equal(sync.threads.length, 0, "unknown while disconnected");
		fc.status("connected");
		await tick();
		assert.deepEqual(fc.requests, ["activity.subscribe", "activity.subscribe"]);
		fc.push({ subscriptionId: "s1", threads: [] });
		assert.equal(sync.threads.length, 1, "the old subscription's pushes no longer count");
		assert.equal((await sync.get("board-3"))[0]?.doing, "x");
		await sync.stop();
		assert.equal(fc.requests.at(-1), "activity.unsubscribe");
		assert.deepEqual(seen, [1, 2, 0, 1]);
	});

	it("an older helmd without activity: stays empty and quiet", async () => {
		const fc = fakeClient({ fail: ErrorCode.NotImplemented });
		const errors: unknown[] = [];
		const sync = new ActivitySync(
			async () => fc.client,
			(e) => errors.push(e),
		);
		sync.start();
		await tick();
		assert.equal(sync.unsupported, true);
		assert.deepEqual(errors, []);
		fc.status("connected");
		await tick();
		assert.deepEqual(fc.requests, ["activity.subscribe"], "does not ask again");
		await sync.stop();
	});
});
