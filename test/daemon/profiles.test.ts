/**
 * Profiles through helmd: the registry, per-profile auth.json (0600, never echoed), the agent
 * directory an agent's children get, method roles, and the `helm profile` CLI. Every test uses a
 * temp HELM_HOME and a temp Pi agent directory; never ~/.helm or ~/.pi.
 */

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import type { DaemonPlugin } from "../../src/daemon/context.ts";
import { profilesPlugin } from "../../src/daemon/profiles/index.ts";
import { authHealthFor } from "../../src/daemon/profiles/auth-health.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ensureMachine } from "../../src/store/machine.ts";
import { ErrorCode, type HelmError, type HelmEvent } from "../../src/protocol/index.ts";
import type { ModelRef } from "../../src/protocol/model.ts";
import { METHOD_ROLES } from "../../src/protocol/methods.ts";
import { tempHome, testEnv, waitFor, fakeClaudePlugin } from "../helpers.ts";
import { workPlugin } from "../../src/daemon/work/index.ts";
import type { ModelCall } from "../../src/daemon/work/summarize.ts";

// Fake values only; none of these is a real credential.
const KEY = "sk-ant-FAKE-profile-1111";
const MAIN_LOGIN = { type: "oauth", access: "a-FAKE", refresh: "r-FAKE", expires: 1 };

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

