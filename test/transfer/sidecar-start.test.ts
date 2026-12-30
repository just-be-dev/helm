/**
 * A `helm-iroh` that cannot be started at all: what waits for it fails with the reason, once per
 * attempt, and a later restart still brings it back.
 */

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { systemClock } from "../../src/daemon/clock.ts";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { ProcessSidecar } from "../../src/daemon/transfer/sidecar.ts";
import { TransferService } from "../../src/daemon/transfer/service.ts";
import { ensureMachine, readMachine } from "../../src/store/machine.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

describe("a helm-iroh that cannot be started", { timeout: 20_000 }, () => {
	const dirs = tempHome("helm-iroh-start-");
	const running: ProcessSidecar[] = [];
	after(async () => {
		for (const s of running) await s.stop();
		dirs.cleanup();
	});
	const start = (binary: string, restart: boolean) => {
		const log = createMemoryLogger();
		const s = new ProcessSidecar({ binary, dir: dirs.home, restart, log });
		running.push(s);
		return { s, log };
	};
	/** A hang fails the test by name instead of running into the suite's timeout. */
	const soon = <T>(p: Promise<T>): Promise<T> =>
		Promise.race([
			p,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("still waiting")), 800).unref()),
		]);
	const script = (name: string, body: string, mode: number) => {
		const binary = join(dirs.home, name);
		writeFileSync(binary, body);
		chmodSync(binary, mode);
		return binary;
	};

	for (const restart of [true, false]) {
		it(`fails what waits when the binary is missing (restart: ${restart})`, async () => {
			const { s } = start(join(dirs.home, "missing"), restart);
			const reason = /cannot start helm-iroh: .*ENOENT/;
			const waiting = await Promise.allSettled([soon(s.ready()), soon(s.import("/x"))]);
			for (const r of waiting) assert.match(String(r.status === "rejected" && r.reason), reason);
			// Between attempts too, not only for those that waited when it failed.
			await assert.rejects(soon(s.ready()), reason);
			assert.match(s.state(), reason);
		});

		it(`fails what waits when the binary is not executable (restart: ${restart})`, async () => {
			const { s } = start(script(`plain-${restart}`, "#!/bin/sh\n", 0o644), restart);
			await assert.rejects(soon(s.ready()), /cannot start helm-iroh: .*EACCES/);
		});
	}

	it("fails the same way when the binary is not a program (spawn throws)", async () => {
		const { s } = start(script("junk", "\0\0junk", 0o755), true);
		await assert.rejects(soon(s.ready()), /cannot start helm-iroh: /);
	});

	it("counts a failed start once and comes back when the binary does", async () => {
		const { s, log } = start(join(dirs.home, "late"), true);
		await assert.rejects(soon(s.ready()), /ENOENT/);
		script("late", `#!/bin/sh\necho '{"event":"ready","nodeId":"abc"}'\nexec cat >/dev/null\n`, 0o755);
		await waitFor(() => s.state() === "ready");
		assert.equal(await s.ready(), "abc");
		assert.equal(log.lines.filter((l) => /restarting in/.test(l)).length, 1);
	});

	it("handles an error and an exit of the same process once", async () => {
		const { s, log } = start(
			script("both", `#!/bin/sh\necho '{"event":"ready","nodeId":"abc"}'\nread x\n`, 0o755),
			true,
		);
		await s.ready();
		const child = Reflect.get(s, "child") as ChildProcess;
		child.emit("error", new Error("kill EPERM"));
		child.stdin?.end();
		await waitFor(() => /exited/.test(s.state()));
		assert.equal(log.lines.filter((l) => /restarting in/.test(l)).length, 1);
	});

	it("publishes the node id of a sidecar that came up after a failed start", async () => {
		const home = join(dirs.home, "home");
		mkdirSync(home);
		const machinePath = join(home, "machine.json");
		const machine = ensureMachine(machinePath);
		const { s } = start(join(dirs.home, "later"), true);
		const service = new TransferService({
			state: { home, env: testEnv(home), machine },
			machinePath,
			ledgerPath: join(home, "transfers.json"),
			sidecar: () => s,
			shared: () => true,
			clock: systemClock,
			log: createMemoryLogger(),
			publish: () => {},
		});
		await service.tick();
		script("later", `#!/bin/sh\necho '{"event":"ready","nodeId":"abc"}'\nexec cat >/dev/null\n`, 0o755);
		await waitFor(() => s.state() === "ready");
		await service.tick();
		assert.equal(readMachine(machinePath)?.irohNodeId, "abc");
		await service.stop();
	});
});
