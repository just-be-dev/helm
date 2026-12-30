/**
 * A `helm-iroh` that dies (or stops listening) while it is written to: its requests fail with its own
 * reason and nothing is left uncaught, which would stop helmd. The sidecar is a shell script.
 */

import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { ProcessSidecar } from "../../src/daemon/transfer/sidecar.ts";
import { tempHome } from "../helpers.ts";

describe("a helm-iroh that dies while it is written to", { timeout: 20_000 }, () => {
	const dirs = tempHome("helm-iroh-death-");
	const running: ProcessSidecar[] = [];
	after(async () => {
		for (const s of running) await s.stop();
		dirs.cleanup();
	});
	/** Closes its stdin, says it is ready, then runs `rest`. */
	const deaf = (name: string, rest: string) => {
		const binary = join(dirs.home, name);
		writeFileSync(binary, `#!/bin/sh\nexec 0<&-\necho '{"event":"ready","nodeId":"abc"}'\n${rest}\n`);
		chmodSync(binary, 0o755);
		const s = new ProcessSidecar({ binary, dir: dirs.home, restart: false, log: createMemoryLogger() });
		running.push(s);
		return s;
	};

	it("rejects every waiting request with the exit code and what it said", async () => {
		const s = deaf("dies", "sleep 0.3\necho 'thread main panicked: disk full' >&2\nexit 3");
		await s.ready();
		const results = await Promise.allSettled([s.status(), s.import("/x".repeat(200_000))]);
		for (const r of results) {
			assert.equal(r.status, "rejected");
			assert.match(String(r.reason), /helm-iroh exited \(code 3\): thread main panicked: disk full/);
		}
	});

	it("ends one that lives on without reading, so the request does not wait forever", async () => {
		const s = deaf("lingers", "exec sleep 30");
		await s.ready();
		await assert.rejects(s.status(), /helm-iroh exited \(SIGKILL\)/);
	});
});
