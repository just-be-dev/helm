import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { resolveAgent } from "../../src/cli/commands.ts";
import { classifierProviders, parseModelList } from "../../src/cli/doctor.ts";
import type { CliIO } from "../../src/cli/io.ts";
import { parseSendArgs, runCli } from "../../src/cli/main.ts";
import { findPi, PiNotFoundError } from "../../src/cli/pi.ts";
import { connectHelm, extensionEntryPath } from "../../src/client/index.ts";
import { socketAlive } from "../../src/daemon/lock.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { AgentInfo } from "../../src/protocol/methods.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { startTestHelm, type TestHelm } from "../agent/harness.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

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
	env: { HELM_ROLE: pick("HELM_ROLE"), HELM_HOME: pick("HELM_HOME"), HELM_TOKEN: pick("HELM_TOKEN"), HELM_PI_BIN: pick("HELM_PI_BIN"), HELM_THREAD_ID: pick("HELM_THREAD_ID"), HELM_AGENT_ID: pick("HELM_AGENT_ID") },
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
	const info = (id: string, name: string, alias?: string): AgentInfo =>
		// SAFETY: resolveAgent reads only agent.id, name, and alias.
		({ agent: { id, name, ...(alias ? { alias } : {}) } }) as unknown as AgentInfo;
	const agents = [info("board", "Board"), info("warp-agent", "Warp agent", "warp"), info("warp-ui", "Warp UI")];

	it("resolveAgent matches id, alias, name, prefix, then a word, and refuses ambiguity", () => {
		assert.equal(resolveAgent(agents, "board").agent.id, "board");
		assert.equal(resolveAgent(agents, "@warp").agent.id, "warp-agent");
		assert.equal(resolveAgent(agents, "Warp UI").agent.id, "warp-ui");
		assert.equal(resolveAgent(agents, "boa").agent.id, "board");
		assert.equal(resolveAgent(agents, "agent").agent.id, "warp-agent");
		assert.throws(() => resolveAgent(agents, "war"), /matches several agents/);
		assert.throws(() => resolveAgent(agents, "gate"), /no agent matches/);
	});

	it("parses pi --list-models and classifier providers", () => {
		const models = parseModelList(
			"provider   model              context\nanthropic  claude-haiku-4-5   200K\ncloudflare-workers-ai @cf/cloudflare/clef 8K\n",
		);
		assert.ok(models.has("anthropic/claude-haiku-4-5"));
		assert.ok(models.has("cloudflare-workers-ai/@cf/cloudflare/clef"));
		assert.equal(models.size, 2);
		assert.deepEqual(
			classifierProviders(["cloudflare-workers-ai/@cf/a", "cloudflare-workers-ai/@cf/b", "other/x", "bad"]),
			["cloudflare-workers-ai", "other"],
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

	it("network retry: online resumes, still offline exits 1", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["network", "retry"], io), 0);
		assert.match(io.out.join(""), /^Online\. Nothing was waiting\.\n$/);
		assert.deepEqual(helm.calls.at(-1), {
			method: "network.retry",
			params: {},
			role: "cli",
			agentId: undefined,
			threadId: undefined,
		});

		await helm.stop();
		helm = await startTestHelm({
			overrides: {
				"network.retry": () => ({
					network: { state: "offline", since: new Date().toISOString(), error: "getaddrinfo ENOTFOUND example.com" },
					resumed: [],
				}),
			},
		});
		env = { ...env, ...testEnv(helm.home) };
		io = captureIO(env);
		assert.equal(await runCli(["network", "retry", "board-1"], io), 1);
		assert.match(io.out.join(""), /Still offline: getaddrinfo ENOTFOUND example\.com/);
		assert.deepEqual(helm.calls.at(-1)?.params, { threadId: "board-1" });

		io = captureIO(env);
		assert.equal(await runCli(["network", "retry", "--json"], io), 1);
		assert.equal(JSON.parse(io.out.join("")).network.state, "offline");
		await assert.rejects(runCli(["network", "check"], captureIO(env)), /usage: helm network retry/);
	});

	it("handoff asks the source agent through agent.handoffRequest", async () => {
		const io = captureIO(env);
		const args = ["handoff", "--from", "research", "--to", "board", "--title", "Auth", "the", "auth", "comparison"];
		assert.equal(await runCli(args, io), 0);
		assert.match(io.out.join(""), /Asked research to hand off to board \(started\)/);
		assert.deepEqual(helm.calls.at(-1)?.params, {
			from: "research",
			to: "board",
			about: "the auth comparison",
			title: "Auth",
		});
		await assert.rejects(runCli(["handoff", "--to", "board", "x"], captureIO(env)), /usage: helm handoff/);
		await assert.rejects(runCli(["handoff", "--from", "a", "--to", "b"], captureIO(env)), /usage: helm handoff/);
	});

	it("status, agents, threads, and digest print text and JSON", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["status"], io), 0);
		const status = io.out.join("");
		assert.match(status, /1 agent · 2 threads/);
		assert.match(status, /○ Board/);

		io = captureIO(env);
		await runCli(["status", "--json"], io);
		assert.equal(JSON.parse(io.out.join("")).counts.agents, 1);

		io = captureIO(env);
		await runCli(["agents"], io);
		assert.match(io.out.join(""), /Board \(board @bd\)\n {2}purpose: {2}Ship the inspector restyle/);

		io = captureIO(env);
		await runCli(["threads", "bd"], io);
		assert.match(io.out.join(""), /board-1 +idle +Fix flaky e2e +Found the race/);
		assert.deepEqual(helm.calls.at(-1)?.params, { agentId: "board", includeArchived: false });

		io = captureIO(env);
		await runCli(["threads", "--state", "running,needs_input", "--json"], io);
		assert.deepEqual(helm.calls.at(-1)?.params, { states: ["running", "needs_input"], includeArchived: false });
		await assert.rejects(runCli(["threads", "--state", "sleeping"], captureIO(env)), /unknown state/);

		io = captureIO(env);
		await runCli(["digest", "board"], io);
		assert.match(io.out.join(""), /Board/);
	});

	it("agent links lists, adds (replacing by label) and removes deployment links", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["agent", "links", "bd"], io), 0);
		assert.match(io.out.join(""), /Board has no deployment links/);

		io = captureIO(env);
		await runCli(["agent", "links", "bd", "add", "https://old.workers.dev", "--label", "prod"], io);
		await runCli(
			["agent", "links", "bd", "add", "https://board.workers.dev", "--label", "prod", "--env", "Cloudflare Workers"],
			captureIO(env),
		);
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			set: { url: "https://board.workers.dev", label: "prod", env: "Cloudflare Workers" },
		});
		io = captureIO(env);
		await runCli(["agent", "links", "board"], io);
		assert.match(
			io.out.join(""),
			/Board is live at:\n {2}prod: https:\/\/board\.workers\.dev \(Cloudflare Workers\)\n$/,
		);

		io = captureIO(env);
		await runCli(["agent", "links", "board", "--json"], io);
		assert.equal(JSON.parse(io.out.join("")).deployments.length, 1);

		await assert.rejects(runCli(["agent", "links", "board", "add", "ftp://x"], captureIO(env)), /http\(s\)/);
		await assert.rejects(runCli(["agent", "links", "board", "add"], captureIO(env)), /url/);

		io = captureIO(env);
		await runCli(["agent", "links", "board", "remove", "prod"], io);
		assert.match(io.out.join(""), /Removed prod\.\n\nBoard has no deployment links/);
	});

	it("costs prints the breakdown, narrows to an agent, and takes --range and --json", async () => {
		const now = new Date().toISOString();
		const [provider, model] = ["anthropic", "claude-opus-5-5"];
		const turn = (cost: number) => ({
			type: "message",
			timestamp: now,
			message: {
				role: "assistant",
				provider,
				model,
				usage: { input: 5, output: 50, cacheRead: 900, cacheWrite: 45, cost: { total: cost } },
			},
		});
		const sessions = join(helm.home, "agents", "board", "sessions");
		mkdirSync(sessions, { recursive: true });
		writeFileSync(join(sessions, "board-1.jsonl"), `${JSON.stringify(turn(1.5))}\n${JSON.stringify(turn(0.5))}\n`);
		writeFileSync(join(sessions, "board-agent.jsonl"), `${JSON.stringify(turn(0.25))}\n`);

		let io = captureIO(env);
		assert.equal(await runCli(["costs"], io), 0);
		const text = io.out.join("");
		assert.match(
			text,
			/^Costs, last 7 days \(since [0-9-]+\): \$2\.25 · 3 model calls · cache reads 95% of prompt tokens/,
		);
		assert.match(text, /By role\n {2}thread +\$2\.00 +89% +2 calls\n {2}agent +\$0\.25/);
		assert.match(text, /Top threads \(2 of 2\)\n +\$2\.00 +board-1 +Fix flaky e2e +coding · claude-haiku-4-5 · idle/);
		assert.deepEqual(helm.calls.at(-1)?.params, { range: "7d", topThreads: 10 });

		io = captureIO(env);
		await runCli(["costs", "bd", "--range", "all", "--json"], io);
		assert.equal(JSON.parse(io.out.join("")).total.costUsd, 2.25);
		assert.deepEqual(helm.calls.at(-1)?.params, { range: "all", topThreads: 10, agentId: "board" });

		// --profile narrows to the calls made on one profile's login, by id or name.
		io = captureIO(env);
		assert.equal(await runCli(["costs", "--profile", "Main"], io), 0);
		assert.match(io.out.join(""), /^Costs, last 7 days, profile [Mm]ain \(since [0-9-]+\): \$2\.25/);
		assert.deepEqual(helm.calls.filter((c) => c.method === "usage.summary").at(-1)?.params, {
			range: "7d",
			topThreads: 10,
			profileId: "main",
		});
		await assert.rejects(runCli(["costs", "--profile", "nope"], captureIO(env)), /no profile "nope"/);
		await assert.rejects(
			runCli(["costs", "--range", "1y"], captureIO(env)),
			/--range must be one of today, 7d, 30d, all/,
		);
	});

	it("send delivers as the user and --wait prints the matching reply", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["send", "board", "fix", "the", "flake"], io), 0);
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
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
		assert.equal(
			helm.calls.some((c) => c.method === "agent.create"),
			false,
			"an existing agent is sent to",
		);
	});

	it("send to an ambiguous reference refuses; reading or changing a missing agent fails and creates nothing", async () => {
		await assert.rejects(runCli(["digest", "nobody"], captureIO(env)), /no agent matches "nobody"/);
		await assert.rejects(runCli(["threads", "nobody"], captureIO(env)), /no agent matches "nobody"/);
		await assert.rejects(runCli(["worktrees", "nobody"], captureIO(env)), /no agent matches "nobody"/);
		assert.equal(
			helm.calls.some((c) => c.method === "agent.create"),
			false,
		);
	});

	it("send: options go before the message or after all of it; a dash word inside it is an error, never cut short", async () => {
		assert.deepEqual(parseSendArgs(["api", "--wait", "hello"]), {
			ref: "api",
			words: ["hello"],
			options: { wait: true },
		});
		assert.deepEqual(parseSendArgs(["--mode", "steer", "api", "fix", "it", "--wait", "--timeout", "5"]), {
			ref: "api",
			words: ["fix", "it"],
			options: { mode: "steer", wait: true, timeout: "5" },
		});
		assert.deepEqual(parseSendArgs(["api", "--", "fix", "the", "-n", "5", "case"]).words, [
			"fix",
			"the",
			"-n",
			"5",
			"case",
		]);
		assert.deepEqual(parseSendArgs(["bd", "-", "--wait"]), { ref: "bd", words: ["-"], options: { wait: true } });
		assert.deepEqual(parseSendArgs(["api", "a", "-", "b"]).words, ["a", "-", "b"]);
		assert.throws(() => parseSendArgs(["api", "fix", "the", "-n", "5"]), /"-n" looks like an option/u);
		assert.throws(() => parseSendArgs(["api", "fix", "the", "--verbose", "flag"]), /"--verbose" looks like an option/u);
		assert.throws(() => parseSendArgs(["api", "--verbose", "x"]), /looks like an option/u);
		const io = captureIO(env);
		assert.equal(await runCli(["send", "board", "--", "fix", "the", "-n", "5", "case"], io), 0);
		const sent = helm.calls.at(-1)?.params as { text: string } | undefined;
		assert.equal(sent?.text, "fix the -n 5 case");
		await new Promise((resolve) => setTimeout(resolve, 60)); // the harness publishes its reply after 20 ms
		await assert.rejects(runCli(["send", "board", "fix", "the", "-n", "5"], captureIO(env)), /looks like an option/u);
	});

	it("agent set changes an agent's settings; agents shows them; bad input is refused before helmd", async () => {
		const pi = writeFakePi(join(fakeDir, "listbin"));
		writeFileSync(
			pi,
			`#!/bin/sh\nprintf 'provider model context\\nanthropic claude-sonnet-5-5 1M\\nanthropic claude-haiku-5-5 200K\\n'\n`,
		);
		const setEnv = { ...env, HELM_PI_BIN: pi };
		let io = captureIO(setEnv);
		assert.equal(
			await runCli(
				["agent", "set", "bd", "--model", "anthropic/claude-sonnet-5-5", "--thinking", "low"].concat([
					"--coding",
					"anthropic/claude-sonnet-5-5",
					"--max-threads",
					"3",
				]),
				io,
			),
			0,
		);
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			patch: {
				model: { provider: "anthropic", id: "claude-sonnet-5-5" },
				thinking: "low",
				threadModels: { coding: { provider: "anthropic", id: "claude-sonnet-5-5" } },
				limits: { maxThreads: 3 },
			},
		});
		assert.match(io.out.join(""), /model: +anthropic\/claude-sonnet-5-5 · thinking low/u);
		assert.match(io.out.join(""), /max threads: 3/u);
		io = captureIO(setEnv);
		await runCli(["agents"], io);
		assert.match(io.out.join(""), /threads: +coding anthropic\/claude-sonnet-5-5 · simple/u);
		io = captureIO(setEnv);
		assert.equal(
			await runCli(
				[
					"agent",
					"set",
					"bd",
					"--allow",
					"anthropic/claude-haiku-5-5:low",
					"--disallow",
					"anthropic/claude-sonnet-5-5",
				],
				io,
			),
			0,
		);
		assert.deepEqual(helm.calls.at(-1)?.params, {
			agentId: "board",
			patch: {
				threadAllowedAdd: [{ model: { provider: "anthropic", id: "claude-haiku-5-5" }, maxThinking: "low" }],
				threadAllowedRemove: [{ provider: "anthropic", id: "claude-sonnet-5-5" }],
			},
		});
		const calls = helm.calls.length;
		await assert.rejects(
			runCli(["agent", "set", "bd", "--model", "anthropic/claude-nope"], captureIO(setEnv)),
			/not in `pi --list-models`/u,
		);
		await assert.rejects(runCli(["agent", "set", "bd", "--thinking", "huge"], captureIO(setEnv)), /--thinking must/u);
		await assert.rejects(runCli(["agent", "set", "bd", "--max-threads", "0"], captureIO(setEnv)), /at least 1/u);
		await assert.rejects(runCli(["agent", "set", "bd"], captureIO(setEnv)), /nothing to change/u);
		const legacy = captureIO(setEnv);
		await assert.rejects(runCli(["captain", "set", "bd", "--max-crew", "0"], legacy), /at least 1/u);
		assert.match(legacy.err.join(""), /"helm captain" is now "helm agent"/u);
		assert.match(legacy.err.join(""), /--max-crew is now --max-threads/u);
		await assert.rejects(runCli(["status", "--model", "x/y"], captureIO(setEnv)), /does not take --model/u);
		assert.deepEqual(
			helm.calls.slice(calls).filter((c) => c.method === "agent.update"),
			[],
			"no change reached helmd",
		);
	});

	it("agent set --purpose replaces the purpose and refuses an empty one", async () => {
		const io = captureIO(env);
		assert.equal(await runCli(["agent", "set", "bd", "--purpose", "  Ship the inspector.  "], io), 0);
		assert.deepEqual(helm.calls.at(-1)?.params, { agentId: "board", patch: { purpose: "Ship the inspector." } });
		assert.match(io.out.join(""), /purpose: +/u);
		const calls = helm.calls.length;
		await assert.rejects(
			runCli(["agent", "set", "bd", "--purpose", " "], captureIO(env)),
			/--purpose must not be empty/u,
		);
		assert.equal(helm.calls.length, calls);
	});

	it("worktrees lists thread worktrees and --remove removes only the removable ones", async () => {
		let io = captureIO(env);
		assert.equal(await runCli(["worktrees"], io), 0);
		const text = io.out.join("");
		assert.match(text, /board-7 +archived +clean, merged {2}\[removable\]/u);
		assert.match(text, /board-8 +archived +uncommitted changes, not merged\n/u);
		assert.match(text, /1 worktree can be removed: helm worktrees --remove/u);
		io = captureIO(env);
		assert.equal(await runCli(["worktrees", "--remove"], io), 0);
		assert.deepEqual(
			helm.calls.filter((c) => c.method === "worktree.remove").map((c) => c.params),
			[{ threadId: "board-7" }],
		);
		assert.match(io.out.join(""), /board-7: removed \/wt\/board\/board-7, deleted helm\/board\/board-7/u);
	});

	it("opens Dispatch: real pi, dispatch cwd and session dir, --continue, Orchestrator model, extension, role", async () => {
		const pi = writeFakePi(join(fakeDir, "bin"));
		writeFileSync(
			join(helm.home, "config.json"),
			JSON.stringify({ models: { dispatch: "anthropic/claude-haiku-4-5" }, pi: { extraArgs: ["--no-mcp"] } }),
		);
		const paths = helmPaths(helm.home, env);
		const io = captureIO({
			...env,
			PATH: `${join(fakeDir, "bin")}:${env.PATH}`,
			HELM_TOKEN: "stale",
			HELM_ROLE: "thread",
		});
		assert.equal(await runCli(["--", "--thinking", "high"], io), 0);
		const got = JSON.parse(readFileSync(env.FAKE_PI_OUT as string, "utf8"));
		assert.deepEqual(got.argv, [
			"--session-dir",
			paths.dispatchSessions,
			"--continue",
			"--model",
			"anthropic/claude-haiku-4-5",
			"-e",
			extensionEntryPath(),
			"--no-mcp",
			"--thinking",
			"high",
		]);
		assert.equal(got.cwd, paths.dispatchDir);
		assert.deepEqual(got.env, {
			HELM_ROLE: "dispatch",
			HELM_HOME: helm.home,
			HELM_TOKEN: null,
			HELM_PI_BIN: pi,
			HELM_THREAD_ID: null,
			HELM_AGENT_ID: null,
		});
	});

	it("passes --model and --thinking only for a new Dispatch session or when config changed them", async () => {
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

		config({ dispatch: "anthropic/claude-haiku-4-5", dispatchThinking: "low" });
		assert.deepEqual(flags(await launch()), ["--model", "anthropic/claude-haiku-4-5", "--thinking", "low"], "new");
		assert.deepEqual(JSON.parse(readFileSync(join(paths.dispatchDir, "launch.json"), "utf8")), {
			model: "anthropic/claude-haiku-4-5",
			thinking: "low",
		});
		// Pi wrote the session; the user may have switched models with /model since.
		mkdirSync(paths.dispatchSessions, { recursive: true });
		writeFileSync(join(paths.dispatchSessions, "2026-01-01_x.jsonl"), "{}\n");
		assert.deepEqual(flags(await launch()), [], "unchanged config: the session keeps its own model");
		config({ dispatch: "anthropic/claude-sonnet-4-5", dispatchThinking: "low" });
		assert.deepEqual(flags(await launch()), ["--model", "anthropic/claude-sonnet-4-5"], "the model changed");
		config({ dispatch: "anthropic/claude-sonnet-4-5", dispatchThinking: "off" });
		assert.deepEqual(flags(await launch()), ["--thinking", "off"], "the thinking level changed");
		config({ dispatch: "anthropic/claude-sonnet-4-5", dispatchThinking: "loud" });
		assert.deepEqual(flags(await launch()), [], "not a thinking level: ignored");
		config({ dispatch: "anthropic/claude-sonnet-4-5" });
		assert.deepEqual(flags(await launch()), [], "removing dispatchThinking leaves the session's level alone");
	});

	it("returns pi's exit code", async () => {
		writeFakePi(join(fakeDir, "bin"));
		const io = captureIO({ ...env, PATH: `${join(fakeDir, "bin")}:${env.PATH}`, FAKE_PI_EXIT: "7" });
		assert.equal(await runCli([], io), 7);
	});

	it("open releases the thread, runs pi on its session file in the thread's Helm role, and reclaims it", async () => {
		writeFakePi(join(fakeDir, "bin"));
		const io = captureIO({ ...env, PATH: `${join(fakeDir, "bin")}:${env.PATH}`, HELM_ROLE: "agent" });
		assert.equal(await runCli(["open", "board-1"], io), 0);
		const methods = helm.calls.map((c) => c.method);
		assert.deepEqual(methods, ["thread.get", "thread.release", "thread.reclaim"]);
		const release = helm.calls[1];
		assert.ok(release);
		assert.match((release.params as { heldBy: string }).heldBy, /^helm open \(pid \d+\)$/);
		const got = JSON.parse(readFileSync(env.FAKE_PI_OUT as string, "utf8"));
		assert.equal((release.params as { withToken?: boolean }).withToken, true);
		assert.deepEqual(got.argv.slice(0, 3), ["--session", helm.workThread.sessionFile, "-e"]);
		assert.match(got.argv[3], /extension[/\\]index\.(ts|js)$/);
		assert.equal(got.env.HELM_ROLE, "thread", "the caller's stale HELM_ROLE is replaced by the thread's");
		assert.equal(got.env.HELM_THREAD_ID, helm.workThread.id);
		assert.equal(got.env.HELM_AGENT_ID, helm.workThread.agentId);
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

	it("read commands do not start helmd (starting it would resume interrupted work)", async () => {
		const { home, cleanup } = tempHome("helm-r-");
		try {
			const env = testEnv(home);
			for (const args of [["status"], ["agents"], ["digest"], ["threads"]]) {
				await assert.rejects(runCli(args, captureIO(env)), (error: Error & { exitCode?: number }) => {
					assert.match(error.message, /helmd is not running/u);
					assert.equal(error.exitCode, 3);
					return true;
				});
			}
			assert.equal(await socketAlive(helmPaths(home, env).socket), false);
		} finally {
			cleanup();
		}
	});

	it("stays stopped after helm daemon stop: an open Dispatch and helm status do not start it again", async () => {
		// WP8 (reproduced live): with a Dispatch open, `helm daemon stop` was undone within 300 ms by the
		// Dispatch's reconnect (ensureDaemon), and the new helmd woke every interrupted agent.
		const { home, cleanup } = tempHome("helm-d-");
		const env = testEnv(home);
		const paths = helmPaths(home, env);
		const dispatch = await (async () => {
			assert.equal(await runCli(["daemon", "start"], captureIO(env)), 0);
			return connectHelm({ role: "dispatch", home, env });
		})();
		try {
			assert.equal(await runCli(["daemon", "stop"], captureIO(env)), 0);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			assert.equal(await socketAlive(paths.socket), false, "Dispatch did not start helmd again");
			await assert.rejects(runCli(["status"], captureIO(env)), /helmd is stopped/);
			assert.equal(await socketAlive(paths.socket), false, "helm status did not start it either");
			// Started on purpose: Dispatch reconnects by itself.
			assert.equal(await runCli(["daemon", "start"], captureIO(env)), 0);
			const deadline = Date.now() + 10_000;
			while (dispatch.status !== "connected" && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(dispatch.status, "connected");
		} finally {
			await dispatch.close();
			await runCli(["daemon", "stop", "--force"], captureIO(env));
			cleanup();
		}
	});
});

describe("helm send to an agent that does not exist", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-cli-auto-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("creates it through helmd, delivers the message as its first, and --wait prints the reply", async () => {
		const world = new FakePiWorld({
			respond: ({ text }) => (text.endsWith("write the notes for 0.4") ? "Notes drafted." : "ok"),
		});
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "The board app" });
		const env = testEnv(home);
		const io = captureIO(env);
		assert.equal(
			await runCli(["send", "Release Notes", "write the notes for 0.4", "--wait", "--timeout", "10"], io),
			0,
		);
		assert.equal(io.out.join(""), "Notes drafted.\n");
		assert.match(io.err.join(""), /no agent matched "Release Notes", so helm created Release Notes \(release-notes\)/u);
		const created = h.ctx.store.getAgent("release-notes");
		assert.ok(created, "a real agent with its Drive and thread");
		assert.equal(created.name, "Release Notes");
		assert.match(created.purpose, /^Created on demand/u);
		assert.ok(h.ctx.store.getThread("release-notes-agent"));
		const message = await h.event("agent.message", (e) => e.agentId === "release-notes");
		assert.equal(message.source, "user");
		assert.equal(message.text, "write the notes for 0.4");

		// The next send goes to it; the existing agent is untouched.
		const again = captureIO(env);
		assert.equal(await runCli(["send", "release", "and 0.3", "--json"], again), 0);
		assert.equal(JSON.parse(again.out.join("")).agentId, "release-notes");
		assert.equal(h.ctx.store.listAgents().length, 2);

		// Changing an agent that does not exist still fails.
		await assert.rejects(runCli(["agent", "set", "nobody", "--thinking", "low"], captureIO(env)), /no agent matches/u);
		assert.equal(h.ctx.store.getAgent("nobody"), undefined);
	});
});

