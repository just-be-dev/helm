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
import { tempHome, waitFor } from "../helpers.ts";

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

	/** A builder whose binary is missing, in its own directory. */
	const setup = (name: string, command: string, logPath?: string) => {
		const root = join(dirs.home, name);
		mkdirSync(join(root, "sidecar"), { recursive: true });
		writeFileSync(join(root, "sidecar", "Cargo.toml"), "");
		const log = createMemoryLogger();
		const path = logPath ?? join(root, "build.log");
		return { log, builder: new SidecarBuilder({ root, logPath: path, log, now: () => 1_000_000, command }) };
	};

	it("builds without its log file when that can't be opened, and warns", async () => {
		const missing = join(dirs.home, "no-such-dir", "build.log");
		const ok = setup("no-log-ok", "echo built", missing);
		assert.equal(await ok.builder.maintain(), true);
		await waitFor(() => ok.log.lines.some((l) => /WARN.*build log.*ENOENT/.test(l)));

		const failing = setup("no-log-failing", "echo 'error: linker failed' >&2; exit 1", missing);
		assert.equal(await failing.builder.maintain(), false);
		assert.match(failing.builder.status() ?? "", /linker failed/);
	});

	it("gives the reason when a failed build's output arrives after its process exits", async () => {
		const { builder, log } = setup("late", "(sleep 0.2; echo 'error: late reason' >&2) & exit 1");
		assert.equal(await builder.maintain(), false);
		assert.match(builder.status() ?? "", /late reason/);
		assert.ok(log.lines.some((l) => /WARN.*late reason/.test(l)));
	});

	it("gives the exit code or signal when a failed build prints nothing", async () => {
		const silent = setup("silent", "exit 3");
		assert.equal(await silent.builder.maintain(), false);
		assert.match(silent.builder.status() ?? "", /exit 3/);
		const killed = setup("killed", "kill -9 $$");
		assert.equal(await killed.builder.maintain(), false);
		assert.match(killed.builder.status() ?? "", /SIGKILL/);
	});

	it("does not wait for a process the build leaves behind with its output open", async () => {
		const { builder } = setup("left-behind", "echo 'error: real reason' >&2; (sleep 6; echo late) & exit 1");
		const start = Date.now();
		assert.equal(await builder.maintain(), false);
		assert.ok(Date.now() - start < 5000, "ended before the process left behind");
		assert.match(builder.status() ?? "", /real reason/);
	});
});
