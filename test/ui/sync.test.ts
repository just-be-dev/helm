import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/client.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { totals } from "../../src/extension/ui/state.ts";
import { UiSync } from "../../src/extension/ui/sync.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { type FixtureWorld, fixtureDaemon } from "./fixture-daemon.ts";
import { captain, designCaptains, digest, thread } from "./fixtures.ts";

function world(): FixtureWorld {
	return {
		captains: designCaptains(),
		threads: [
			thread("board-captain", "board", "captain", "idle"),
			thread("board-1", "board", "e2e flake", "running"),
			thread("board-2", "board", "restyle", "running"),
			thread("warp-captain", "warp", "captain", "running"),
			thread("warp-1", "warp", "codemode", "running"),
			thread("warp-2", "warp", "flags", "running"),
			thread("gatekeeper-captain", "gatekeeper", "captain", "idle"),
		],
		transcripts: {},
		calls: [],
	};
}

describe("ui sync against a helmd with fixture handlers", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let sync: UiSync | undefined;
	const clients: HelmClient[] = [];

	const startHelmd = async (w: FixtureWorld) => {
		const fx = fixtureDaemon(w);
		daemon = await startDaemon({ home, env: testEnv(home), plugins: [fx.plugin], logger: createMemoryLogger() });
		return fx;
	};
	const connect = async () => {
		const client = await HelmClient.connect({
			socketPath: helmPaths(home, testEnv(home)).socket,
			hello: { role: "dispatch" },
			backoff: { initialMs: 20, maxMs: 100 },
			requestTimeoutMs: 2000,
		});
		clients.push(client);
		return client;
	};
	const newSync = (stoppedOnPurpose?: () => boolean) => {
		let shared: Promise<HelmClient> | undefined;
		sync = new UiSync({
			client: () => {
				shared ??= connect().catch((error: unknown) => {
					shared = undefined;
					throw error;
				});
				return shared;
			},
			resyncDelayMs: 10,
			retryMs: 30,
			maxRetryMs: 60,
			...(stoppedOnPurpose ? { stoppedOnPurpose } : {}),
		});
		return sync;
	};

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-ui-"));
	});
	afterEach(async () => {
		await sync?.stop();
		sync = undefined;
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("takes a picture, then follows events", async () => {
		const fx = await startHelmd(world());
		const s = newSync();
		s.start();
		await waitFor(() => s.snapshot.connection === "live");
		assert.equal(s.snapshot.captains.length, 3);
		assert.equal(s.snapshot.threads?.length, 7);
		assert.equal(s.snapshot.widgetLines, 6);
		assert.deepEqual(
			{ running: totals(s.snapshot).running, needsYou: totals(s.snapshot).needsYou },
			{ running: 5, needsYou: 1 },
		);

		fx.publish({
			type: "digest.changed",
			captainId: "warp",
			digest: digest("Shipped", ["review the flag rollout"]),
			needsYouChanged: true,
		});
		await waitFor(() => totals(s.snapshot).needsYou === 2);

		fx.world.threads.find((t) => t.id === "board-1")!.state = "idle";
		fx.publish({ type: "thread.state", captainId: "board", threadId: "board-1", state: "idle", prev: "running" });
		await waitFor(() => totals(s.snapshot).running === 4);
	});

	it("resyncs when an event names a captain it has not seen", async () => {
		const fx = await startHelmd(world());
		const s = newSync();
		s.start();
		await waitFor(() => s.snapshot.connection === "live");
		fx.world.captains.push(captain("newbie", "Newbie", digest("Just started")));
		fx.publish({ type: "digest.changed", captainId: "newbie", digest: digest("Just started"), needsYouChanged: false });
		await waitFor(() => s.snapshot.captains.some((c) => c.captainId === "newbie"));
	});

	it("starts offline without helmd, then goes live when helmd appears", async () => {
		const s = newSync();
		s.start();
		await waitFor(() => s.snapshot.connection === "offline");
		assert.equal(s.snapshot.syncedAt, undefined);
		await startHelmd(world());
		await waitFor(() => s.snapshot.connection === "live", 5000);
		assert.equal(s.snapshot.captains.length, 3);
	});

	it("keeps a stale picture while helmd is gone and catches up when it returns", async () => {
		const w = world();
		await startHelmd(w);
		const s = newSync();
		s.start();
		await waitFor(() => s.snapshot.connection === "live");
		await daemon!.shutdown("restart");
		daemon = undefined;
		await waitFor(() => s.snapshot.connection !== "live", 5000);
		assert.equal(s.snapshot.captains.length, 3, "the last picture is kept");
		assert.notEqual(s.snapshot.syncedAt, undefined);

		// Changes made while Dispatch could not see them.
		w.captains = w.captains.filter((c) => c.captainId !== "gatekeeper");
		await startHelmd(w);
		await waitFor(() => s.snapshot.connection === "live" && s.snapshot.captains.length === 2, 8000);
	});

	it("marks a helmd that was stopped on purpose, and clears the mark when it is back", async () => {
		await startHelmd(world());
		const s = newSync(() => existsSync(helmPaths(home, testEnv(home)).stopped));
		s.start();
		await waitFor(() => s.snapshot.connection === "live");
		assert.equal(s.snapshot.stoppedOnPurpose, undefined);
		await daemon!.shutdown("helm daemon stop"); // writes run/stopped
		daemon = undefined;
		await waitFor(() => s.snapshot.stoppedOnPurpose === true, 5000);
		await startHelmd(world()); // removes it
		await waitFor(() => s.snapshot.connection === "live", 8000);
		assert.equal(s.snapshot.stoppedOnPurpose, undefined);
	});
});