describe("helm needs and helm answer", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-cli-needs-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("lists open items with options and answers one, which the agent receives", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await h.client.request("digest.needsYou", {
			agentId: "board",
			add: { id: "db", text: "Which migration?", options: [{ label: "Blue/green", description: "no downtime" }] },
		});
		const env = testEnv(home);
		let io = captureIO(env);
		assert.equal(await runCli(["needs"], io), 0);
		const listed = io.out.join("");
		assert.match(listed, /⚑ db {2}Board · \d+m ago · open\n {2}Which migration\?\n {4}- Blue\/green: no downtime/u);
		assert.match(listed, /helm answer <id>/u);

		await assert.rejects(runCli(["answer", "db"], captureIO(env)), /usage: helm answer/u);
		io = captureIO(env);
		assert.equal(await runCli(["answer", "db", "--option", "blue/green", "go", "ahead"], io), 0);
		assert.match(io.out.join(""), /Answered db for board/u);
		const item = h.ctx.store.getDigest("board").needsYou[0];
		assert.equal(item?.answer?.option, "Blue/green");
		assert.equal(item?.answer?.text, "go ahead");
		await waitFor(() => world.live().some((c) => c.received.some((r) => r.text.includes("needs-you item `db`"))));

		io = captureIO(env);
		await runCli(["needs", "--json"], io);
		assert.equal(JSON.parse(io.out.join("")).items[0].answer.option, "Blue/green");
		io = captureIO(env);
		await runCli(["needs"], io);
		assert.match(io.out.join(""), /answered, waiting for the agent[\s\S]*your answer: Blue\/green — go ahead/u);
	});

	it("an openLink option opens the item's link, then answers", async () => {
		h = await boot(home, { world: new FakePiWorld() });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		const link = "https://example.com/approve";
		await h.client.request("digest.needsYou", {
			agentId: "board",
			add: {
				id: "mcp",
				text: "Approve?",
				link,
				options: [{ label: "Open approval" }, { label: "Decline" }],
			},
		});
		// helmd sets `openLink` itself (from `elicitation.open`); mark the stored option directly.
		const stored = h.ctx.store.getDigest("board").needsYou[0]?.options?.[0];
		assert.ok(stored);
		stored.openLink = true;
		const env = testEnv(home);
		let io = captureIO(env);
		assert.equal(await runCli(["needs"], io), 0);
		assert.match(io.out.join(""), /- Open approval \(opens the link\)[\s\S]*https:\/\/example\.com\/approve/u);
		const opened: string[] = [];
		io = { ...captureIO(env), openUrl: (u: string) => opened.push(u) };
		assert.equal(await runCli(["answer", "mcp", "--option", "open approval"], io), 0);
		assert.deepEqual(opened, [link]);
		assert.match(
			(io as ReturnType<typeof captureIO>).out.join(""),
			/Opening https[\s\S]*Answered mcp for board.*Link: https/u,
		);
		assert.equal(h.ctx.store.getDigest("board").needsYou[0]?.answer?.option, "Open approval");
	});
});