describe("profiles: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let agentDir: string;
	let daemon: RunningDaemon | undefined;
	let world: FakePiWorld;
	let logs: string[];
	const clients: HelmClient[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	const start = async (plugins: DaemonPlugin[] = []): Promise<void> => {
		const logger = createMemoryLogger();
		logs = logger.lines;
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [
				supervisorPlugin({ extensionPath: null }),
				profilesPlugin({ env: { PI_CODING_AGENT_DIR: agentDir }, watchMs: 50 }),
				...plugins,
			],
			logger,
			piChildFactory: world.factory,
			disposeTimeoutMs: 5000,
		});
	};

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-ch-"));
		agentDir = join(home, "pi-agent");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: MAIN_LOGIN }), { mode: 0o600 });
		writeFileSync(join(agentDir, "settings.json"), "{}");
		// The supervisor resolves Pi's shared agent directory from its own environment.
		process.env.PI_CODING_AGENT_DIR = agentDir;
		world = new FakePiWorld();
		await start();
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close().catch(() => undefined);
		await daemon?.shutdown("test done");
		daemon = undefined;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		cleanup();
	});

	async function connect(
		role: "cli" | "dispatch" | "agent" | "thread" = "cli",
		threadId?: string,
	): Promise<HelmClient> {
		if (!daemon) throw new Error("boot first");
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: threadId ? { role, threadId, token: daemon.ctx.tokens.issue(threadId) } : { role, client: { name: "t" } },
			reconnect: false,
		});
		clients.push(client);
		return client;
	}

	it("with no profiles, the list is only main (Pi's own agent dir) and agents get no profile field", async () => {
		const cli = await connect();
		const list = await cli.request("profile.list", {});
		assert.equal(list.defaultId, "main");
		assert.equal(list.profiles.length, 1);
		assert.deepEqual(
			[list.profiles[0]?.id, list.profiles[0]?.builtin, list.profiles[0]?.default, list.profiles[0]?.agentDir],
			["main", true, true, agentDir],
		);
		assert.deepEqual(list.profiles[0]?.credentials, [
			{ provider: "anthropic", kind: "oauth", expiresAt: new Date(1).toISOString() },
		]);
		const { agent } = await cli.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		assert.equal(agent.profile, undefined);
		assert.equal(agent.profileChoice, undefined);
		await waitFor(() => world.children.length > 0);
		assert.equal(world.children[0]?.options.env?.PI_CODING_AGENT_DIR, undefined, "children inherit helmd's agent dir");
		assert.equal(existsSync(join(home, "profiles")), false, "nothing written");
	});

	it("stores a profile's key 0600 in its own agent dir; nothing secret comes back, is logged, or published", async () => {
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		const cli = await connect();
		const { profile } = await cli.request("profile.create", { name: "Personal", description: "my side projects" });
		assert.equal(profile.id, "personal");
		assert.equal(profile.agentDir, join(home, "profiles", "personal"));
		assert.equal(statSync(profile.agentDir).mode & 0o777, 0o700);
		// Everything but the credentials is shared with Pi's agent dir.
		assert.equal(readlinkSync(join(profile.agentDir, "settings.json")), join(agentDir, "settings.json"));
		assert.equal(readlinkSync(join(profile.agentDir, "extensions")), join(agentDir, "extensions"));
		assert.equal(existsSync(join(profile.agentDir, "auth.json")), false);

		const set = await cli.request("profile.setCredentials", { profileId: "personal", set: { anthropic: ` ${KEY} ` } });
		assert.deepEqual(set.changed, ["anthropic"]);
		assert.deepEqual(set.profile.credentials, [{ provider: "anthropic", kind: "api_key", keyHint: "1111" }]);
		const authPath = join(profile.agentDir, "auth.json");
		assert.equal(lstatSync(authPath).isSymbolicLink(), false);
		assert.equal(statSync(authPath).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), { anthropic: { type: "api_key", key: KEY } });
		// Pi's own auth.json is untouched.
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")), { anthropic: MAIN_LOGIN });

		const registry = ["machine.local.json", "personal.json", "personal.private.json"]
			.map((f) => readFileSync(join(home, "profiles", f), "utf8"))
			.join("\n");
		assert.equal(statSync(join(home, "profiles", "machine.local.json")).mode & 0o777, 0o600);
		const everything = [
			registry,
			JSON.stringify(set),
			JSON.stringify(await cli.request("profile.list", {})),
			JSON.stringify(events),
			logs.join("\n"),
			existsSync(join(home, "config.json")) ? readFileSync(join(home, "config.json"), "utf8") : "",
		].join("\n");
		assert.ok(!everything.includes("FAKE"), "no secret outside the profile's auth.json");

		// Refusals: an empty key, a key Pi would run as a command, a bad provider name.
		for (const [setting, pattern] of [
			[{ anthropic: "  " }, /empty/u],
			[{ anthropic: "!op read x" }, /may not start with "!"/u],
			[{ "Bad Provider": "x" }, /not a provider name/u],
		] as const)
			await assert.rejects(cli.request("profile.setCredentials", { profileId: "personal", set: setting }), pattern);
		const cleared = await cli.request("profile.setCredentials", { profileId: "personal", clear: ["anthropic"] });
		assert.deepEqual(cleared.profile.credentials, []);
	});

	it("publishes settings.changed when a profile's auth.json changes outside helmd (a Terminal login)", async () => {
		const cli = await connect();
		const { profile } = await cli.request("profile.create", { name: "Personal" });
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		writeFileSync(join(profile.agentDir, "auth.json"), JSON.stringify({ anthropic: MAIN_LOGIN }), { mode: 0o600 });
		await waitFor(() => events.some((e) => e.type === "settings.changed" && e.fields.includes("profile:personal")));
		assert.ok(!JSON.stringify(events).includes("FAKE"));
		const list = await cli.request("profile.list", {});
		assert.deepEqual(list.profiles.find((c) => c.id === "personal")?.credentials[0]?.kind, "oauth");
	});

	it("an agent's threads run with its profile's agent dir; changing the profile restarts them on the new one", async () => {
		const cli = await connect();
		await cli.request("profile.create", { name: "Personal", description: "side projects" });
		await cli.request("profile.create", { name: "Work", description: "the day job" });
		for (const profileId of ["personal", "work"])
			await cli.request("profile.setCredentials", { profileId, set: { anthropic: KEY } });
		const { agent } = await cli.request("agent.create", {
			name: "Cantrip",
			purpose: "p",
			profile: "personal",
			profileChoice: { by: "classifier", reason: "classifier: Personal 0.91" },
			firstMessage: "hi",
		});
		assert.equal(agent.profile, "personal");
		assert.deepEqual(
			[agent.profileChoice?.by, agent.profileChoice?.reason],
			["classifier", "classifier: Personal 0.91"],
		);
		await waitFor(() => world.children.length === 1 && daemon?.ctx.store.getThread(agent.threadId)?.state === "idle");
		assert.equal(world.children[0]?.options.env?.PI_CODING_AGENT_DIR, join(home, "profiles", "personal"));
		assert.equal(daemon?.ctx.store.getThread(agent.threadId)?.profile, "personal", "the child's login is recorded");

		const { thread } = await cli.request("thread.start", { agentId: "cantrip", name: "Fix", task: "t" });
		await waitFor(() => world.children.length === 2 && daemon?.ctx.store.getThread(thread.id)?.state === "idle");
		assert.equal(world.children[1]?.options.env?.PI_CODING_AGENT_DIR, join(home, "profiles", "personal"), "thread too");

		const updated = await cli.request("agent.update", { agentId: "cantrip", patch: { profile: "work" } });
		assert.equal(updated.agent.profile, "work");
		assert.equal(updated.agent.profileChoice?.by, "user");
		await waitFor(() => world.children.filter((c) => c.status === "ready").length === 0);
		await cli.request("agent.send", { agentId: "cantrip", text: "again" });
		await waitFor(() => world.children.length === 3);
		assert.equal(world.children[2]?.options.env?.PI_CODING_AGENT_DIR, join(home, "profiles", "work"));
		await waitFor(() => daemon?.ctx.store.getThread(agent.threadId)?.profile === "work");

		// Main again: no override, the children inherit Pi's own agent dir.
		await cli.request("agent.update", { agentId: "cantrip", patch: { profile: "main" } });
		await assert.rejects(
			cli.request("agent.update", { agentId: "cantrip", patch: { profile: "nope" } }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
		await assert.rejects(
			cli.request("agent.create", { name: "X", purpose: "p", profile: "nope" }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
	});

	it("a profile without a login for the model's provider fails clearly instead of borrowing Main's", async () => {
		const cli = await connect();
		await cli.request("profile.create", { name: "Warp" });
		// Warp holds a credential for another provider only; Main has an anthropic login.
		await cli.request("profile.setCredentials", { profileId: "warp", set: { openai: KEY } });
		const { agent } = await cli.request("agent.create", {
			name: "W",
			purpose: "p",
			profile: "warp",
			firstMessage: "hi",
		});
		await waitFor(() => daemon?.ctx.store.getThread(agent.threadId)?.state === "error");
		assert.match(
			daemon?.ctx.store.getThread(agent.threadId)?.error ?? "",
			/Warp has no login for anthropic: helm profile login warp anthropic/u,
		);
		assert.equal(world.children.length, 0, "no Pi started on any login");

		// With its own login it runs, on Warp's agent dir.
		await cli.request("profile.setCredentials", { profileId: "warp", set: { anthropic: KEY } });
		await cli.request("agent.send", { agentId: agent.id, text: "again" });
		await waitFor(() => world.children.length === 1);
		assert.equal(world.children[0]?.options.env?.PI_CODING_AGENT_DIR, join(home, "profiles", "warp"));
	});

	describe("a login problem lasts as long as something on the profile uses the provider", () => {
		const SUB = { provider: "pi-sub-anthropic", id: "claude-opus-5-5" };
		const OWN = { provider: "anthropic", id: "claude-sonnet-5-6" };
		const problems = async (cli: HelmClient) =>
			(await cli.request("profile.list", {})).profiles.find((p) => p.id === "warp")?.authProblems;

		/** Agent `w` on Warp (an anthropic login only), its own model and `threadModels` as given, failed on SUB. */
		const failed = async (coding: ModelRef): Promise<HelmClient> => {
			const cli = await connect();
			await cli.request("profile.create", { name: "Warp" });
			await cli.request("profile.setCredentials", { profileId: "warp", set: { anthropic: KEY } });
			await cli.request("agent.create", {
				name: "W",
				purpose: "p",
				profile: "warp",
				model: SUB,
				threadModels: { coding, simple: OWN, trivial: OWN },
				firstMessage: "hi",
			});
			await waitFor(async () => ((await problems(cli))?.length ?? 0) === 1);
			return cli;
		};

		it("switching the model clears it, and clients hear so", async () => {
			const cli = await failed(OWN);
			const [problem] = (await problems(cli)) ?? [];
			assert.equal(problem?.provider, "pi-sub-anthropic");
			assert.deepEqual(problem?.users, ["w"]);
			let told = 0;
			daemon?.ctx.onEvent((e) => {
				if (e.type === "settings.changed" && e.fields.includes("profile:warp")) told++;
			});
			await cli.request("agent.update", { agentId: "w", patch: { model: OWN } });
			assert.equal(await problems(cli), undefined);
			assert.equal(told, 1);
		});

		it("moving the agent to another profile clears it", async () => {
			const cli = await failed(SUB);
			await cli.request("agent.update", { agentId: "w", patch: { profile: "main" } });
			assert.equal(await problems(cli), undefined);
		});

		it("it stays while a thread default or the thread model list names the provider, and says which", async () => {
			const cli = await failed(SUB);
			await cli.request("agent.update", {
				agentId: "w",
				patch: { model: OWN, threadAllowed: [{ model: SUB }] },
			});
			assert.deepEqual((await problems(cli))?.[0]?.users, ["w thread defaults (coding)", "w thread model list"]);
			await cli.request("agent.update", { agentId: "w", patch: { threadModels: { coding: OWN } } });
			assert.deepEqual((await problems(cli))?.[0]?.users, ["w thread model list"]);
			await cli.request("agent.update", { agentId: "w", patch: { threadAllowed: [] } });
			assert.equal(await problems(cli), undefined);
		});

		describe("helper models on the provider", () => {
			const sub = `${SUB.provider}/${SUB.id}`;
			const calls: ModelCall[] = [];
			beforeEach(async () => {
				calls.length = 0;
				writeFileSync(
					join(home, "config.json"),
					JSON.stringify({ models: { activity: sub, thread: { trivial: sub } }, compaction: { model: sub } }),
				);
				await daemon?.shutdown("config");
				await start([
					workPlugin({
						runner: async (call) => {
							calls.push(call);
							return { text: JSON.stringify({ entries: [], earlier: "", recap: "" }), costUsd: 0 };
						},
					}),
				]);
			});

			it("without a login they run on the agent's own model and profile, and do not keep the problem", async () => {
				const cli = await failed(OWN);
				await cli.request("agent.update", { agentId: "w", patch: { model: OWN } });
				assert.equal(await problems(cli), undefined);
				await cli.request("agent.send", { agentId: "w", text: "again" });
				await waitFor(async () => {
					await cli.request("work.summarize", { agentId: "w" }).catch(() => undefined);
					return calls.length > 0;
				});
				assert.deepEqual([...new Set(calls.map((c) => c.model))], [`${OWN.provider}/${OWN.id}`]);
				assert.equal(calls[0]?.env?.PI_CODING_AGENT_DIR, join(home, "profiles", "warp"));
			});

			it("with a login that expired they keep it, by name", async () => {
				const cli = await failed(OWN);
				await cli.request("agent.update", { agentId: "w", patch: { model: OWN } });
				await cli.request("profile.setCredentials", { profileId: "warp", set: { "pi-sub-anthropic": KEY } });
				assert.ok(daemon);
				authHealthFor(daemon.ctx).report("warp", "pi-sub-anthropic", "OAuth refresh failed: invalid_grant");
				assert.deepEqual((await problems(cli))?.[0]?.users, [
					"activity summaries (Helper models)",
					"compaction (compaction.model)",
					"recent work summaries (compaction.model)",
				]);
			});
		});

		it("an error left from before a restart does not bring it back", async () => {
			const cli = await failed(OWN);
			await cli.request("agent.update", { agentId: "w", patch: { model: OWN } });
			assert.match(daemon?.ctx.store.getThread("w-agent")?.error ?? "", /no login for pi-sub-anthropic/u);
			await daemon?.shutdown("restart");
			await start();
			const again = await connect();
			assert.equal(await problems(again), undefined);
			// The message kept from the failed start goes out on the new model.
			await waitFor(() => daemon?.ctx.store.getThread("w-agent")?.state === "idle");
			assert.equal(await problems(again), undefined);
		});
	});

	it("moving an agent to another profile stops a run in progress: no further call on the old login", async () => {
		const cli = await connect();
		await cli.request("profile.create", { name: "Warp" });
		await cli.request("profile.setCredentials", { profileId: "warp", set: { anthropic: KEY } });
		let release: () => void = () => undefined;
		const prompts: string[] = [];
		world.respond = ({ text }) => {
			prompts.push(text);
			return new Promise<string>((resolve) => {
				release = () => resolve("done");
			});
		};
		// Created on Main (the default), then moved to Warp while its first run is still going.
		const { agent } = await cli.request("agent.create", { name: "W", purpose: "p", firstMessage: "hi" });
		await waitFor(() => prompts.length === 1 && daemon?.ctx.store.getThread(agent.threadId)?.state === "running");
		const old = world.children[0];
		assert.equal(old?.options.env?.PI_CODING_AGENT_DIR, undefined, "Main's login");
		assert.equal(daemon?.ctx.store.getThread(agent.threadId)?.profile, "main");

		const update = cli.request("agent.update", { agentId: agent.id, patch: { profile: "warp" } });
		// The fake settles an abort when its pending answer returns (real Pi cancels the request).
		await new Promise((r) => setTimeout(r, 50));
		release();
		await update;
		// Stopped before agent.update answered: Main's Pi is gone, the run is over, nothing more asked.
		assert.notEqual(old?.status, "ready");
		assert.equal(daemon?.ctx.store.getThread(agent.threadId)?.state, "stopped");
		assert.equal(prompts.length, 1);

		world.respond = ({ text }) => `ok: ${text}`;
		await cli.request("agent.send", { agentId: agent.id, text: "again" });
		await waitFor(() => world.children.length === 2 && daemon?.ctx.store.getThread(agent.threadId)?.state === "idle");
		assert.equal(world.children[1]?.options.env?.PI_CODING_AGENT_DIR, join(home, "profiles", "warp"));
		assert.equal(daemon?.ctx.store.getThread(agent.threadId)?.profile, "warp");
	});

	it("new agents without a choice get the default profile, recorded as such", async () => {
		const cli = await connect();
		await cli.request("profile.create", { name: "Personal", makeDefault: true });
		const { agent } = await cli.request("agent.create", { name: "Board", purpose: "p" });
		assert.equal(agent.profile, "personal");
		assert.equal(agent.profileChoice?.by, "default");
		const { agent: explicit } = await cli.request("agent.create", { name: "Ops", purpose: "p", profile: "main" });
		assert.equal(explicit.profile, "main");
		assert.equal(explicit.profileChoice?.by, "user");
	});

	it("refuses to remove main, the default, or a profile in use; removing one deletes its credentials", async () => {
		const cli = await connect();
		await cli.request("profile.create", { name: "Personal" });
		await cli.request("profile.create", { name: "Work" });
		await cli.request("profile.setCredentials", { profileId: "work", set: { anthropic: KEY } });
		await cli.request("agent.create", { name: "Board", purpose: "p", profile: "personal" });
		await assert.rejects(cli.request("profile.delete", { profileId: "main" }), /cannot be removed/u);
		await assert.rejects(cli.request("profile.delete", { profileId: "personal" }), /agents use personal: board/u);
		await cli.request("profile.setDefault", { profileId: "work" });
		await assert.rejects(cli.request("profile.delete", { profileId: "work" }), /is the default/u);
		await cli.request("profile.setDefault", { profileId: "main" });
		await cli.request("profile.delete", { profileId: "work" });
		assert.equal(existsSync(join(home, "profiles", "work")), false);
		const list = await cli.request("profile.list", {});
		assert.deepEqual(
			list.profiles.map((c) => [c.id, c.agents]),
			[
				["main", []],
				["personal", ["board"]],
			],
		);
		await assert.rejects(cli.request("profile.create", { name: "personal" }), /exists|already named/u);
	});

	it("profile.update sets machine policy, secret references and logins; private fields stay off excluded machines", async () => {
		const cli = await connect();
		await cli.request("profile.create", { name: "Warp", description: "work" });
		const here = ensureMachine(join(home, "machine.json")).id;
		const local = await cli.request("profile.update", {
			profileId: "warp",
			patch: {
				machinePolicy: { mode: "local-only", machines: ["ignored"] },
				secrets: { ANTHROPIC_API_KEY: " op://Work/Anthropic/credential " },
				logins: ["anthropic", "anthropic"],
			},
		});
		assert.deepEqual(local.profile.machinePolicy, { mode: "local-only", machines: [here] });
		assert.deepEqual(local.profile.secrets, { ANTHROPIC_API_KEY: "op://Work/Anthropic/credential" });
		assert.deepEqual(local.profile.logins, ["anthropic"]);
		assert.deepEqual(JSON.parse(readFileSync(join(home, "profiles", "warp.private.json"), "utf8")), {
			description: "work",
			secrets: { ANTHROPIC_API_KEY: "op://Work/Anthropic/credential" },
			logins: ["anthropic"],
		});

		const refused = async (patch: Record<string, unknown>, pattern: RegExp) =>
			assert.rejects(cli.request("profile.update", { profileId: "warp", patch } as never), (e: HelmError) => {
				assert.match(e.message, pattern);
				return true;
			});
		await refused({ secrets: { ANTHROPIC_API_KEY: "sk-ant-FAKE-value" } }, /<provider>:\/\/<path>/u);
		await refused({ machinePolicy: { mode: "allow", machines: [] } }, /at least one machine/u);
		await refused({ machinePolicy: { mode: "allow", machines: ["Not A Machine"] } }, /not a machine id/u);
		await refused({ logins: ["no spaces"] }, /not a provider name/u);

		const moved = await cli.request("profile.update", {
			profileId: "warp",
			patch: { machinePolicy: { mode: "allow", machines: ["work-mbp"] } },
		});
		assert.deepEqual(moved.profile.machinePolicy, { mode: "allow", machines: ["work-mbp"] });
		await refused({ description: "x" }, /may not run on this machine/u);
		await refused({ secrets: null }, /may not run on this machine/u);
		const any = await cli.request("profile.update", {
			profileId: "warp",
			patch: { machinePolicy: null, name: "Warp 2" },
		});
		assert.equal(any.profile.machinePolicy, undefined);
		const cleared = await cli.request("profile.update", { profileId: "warp", patch: { secrets: null, logins: [] } });
		assert.equal(cleared.profile.secrets, undefined);
		assert.equal(cleared.profile.logins, undefined);
		await assert.rejects(cli.request("profile.create", { name: "Profiles" }), /reserved/u);
	});

	it("an account signed in the old way asks for a new sign-in, by profile, until the plugin has one", async () => {
		const cli = await connect();
		const main = async () => (await cli.request("profile.list", {})).profiles.find((p) => p.id === "main");
		const old = {
			anthropic: { type: "oauth", access: "made-up", refresh: "made-up", expires: Date.now() + 3_600_000 },
		};
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify(old));
		assert.equal((await main())?.claude, "old_account");
		const [problem, ...rest] = (await main())?.authProblems ?? [];
		assert.deepEqual([problem?.provider, problem?.kind, rest.length], ["pi-sub-anthropic", "moved", 0]);
		fakeClaudePlugin(agentDir);
		assert.equal((await main())?.claude, "account");
		assert.equal((await main())?.authProblems, undefined);
	});

	it("profile.login prepares the agent dir and says what to run; main needs no override", async () => {
		fakeClaudePlugin(agentDir, false);
		const cli = await connect();
		await cli.request("profile.create", { name: "Personal" });
		const login = await cli.request("profile.login", { profileId: "personal" });
		// Claude: Pi with the plugin and Helm's sign-in, whichever of its two names is asked for.
		assert.equal(login.provider, "pi-sub-anthropic");
		assert.ok(login.args.includes("--no-extensions") && !login.args.includes("auth"));
		assert.equal(login.args[login.args.indexOf("-e") + 1], join(agentDir, "extensions", "pi-sub-anthropic"));
		assert.match(login.args.at(-1) ?? "", /claude-login\/index\.ts$/u);
		assert.equal(login.env.PI_CODING_AGENT_DIR, join(home, "profiles", "personal"));
		const named = await cli.request("profile.login", { profileId: "personal", provider: "anthropic" });
		assert.deepEqual(named.args, login.args);
		const main = await cli.request("profile.login", { profileId: "main", provider: "openai-codex" });
		assert.deepEqual([main.env, main.args], [{}, ["auth", "login", "openai-codex"]]);
	});

	it("threads cannot reach profiles; agents and Dispatch may only list them (agent_create's choice)", async () => {
		for (const method of Object.keys(METHOD_ROLES).filter((m) => m.startsWith("profile."))) {
			const roles = METHOD_ROLES[method as keyof typeof METHOD_ROLES];
			assert.ok(!roles.includes("thread"), `${method} is not for threads`);
			if (method !== "profile.list") assert.deepEqual(roles, ["cli"], `${method} is the user's tools only`);
		}
		const cli = await connect();
		await cli.request("profile.create", { name: "Personal" });
		const { agent } = await cli.request("agent.create", { name: "Board", purpose: "p" });
		const { thread } = await cli.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		const asAgent = await connect("agent", agent.threadId);
		const asThread = await connect("thread", thread.id);
		// Agents list profiles (no credential values) to choose one for agent_create.
		assert.equal((await asAgent.request("profile.list", {})).profiles.length, 2);
		await assert.rejects(asThread.request("profile.list", {}), (e: HelmError) => e.code === ErrorCode.Forbidden);
		for (const client of [asAgent, asThread]) {
			await assert.rejects(
				client.request("profile.setCredentials", { profileId: "personal", set: { anthropic: KEY } }),
				(e: HelmError) => e.code === ErrorCode.Forbidden,
			);
		}
		// Nor move itself to another account.
		await assert.rejects(
			asAgent.request("agent.update", { agentId: "board", patch: { profile: "personal" } }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		const dispatch = await connect("dispatch");
		assert.equal((await dispatch.request("profile.list", {})).profiles.length, 2);
		await assert.rejects(
			dispatch.request("profile.create", { name: "Sneaky" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		await waitFor(() => daemon?.ctx.store.getThread(thread.id)?.state === "idle");
	});

	it("helm profile: new, edit (key on stdin), default, list, agent set --profile, rm", async () => {
		const env = { ...testEnv(home), PI_CODING_AGENT_DIR: agentDir };
		let io = captureIO(env);
		assert.equal(await runCli(["profile", "new", "Personal", "--description", "my own projects"], io), 0);
		assert.match(
			io.out.join(""),
			/Personal \(personal\)\n {2}description: my own projects\n {2}credentials: no credentials/u,
		);
		io = captureIO(env, `${KEY}\n`);
		assert.equal(await runCli(["profile", "edit", "Personal", "--api-key", "anthropic"], io), 0);
		assert.match(io.out.join(""), /credentials: anthropic key/u);
		assert.ok(!io.out.join("").includes("FAKE"));
		io = captureIO(env);
		assert.equal(await runCli(["profile", "default", "personal"], io), 0);
		assert.match(io.out.join(""), /\[default\]/u);
		io = captureIO(env);
		assert.equal(await runCli(["profile", "list", "--json"], io), 0);
		const listed = JSON.parse(io.out.join(""));
		assert.deepEqual(
			listed.profiles.map((c: { id: string; default: boolean }) => [c.id, c.default]),
			[
				["main", false],
				["personal", true],
			],
		);

		const cli = await connect();
		await cli.request("agent.create", { name: "Cantrip", purpose: "p", profile: "main" });
		io = captureIO(env);
		assert.equal(await runCli(["agent", "set", "cantrip", "--profile", "Personal"], io), 0);
		assert.match(io.out.join(""), /profile: +personal \(set by the user\)/u);
		assert.equal(daemon?.ctx.store.getAgent("cantrip")?.profile, "personal");
		await assert.rejects(
			runCli(["agent", "set", "cantrip", "--profile", "nope"], captureIO(env)),
			/no profile "nope"/u,
		);
		await assert.rejects(runCli(["profile", "rm", "personal"], captureIO(env)), /default profile/u);
		await assert.rejects(runCli(["profile", "edit", "personal"], captureIO(env)), /nothing to change/u);
		await assert.rejects(runCli(["profile", "bogus"], captureIO(env)), /usage:/u);
	});
});
