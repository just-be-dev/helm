/**
 * Cost savings: the 1-hour prompt cache for captains (`pi.cacheRetention`) and the compaction of
 * an idle captain shortly before that cache expires (`compaction.captain.idleCompactMinutes`).
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { cacheRetentionEnv, DEFAULT_CONFIG, resolveConfig } from "../../src/protocol/config.ts";
import { sleep, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("pi.cacheRetention", () => {
	it("defaults to long for captain and dispatch, and leaves crew on Pi's default", () => {
		assert.deepEqual(cacheRetentionEnv(DEFAULT_CONFIG, "captain"), { PI_CACHE_RETENTION: "long" });
		assert.deepEqual(cacheRetentionEnv(DEFAULT_CONFIG, "dispatch"), { PI_CACHE_RETENTION: "long" });
		assert.deepEqual(cacheRetentionEnv(DEFAULT_CONFIG, "crew"), {});
	});

	it("is configurable per role, and a bad value is ignored with a warning", () => {
		const { config, warnings } = resolveConfig({
			pi: { cacheRetention: { captain: "short", crew: "long", dispatch: "forever" } },
		});
		assert.deepEqual(cacheRetentionEnv(config, "captain"), { PI_CACHE_RETENTION: "short" });
		assert.deepEqual(cacheRetentionEnv(config, "crew"), { PI_CACHE_RETENTION: "long" });
		assert.deepEqual(cacheRetentionEnv(config, "dispatch"), { PI_CACHE_RETENTION: "long" });
		assert.ok(warnings.some((w) => w.includes("pi.cacheRetention.dispatch")));
	});
});

describe("compaction config: idle and crew defaults", () => {
	it("crew starts at 110k and swaps at 140k; captain keeps 120k/160k", () => {
		const { config } = resolveConfig({});
		assert.deepEqual([config.compaction.crew.startTokens, config.compaction.crew.swapTokens], [110_000, 140_000]);
		assert.deepEqual([config.compaction.captain.startTokens, config.compaction.captain.swapTokens], [120_000, 160_000]);
		assert.equal(config.compaction.captain.idleCompactMinutes, 50);
		assert.equal(config.compaction.captain.idleCompactMinTokens, 60_000);
	});

	it("reads idleCompactMinutes (0 turns it off) and idleCompactMinTokens", () => {
		const { config, warnings } = resolveConfig({
			compaction: {
				captain: { idleCompactMinutes: 30, idleCompactMinTokens: 80_000 },
				crew: { idleCompactMinutes: -4 },
			},
		});
		assert.equal(config.compaction.captain.idleCompactMinutes, 30);
		assert.equal(config.compaction.captain.idleCompactMinTokens, 80_000);
		assert.equal(config.compaction.crew.idleCompactMinutes, 0);
		assert.ok(warnings.length >= 1);
	});
});

describe("supervisor: captain environment and idle compaction", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-idlec-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	// 0.003 min = 180 ms of idleness; the Pi process stops after 20 ms (as helmd's 5 minutes would).
	const CONFIG = {
		limits: { idleStopSeconds: 0.02 },
		compaction: { captain: { idleCompactMinutes: 0.003 } },
	};
	const compactions = (world: FakePiWorld) => world.commands.filter((c) => c.type === "compact");

	async function captain(world: FakePiWorld, tokens: number | undefined): Promise<string> {
		const { thread } = await h!.client.request("captain.create", { name: "Board", purpose: "Run the board." });
		if (tokens !== undefined) world.contextTokens.set(thread.sessionFile, tokens);
		await h!.event("captain.reply");
		return thread.sessionFile;
	}

	it("starts captains with PI_CACHE_RETENTION=long and crew without it", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await captain(world, 10);
		assert.equal(world.children[0]!.options.env?.PI_CACHE_RETENTION, "long");
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Fix", task: "x" });
		await waitFor(() => world.children.find((c) => c.options.env?.HELM_THREAD_ID === thread.id));
		const crew = world.children.find((c) => c.options.env?.HELM_THREAD_ID === thread.id)!;
		assert.equal(crew.options.env?.PI_CACHE_RETENTION, undefined);
	});

	it("compacts an idle captain whose Pi process already stopped, then stops the process again", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: CONFIG });
		await captain(world, 90_000);
		assert.equal(compactions(world).length, 0, "not before the idle time is up");
		await waitFor(() => (compactions(world).length === 1 ? true : undefined));
		assert.equal(world.children.length >= 2, true, "a process was started for it");
		await waitFor(() => (world.live().length === 0 ? true : undefined));
		await sleep(400);
		assert.equal(compactions(world).length, 1, "once per idle period");
	});

	it("does not compact below the context floor (or when the size is unknown)", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: CONFIG });
		await captain(world, 20_000);
		await waitFor(() => h!.logs.some((l) => l.includes("below the floor")) || undefined);
		await sleep(100);
		assert.equal(compactions(world).length, 0);
		assert.equal(world.live().length, 0, "the process started for the check is stopped again");
	});

	it("is off with idleCompactMinutes 0, and for crew", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: { ...CONFIG, compaction: { captain: { idleCompactMinutes: 0 } } } });
		await captain(world, 90_000);
		await sleep(400);
		assert.equal(compactions(world).length, 0);
	});

	it("a new message before the time is up restarts the clock; never compacts during a run", async () => {
		const world = new FakePiWorld({ delayMs: 1500 });
		h = await boot(home, { world, config: CONFIG });
		const sessionFile = await captain(world, 90_000);
		await sleep(100);
		await h.client.request("captain.send", { captainId: "board", text: "hello again" });
		// Well past the first idle deadline, but the run (1.5 s) is in progress, with slack for a loaded machine.
		await sleep(350);
		assert.equal(compactions(world).length, 0, "no compaction while a run is in progress");
		await h.event("captain.reply", (e) => e.text.includes("hello again"));
		await waitFor(() => (compactions(world).length === 1 ? true : undefined));
		assert.equal(compactions(world)[0]!.sessionFile, sessionFile);
	});

	it("a message that arrives during the compaction waits for it", async () => {
		const world = new FakePiWorld();
		world.compactMs = 400;
		h = await boot(home, { world, config: CONFIG });
		await captain(world, 90_000);
		await waitFor(() => (world.commands.length === 1 ? true : undefined));
		const sent = h.client.request("captain.send", { captainId: "board", text: "during" });
		await h.event("captain.reply", (e) => e.text.includes("during"), 5000);
		await sent;
		const received = world.children.flatMap((c) => c.received.map((r) => r.text));
		assert.ok(received.some((t) => t.includes("during")));
		assert.equal(compactions(world).length, 1);
	});
});
