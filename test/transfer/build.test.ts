/**
 * helmd keeps `helm-iroh` built: a missing or stale binary (sources newer) runs the build command
 * once; a fresh one does not; a failed build waits before trying the same sources again.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { binaryState, releaseBinary, SidecarBuilder } from "../../src/daemon/transfer/build.ts";
import { tempHome } from "../helpers.ts";

describe("SidecarBuilder", () => {
	const dirs = tempHome("helm-iroh-build-");
	after(() => dirs.cleanup());

	it("builds when missing or stale, not when fresh, and backs off after a failure", async () => {
		const root = dirs.home;
		mkdirSync(join(root, "sidecar", "src"), { recursive: true });
		writeFileSync(join(root, "sidecar", "Cargo.toml"), "");
		writeFileSync(join(root, "sidecar", "src", "main.rs"), "");
		assert.equal(binaryState(root), "missing");

		let now = 1_000_000;
		const runs = () => readFileSync(join(root, "runs"), "utf8").trim().split("\n").length;
		const bin = releaseBinary(root);
		const make = `mkdir -p ${join(root, "sidecar", "target", "release")} && touch ${bin} && echo built`;
		const builder = new SidecarBuilder({
			root,
			logPath: join(root, "build.log"),
			log: createMemoryLogger(),
			now: () => now,
			command: make,
		});
		assert.equal(await builder.maintain(), true);
		assert.equal(binaryState(root), "fresh");
		assert.equal(await builder.maintain(), false);

		// A source newer than the binary: stale, rebuilt.
		const later = new Date(Date.now() + 60_000);
		utimesSync(join(root, "sidecar", "src", "main.rs"), later, later);
		assert.equal(binaryState(root), "stale");
		assert.equal(await builder.maintain(), true);

		// A failing build: not retried within the hour for the same sources.
		const later2 = new Date(Date.now() + 120_000);
		utimesSync(join(root, "sidecar", "src", "main.rs"), later2, later2);
		const failing = new SidecarBuilder({
			root,
			logPath: join(root, "build.log"),
			log: createMemoryLogger(),
			now: () => now,
			command: `echo run >> ${join(root, "runs")}; echo 'error: linker failed' >&2; exit 1`,
		});
		assert.equal(await failing.maintain(), false);
		assert.match(failing.status() ?? "", /linker failed/);
		assert.equal(await failing.maintain(), false);
		assert.equal(runs(), 1, "not retried within the hour");
		now += 61 * 60 * 1000;
		assert.equal(await failing.maintain(), false);
		assert.equal(runs(), 2, "retried after it");
	});
});
