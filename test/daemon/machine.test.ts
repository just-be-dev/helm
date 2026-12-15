import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { machinePlugin } from "../../src/daemon/machine/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { tempHome, testEnv } from "../helpers.ts";

describe("machine.get", () => {
	const home = tempHome();
	let daemon: RunningDaemon | undefined;
	afterEach(async () => {
		await daemon?.shutdown("test done");
		daemon = undefined;
	});

	const start = () =>
		startDaemon({
			home: home.home,
			env: testEnv(home.home),
			plugins: [machinePlugin({ hostname: "Test Box.local" })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});

	const get = async (d: RunningDaemon) => {
		const client = await HelmClient.connect({ socketPath: d.paths.socket, hello: { role: "cli" } });
		try {
			return (await client.request("machine.get", {})).machine;
		} finally {
			await client.close();
		}
	};

	it("creates machine.json on first start and keeps it across restarts", async () => {
		daemon = await start();
		assert.ok(existsSync(daemon.paths.machine));
		const first = await get(daemon);
		assert.equal(first.id, "test-box");
		await daemon.shutdown("restart");
		daemon = await start();
		assert.deepEqual(await get(daemon), first);
		home.cleanup();
	});
});
