import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { connectHelm, extensionEntryPath } from "../../src/client/index.ts";
import { resolveCaptain } from "../../src/cli/commands.ts";
import { classifierProviders, parseModelList } from "../../src/cli/doctor.ts";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { findPi, PiNotFoundError } from "../../src/cli/pi.ts";
import { socketAlive } from "../../src/daemon/lock.ts";
import type { CaptainInfo } from "../../src/protocol/methods.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv } from "../helpers.ts";
import { startTestHelm, type TestHelm } from "../captain/harness.ts";

/** A CLI IO that records output. */
function captureIO(env: NodeJS.ProcessEnv, stdin = ""): CliIO & { out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	return {
		env,
		out,
		err,
		stdout: (text) => out.push(text),
		stderr: (text) => err.push(text),
		readStdin: async () => stdin,
	};
}

/** An executable fake `pi` that records argv, cwd, and the Helm environment into $FAKE_PI_OUT. */
function writeFakePi(dir: string, name = "pi"): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
const pick = (k) => process.env[k] ?? null;
fs.writeFileSync(process.env.FAKE_PI_OUT, JSON.stringify({
	argv: process.argv.slice(2),
	cwd: process.cwd(),
	env: { HELM_ROLE: pick("HELM_ROLE"), HELM_HOME: pick("HELM_HOME"), HELM_TOKEN: pick("HELM_TOKEN"), HELM_PI_BIN: pick("HELM_PI_BIN"), HELM_THREAD_ID: pick("HELM_THREAD_ID"), HELM_CAPTAIN_ID: pick("HELM_CAPTAIN_ID") },
}));
process.exit(Number(process.env.FAKE_PI_EXIT ?? 0));
`,
	);
	chmodSync(path, 0o755);
	return path;
}

describe("findPi", () => {
	let dir: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home: dir, cleanup } = tempHome("helm-pi-"));
	});
	afterEach(() => cleanup());

	it("skips the dev dependency in node_modules/.bin and finds the real pi", () => {
		const dev = writeFakePi(join(dir, "repo", "node_modules", ".bin"));
		const real = writeFakePi(join(dir, "bin"));
		const found = findPi({ PATH: [join(dir, "repo", "node_modules", ".bin"), join(dir, "bin")].join(":") });
		assert.equal(found.path, real);
		assert.equal(found.source, "PATH");
		assert.deepEqual(found.skipped, [dev]);
	});

	it("skips a PATH entry that links into node_modules", () => {
		const target = writeFakePi(join(dir, "pkg", "node_modules", "pi-coding-agent"), "cli.js");
		mkdirSync(join(dir, "links"));
		const link = join(dir, "links", "pi");
		symlinkSync(target, link);
		assert.throws(() => findPi({ PATH: join(dir, "links") }), PiNotFoundError);
	});

	it("prefers HELM_PI_BIN, then pi.command from config", () => {
		const real = writeFakePi(join(dir, "bin"));
		const custom = writeFakePi(join(dir, "custom"), "my-pi");
		assert.equal(findPi({ PATH: join(dir, "bin"), HELM_PI_BIN: custom }).source, "HELM_PI_BIN");
		assert.equal(findPi({ PATH: join(dir, "bin") }, custom).path, custom);
		assert.equal(findPi({ PATH: join(dir, "bin") }, "pi").path, real);
		assert.throws(() => findPi({ PATH: join(dir, "bin"), HELM_PI_BIN: join(dir, "missing") }), /HELM_PI_BIN/);
	});
});

describe("CLI helpers", () => {
	const info = (id: string, name: string, alias?: string): CaptainInfo =>
		// SAFETY: resolveCaptain reads only captain.id, name, and alias.
		({ captain: { id, name, ...(alias ? { alias } : {}) } }) as unknown as CaptainInfo;
	const captains = [info("board", "Board"), info("warp-agent", "Warp agent", "warp"), info("warp-ui", "Warp UI")];

	it("resolveCaptain matches id, alias, name, prefix, then a word, and refuses ambiguity", () => {
		assert.equal(resolveCaptain(captains, "board").captain.id, "board");
		assert.equal(resolveCaptain(captains, "@warp").captain.id, "warp-agent");
		assert.equal(resolveCaptain(captains, "Warp UI").captain.id, "warp-ui");
		assert.equal(resolveCaptain(captains, "boa").captain.id, "board");
		assert.equal(resolveCaptain(captains, "agent").captain.id, "warp-agent");
		assert.throws(() => resolveCaptain(captains, "war"), /matches several captains/);
		assert.throws(() => resolveCaptain(captains, "gate"), /no captain matches/);
	});

	it("parses pi --list-models and classifier providers", () => {
		const models = parseModelList(
			"provider   model              context\nanthropic  claude-haiku-4-5   200K\ncloudflare-workers-ai @cf/cloudflare/clef 8K\n",
		);
		assert.ok(models.has("anthropic/claude-haiku-4-5"));
		assert.ok(models.has("cloudflare-workers-ai/@cf/cloudflare/clef"));
		assert.equal(models.size, 2);
		assert.deepEqual(
			classifierProviders(["cloudflare-workers-ai/@cf/a", "cloudflare-workers-ai/@cf/b", "openrouter/x", "bad"]),
			["cloudflare-workers-ai", "openrouter"],
		);
	});

	it("rejects unknown commands and options", async () => {
		const io = captureIO({});
		await assert.rejects(runCli(["bogus"], io), /unknown command "bogus"/);
		await assert.rejects(runCli(["status", "--nope"], io), /Unknown option/);
		await runCli(["--help"], io);
		assert.match(io.out.join(""), /helm daemon start\|stop\|status\|logs/);
	});
});

describe("CLI against helmd", () => {
	let helm: TestHelm;
	let env: NodeJS.ProcessEnv;
	let fakeDir: string;
	let cleanupFake: () => void;

	before(() => {
		({ home: fakeDir, cleanup: cleanupFake } = tempHome("helm-fakepi-"));
	});
	after(() => cleanupFake());
	beforeEach(async () => {
		helm = await startTestHelm();
		env = { ...testEnv(helm.home), FAKE_PI_OUT: join(fakeDir, "out.json") };
		delete env.HELM_PI_BIN;
	});
	afterEach(async () => {
		await helm.stop();
	});

	it("status, captains, threads, and digest print text and JSON", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["status"], io), 0);
		const status = io.out.join("");
		assert.match(status, /1 captain · 2 threads/);
		assert.match(status, /○ Board/);

		io = captureIO(env);
		await runCli(["status", "--json"], io);
		assert.equal(JSON.parse(io.out.join("")).counts.captains, 1);

		io = captureIO(env);
		await runCli(["captains"], io);
		assert.match(io.out.join(""), /Board \(board @bd\)\n {2}purpose: {2}Ship the inspector restyle/);

		io = captureIO(env);
		await runCli(["threads", "bd"], io);
		assert.match(io.out.join(""), /board-1 +idle +Fix flaky e2e +Found the race/);
		assert.deepEqual(helm.calls.at(-1)?.params, { captainId: "board", includeArchived: false });

		io = captureIO(env);
		await runCli(["threads", "--state", "running,needs_input", "--json"], io);
		assert.deepEqual(helm.calls.at(-1)?.params, { states: ["running", "needs_input"], includeArchived: false });
		await assert.rejects(runCli(["threads", "--state", "sleeping"], captureIO(env)), /unknown state/);

		io = captureIO(env);
		await runCli(["digest", "board"], io);
		assert.match(io.out.join(""), /Board/);
	});

	it("send delivers as the user and --wait prints the matching reply", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["send", "board", "fix", "the", "flake"], io), 0);
		assert.deepEqual(helm.calls.at(-1)?.params, {
			captainId: "board",
			text: "fix the flake",
			mode: "queue",
			fromUser: true,
		});
		assert.match(io.out.join(""), /→ Board \(started\) message m\d+/);

		io = captureIO(env, "from stdin\n");
		assert.equal(await runCli(["send", "bd", "-", "--wait", "--mode", "steer"], io), 0);
		const sendCall = helm.calls.at(-1);
		assert.ok(sendCall);
		assert.equal((sendCall.params as { mode: string }).mode, "steer");
		assert.equal(io.out.join(""), "Board heard: from stdin\n");

		await assert.rejects(runCli(["send", "board", "x", "--mode", "shout"], captureIO(env)), /--mode must be one of/);
	});

	it("opens the bridge: real pi, bridge cwd and session dir, --continue, bridge model, extension, role", async () => {
		const pi = writeFakePi(join(fakeDir, "bin"));
		writeFileSync(
			join(helm.home, "config.json"),
			JSON.stringify({ models: { bridge: "anthropic/claude-haiku-4-5" }, pi: { extraArgs: ["--no-mcp"] } }),
		);
		const paths = helmPaths(helm.home, env);
		const io = captureIO({
			...env,
			PATH: `${join(fakeDir, "bin")}:${env.PATH}`,
			HELM_TOKEN: "stale",
			HELM_ROLE: "crew",
		});
		assert.equal(await runCli(["--", "--thinking", "high"], io), 0);
		const got = JSON.parse(readFileSync(env.FAKE_PI_OUT as string, "utf8"));
		assert.deepEqual(got.argv, [
			"--session-dir",
			paths.bridgeSessions,
			"--continue",
			"--model",
			"anthropic/claude-haiku-4-5",
			"-e",
			extensionEntryPath(),
			"--no-mcp",
			"--thinking",
			"high",
		]);
		assert.equal(got.cwd, paths.bridgeDir);
		assert.deepEqual(got.env, {
			HELM_ROLE: "bridge",
			HELM_HOME: helm.home,
			HELM_TOKEN: null,
			HELM_PI_BIN: pi,
			HELM_THREAD_ID: null,
			HELM_CAPTAIN_ID: null,
		});
	});

	it("passes --model and --thinking only for a new bridge session or when config changed them", async () => {
		writeFakePi(join(fakeDir, "bin"));
		const paths = helmPaths(helm.home, env);
		const config = (models: Record<string, string>) =>
			writeFileSync(join(helm.home, "config.json"), JSON.stringify({ models }));
		const launch = async (): Promise<string[]> => {
			const io = captureIO({ ...env, PATH: `${join(fakeDir, "bin")}:${env.PATH}` });
			assert.equal(await runCli([], io), 0);
			return JSON.parse(readFileSync(env.FAKE_PI_OUT as string, "utf8")).argv;
		};
		const flags = (argv: string[]) =>
			["--model", "--thinking"].flatMap((f) => (argv.includes(f) ? [f, argv[argv.indexOf(f) + 1]] : []));

		config({ bridge: "anthropic/claude-haiku-4-5", bridgeThinking: "low" });
		assert.deepEqual(flags(await launch()), ["--model", "anthropic/claude-haiku-4-5", "--thinking", "low"], "new");
		assert.deepEqual(JSON.parse(readFileSync(join(paths.bridgeDir, "launch.json"), "utf8")), {
			model: "anthropic/claude-haiku-4-5",
			thinking: "low",
		});
		// Pi wrote the session; the user may have switched models with /model since.
		mkdirSync(paths.bridgeSessions, { recursive: true });
		writeFileSync(join(paths.bridgeSessions, "2026-01-01_x.jsonl"), "{}\n");
		assert.deepEqual(flags(await launch()), [], "unchanged config: the session keeps its own model");
		config({ bridge: "anthropic/claude-sonnet-4-5", bridgeThinking: "low" });
		assert.deepEqual(flags(await launch()), ["--model", "anthropic/claude-sonnet-4-5"], "the model changed");
		config({ bridge: "anthropic/claude-sonnet-4-5", bridgeThinking: "off" });
		assert.deepEqual(flags(await launch()), ["--thinking", "off"], "the thinking level changed");
		config({ bridge: "anthropic/claude-sonnet-4-5", bridgeThinking: "loud" });
		assert.deepEqual(flags(await launch()), [], "not a thinking level: ignored");
		config({ bridge: "anthropic/claude-sonnet-4-5" });
		assert.deepEqual(flags(await launch()), [], "removing bridgeThinking leaves the session's level alone");
	});

	it("returns pi's exit code", async () => {
		writeFakePi(join(fakeDir, "bin"));
		const io = captureIO({ ...env, PATH: `${join(fakeDir, "bin")}:${env.PATH}`, FAKE_PI_EXIT: "7" });
		assert.equal(await runCli([], io), 7);
	});

	it("open releases the thread, runs pi on its session file in the thread's Helm role, and reclaims it", async () => {
		writeFakePi(join(fakeDir, "bin"));
		const io = captureIO({ ...env, PATH: `${join(fakeDir, "bin")}:${env.PATH}`, HELM_ROLE: "captain" });
		assert.equal(await runCli(["open", "board-1"], io), 0);
		const methods = helm.calls.map((c) => c.method);
		assert.deepEqual(methods, ["thread.get", "thread.release", "thread.reclaim"]);
		const release = helm.calls[1];
		assert.ok(release);
		assert.match((release.params as { heldBy: string }).heldBy, /^helm open \(pid \d+\)$/);
		const got = JSON.parse(readFileSync(env.FAKE_PI_OUT as string, "utf8"));
		assert.equal((release.params as { withToken?: boolean }).withToken, true);
		assert.deepEqual(got.argv.slice(0, 3), ["--session", helm.crewThread.sessionFile, "-e"]);
		assert.match(got.argv[3], /extension[/\\]index\.(ts|js)$/);
		assert.equal(got.env.HELM_ROLE, "crew", "the caller's stale HELM_ROLE is replaced by the thread's");
		assert.equal(got.env.HELM_THREAD_ID, helm.crewThread.id);
		assert.equal(got.env.HELM_CAPTAIN_ID, helm.crewThread.captainId);
		assert.equal(got.env.HELM_TOKEN, "tok-open");
		assert.match(io.err.join(""), /delivering 2 waiting message/);
	});

	it("open refuses before releasing anything when pi is not runnable", async () => {
		const io = captureIO({ ...env, HELM_PI_BIN: join(fakeDir, "bin", "pi") });
		writeFakePi(join(fakeDir, "bin"));
		chmodSync(join(fakeDir, "bin", "pi"), 0o644);
		await assert.rejects(runCli(["open", "board-1"], io), /HELM_PI_BIN/);
		assert.deepEqual(helm.calls, []);
		chmodSync(join(fakeDir, "bin", "pi"), 0o755);
	});
});

describe("helm daemon", () => {
	it("starts, reports, and stops a real helmd", async () => {
		const { home, cleanup } = tempHome("helm-d-");
		const env = testEnv(home);
		const paths = helmPaths(home, env);
		try {
			let io = captureIO(env);
			assert.equal(await runCli(["daemon", "status"], io), 3);
			assert.match(io.out.join(""), /not running/);

			io = captureIO(env);
			assert.equal(await runCli(["daemon", "start"], io), 0);
			assert.match(io.out.join(""), /helmd started \(pid \d+\)/);
			io = captureIO(env);
			assert.equal(await runCli(["daemon", "start"], io), 0);
			assert.match(io.out.join(""), /already running/);

			io = captureIO(env);
			assert.equal(await runCli(["daemon", "status", "--json"], io), 0);
			assert.equal(JSON.parse(io.out.join("")).running, true);

			io = captureIO(env);
			assert.equal(await runCli(["daemon", "logs", "-n", "1"], io), 0);
			assert.match(io.out.join(""), /listening on/);
		} finally {
			const io = captureIO(env);
			await runCli(["daemon", "stop", "--force"], io);
			assert.match(io.out.join(""), /helmd stopped|not running/);
			assert.equal(await socketAlive(paths.socket), false);
			assert.match(readFileSync(paths.log, "utf8"), /shutting down \(forced\): shutdown requested by cli/);
			cleanup();
		}
	});

	it("stays stopped after helm daemon stop: an open bridge and helm status do not start it again", async () => {
		// WP8 (reproduced live): with a bridge open, `helm daemon stop` was undone within 300 ms by the
		// bridge's reconnect (ensureDaemon), and the new helmd woke every interrupted captain.
		const { home, cleanup } = tempHome("helm-d-");
		const env = testEnv(home);
		const paths = helmPaths(home, env);
		const bridge = await (async () => {
			assert.equal(await runCli(["daemon", "start"], captureIO(env)), 0);
			return connectHelm({ role: "bridge", home, env });
		})();
		try {
			assert.equal(await runCli(["daemon", "stop"], captureIO(env)), 0);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			assert.equal(await socketAlive(paths.socket), false, "the bridge did not start helmd again");
			await assert.rejects(runCli(["status"], captureIO(env)), /helmd is stopped/);
			assert.equal(await socketAlive(paths.socket), false, "helm status did not start it either");
			// Started on purpose: the bridge reconnects by itself.
			assert.equal(await runCli(["daemon", "start"], captureIO(env)), 0);
			const deadline = Date.now() + 10_000;
			while (bridge.status !== "connected" && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(bridge.status, "connected");
		} finally {
			await bridge.close();
			await runCli(["daemon", "stop", "--force"], captureIO(env));
			cleanup();
		}
	});
});
