/**
 * `video.ensureCorte`: Helm's pinned corte toolchain, installed once with a fake Bun, mise and
 * corte (no network), idempotent, `checkOnly`, one install at a time, `installing` past the wait.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { videoPlugin } from "../../src/daemon/video/index.ts";
import {
	compareVersions,
	corteWrapper,
	inspectCorteToolchain,
	installCorteToolchain,
	STAMP_FILE,
	type ToolRunner,
} from "../../src/daemon/video/toolchain.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { CORTE_TOOLCHAIN } from "../../src/protocol/video.ts";
import { tempHome, testEnv } from "../helpers.ts";

interface Fake {
	run: ToolRunner;
	calls: string[];
	/** Resolves held installs (`hold: true`). */
	release: () => void;
}

/** Bun on PATH at `bunVersion`, `bun install` and `corte install speech` that make their files. */
function fakeTools(
	root: string,
	opts: { bunVersion?: string; noMise?: boolean; hold?: boolean; failInstall?: boolean } = {},
): Fake {
	const bin = join(root, "fake-bin");
	mkdirSync(bin, { recursive: true });
	const bun = join(bin, "bun");
	writeFileSync(bun, "#!/bin/sh\n");
	chmodSync(bun, 0o755);
	const calls: string[] = [];
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const run: ToolRunner = async (command, args, options) => {
		calls.push(
			[command.endsWith("/bun") ? "bun" : command, ...args.map((a) => (a.endsWith("cli.js") ? "cli.js" : a))].join(" "),
		);
		if (command === "bun") return { code: 0, stdout: `${bun}\n${opts.bunVersion ?? "1.4.5"}\n`, stderr: "" };
		if (command === "mise") {
			if (opts.noMise) return { code: 127, stdout: "", stderr: "not found" };
			if (args[0] === "where") {
				mkdirSync(join(root, "mise-bun", "bin"), { recursive: true });
				writeFileSync(join(root, "mise-bun", "bin", "bun"), "");
				return { code: 0, stdout: `${join(root, "mise-bun")}\n`, stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		}
		if (args[0] === "install" && args[1] === "--no-progress") {
			if (opts.hold) await held;
			if (opts.failInstall) return { code: 1, stdout: "", stderr: "error: no network" };
			const cli = join(options.cwd ?? "", "node_modules", "corte-video", "cli.js");
			mkdirSync(join(cli, ".."), { recursive: true });
			writeFileSync(cli, "");
			return { code: 0, stdout: "", stderr: "" };
		}
		if (args[1] === "install" && args[2] === "speech") {
			mkdirSync(join(options.env.CORTE_CACHE ?? "", "models", `${args[3]}-abc1234`), { recursive: true });
			return { code: 0, stdout: "", stderr: "" };
		}
		return { code: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}` };
	};
	return { run, calls, release: () => release() };
}

describe("corte toolchain", () => {
	let home: string;
	let cleanup: () => void;
	let env: NodeJS.ProcessEnv;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-video-"));
		env = { ...testEnv(home), CORTE_CACHE: join(home, "corte-cache") };
	});
	afterEach(() => cleanup());

	it("installs the pin, the speech model, the wrapper and the stamp once", async () => {
		const fake = fakeTools(home);
		assert.equal(inspectCorteToolchain(home, env).ready, false);
		const first = await installCorteToolchain(home, { run: fake.run, env });
		assert.equal(first.ready, true, JSON.stringify(first));
		assert.equal(first.installed, true);
		assert.equal(first.command, join(home, "tools", "corte", "bin", "corte"));
		assert.deepEqual(fake.calls, [
			"bun -e console.log(process.execPath + '\\n' + Bun.version)",
			"bun install --no-progress",
			`bun cli.js install speech ${CORTE_TOOLCHAIN.speechModel}`,
		]);
		const pkg = JSON.parse(readFileSync(join(home, "tools", "corte", "package.json"), "utf8"));
		assert.equal(pkg.dependencies["corte-video"], CORTE_TOOLCHAIN.corteVideo);
		const stamp = JSON.parse(readFileSync(join(home, "tools", "corte", STAMP_FILE), "utf8"));
		assert.equal(stamp.bunVersion, "1.4.5");
		assert.match(readFileSync(first.command ?? "", "utf8"), /exec '.*\/fake-bin\/bun' '.*cli\.js' "\$@"/);

		const again = await installCorteToolchain(home, { run: fake.run, env });
		assert.equal(again.ready, true);
		assert.equal(again.installed, false);
		assert.equal(fake.calls.length, 3, "a ready toolchain runs nothing");
	});

	it("installs only the speech model when that alone is missing", async () => {
		await installCorteToolchain(home, { run: fakeTools(home).run, env });
		const otherCache = { ...env, CORTE_CACHE: join(home, "other-cache") };
		const missing = inspectCorteToolchain(home, otherCache);
		assert.equal(missing.ready, false);
		assert.match(missing.problems?.join() ?? "", /speech model/);
		const fake = fakeTools(home);
		const result = await installCorteToolchain(home, { run: fake.run, env: otherCache });
		assert.equal(result.ready, true);
		assert.deepEqual(fake.calls, [`bun cli.js install speech ${CORTE_TOOLCHAIN.speechModel}`]);
	});

	it("uses mise's Bun when the one on PATH is too old, and says what to install without either", async () => {
		const fake = fakeTools(home, { bunVersion: "1.2.0" });
		const result = await installCorteToolchain(home, { run: fake.run, env });
		assert.equal(result.ready, true);
		assert.equal(result.bun, join(home, "mise-bun", "bin", "bun"));
		assert.ok(fake.calls.includes(`mise where bun@${CORTE_TOOLCHAIN.bun}`));

		const { home: bare, cleanup: done } = tempHome("helm-video-bare-");
		try {
			const none = await installCorteToolchain(bare, {
				run: fakeTools(bare, { bunVersion: "1.0.0", noMise: true }).run,
				env: { ...env, CORTE_CACHE: join(bare, "c") },
			});
			assert.equal(none.ready, false);
			assert.match(none.problems?.join() ?? "", /brew install/);
		} finally {
			done();
		}
	});

	it("reports a failed install as problems", async () => {
		const result = await installCorteToolchain(home, { run: fakeTools(home, { failInstall: true }).run, env });
		assert.equal(result.ready, false);
		assert.match(result.problems?.join() ?? "", /bun install failed.*no network/s);
	});

	it("compares versions and quotes the wrapper", () => {
		assert.ok(compareVersions("1.4.10", "1.4.3") > 0);
		assert.ok(compareVersions("v1.4.3", "1.4.3") === 0);
		assert.ok(compareVersions("1.3.9-canary", "1.4.3") < 0);
		assert.match(corteWrapper("/a b/it's/bun", "/c/cli.js", "/h"), /'\/a b\/it'\\''s\/bun'/);
	});
});

describe("video.ensureCorte", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-video-rpc-"));
	});
	afterEach(async () => {
		await client?.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		client = undefined;
		cleanup();
	});

	async function start(fake: Fake, waitMs?: number): Promise<HelmClient> {
		const env = { ...testEnv(home), CORTE_CACHE: join(home, "corte-cache") };
		daemon = await startDaemon({
			home,
			env,
			plugins: [videoPlugin({ run: fake.run, env, ...(waitMs !== undefined ? { waitMs } : {}) })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
		return client;
	}

	it("checkOnly inspects; the call installs once even when two come at once", async () => {
		const fake = fakeTools(home, { hold: true });
		const c = await start(fake);
		const check = await c.request("video.ensureCorte", { checkOnly: true });
		assert.equal(check.ready, false);
		assert.equal(fake.calls.length, 0);
		const a = c.request("video.ensureCorte", {});
		const b = c.request("video.ensureCorte", {});
		await new Promise((r) => setTimeout(r, 50));
		const during = await c.request("video.ensureCorte", { checkOnly: true });
		assert.equal(during.installing, true);
		fake.release();
		const [ra, rb] = await Promise.all([a, b]);
		assert.equal(ra.ready, true);
		assert.equal(rb.ready, true);
		assert.equal(fake.calls.filter((call) => call === "bun install --no-progress").length, 1);
		const after = await c.request("video.ensureCorte", {});
		assert.equal(after.ready, true);
		assert.equal(after.installed, false);
	});

	it("answers installing after the wait, and the next call joins the same install", async () => {
		const fake = fakeTools(home, { hold: true });
		const c = await start(fake, 30);
		const first = await c.request("video.ensureCorte", {});
		assert.equal(first.installing, true);
		assert.equal(first.ready, false);
		const second = c.request("video.ensureCorte", {});
		fake.release();
		await new Promise((r) => setTimeout(r, 10));
		const done = await second;
		assert.equal(done.ready, true, JSON.stringify(done));
		assert.equal(fake.calls.filter((call) => call === "bun install --no-progress").length, 1);
	});
});
