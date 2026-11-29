/**
 * Charters through helmd: the registry, per-charter auth.json (0600, never echoed), the agent
 * directory a captain's children get, method roles, and the `helm charter` CLI. Every test uses a
 * temp HELM_HOME and a temp Pi agent directory; never ~/.helm or ~/.pi.
 */

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { HelmClient } from "../../src/client/index.ts";
import { chartersPlugin } from "../../src/daemon/charters/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { METHOD_ROLES } from "../../src/protocol/methods.ts";
import { ErrorCode, type HelmError, type HelmEvent } from "../../src/protocol/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

// Fake values only; none of these is a real credential.
const KEY = "sk-ant-FAKE-charter-1111";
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

describe("charters: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let agentDir: string;
	let daemon: RunningDaemon | undefined;
	let world: FakePiWorld;
	let logs: string[];
	const clients: HelmClient[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-ch-"));
		agentDir = join(home, "pi-agent");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: MAIN_LOGIN }), { mode: 0o600 });
		writeFileSync(join(agentDir, "settings.json"), "{}");
		// The supervisor resolves Pi's shared agent directory from its own environment.
		process.env.PI_CODING_AGENT_DIR = agentDir;
		world = new FakePiWorld();
		const logger = createMemoryLogger();
		logs = logger.lines;
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [
				supervisorPlugin({ extensionPath: null }),
				chartersPlugin({ env: { PI_CODING_AGENT_DIR: agentDir }, watchMs: 50 }),
			],
			logger,
			piChildFactory: world.factory,
			disposeTimeoutMs: 5000,
		});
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
		role: "cli" | "dispatch" | "captain" | "crew" = "cli",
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

	it("with no charters, the list is only main (Pi's own agent dir) and captains get no charter field", async () => {
		const cli = await connect();
		const list = await cli.request("charter.list", {});
		assert.equal(list.defaultId, "main");
		assert.equal(list.charters.length, 1);
		assert.deepEqual(
			[list.charters[0]?.id, list.charters[0]?.builtin, list.charters[0]?.default, list.charters[0]?.agentDir],
			["main", true, true, agentDir],
		);
		assert.deepEqual(list.charters[0]?.credentials, [
			{ provider: "anthropic", kind: "oauth", expiresAt: new Date(1).toISOString() },
		]);
		const { captain } = await cli.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		assert.equal(captain.charter, undefined);
		assert.equal(captain.charterChoice, undefined);
		await waitFor(() => world.children.length > 0);
		assert.equal(world.children[0]?.options.env?.PI_CODING_AGENT_DIR, undefined, "children inherit helmd's agent dir");
		assert.equal(existsSync(join(home, "charters")), false, "nothing written");
	});

	it("stores a charter's key 0600 in its own agent dir; nothing secret comes back, is logged, or published", async () => {
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		const cli = await connect();
		const { charter } = await cli.request("charter.create", { name: "Personal", description: "my side projects" });
		assert.equal(charter.id, "personal");
		assert.equal(charter.agentDir, join(home, "charters", "personal"));
		assert.equal(statSync(charter.agentDir).mode & 0o777, 0o700);
		// Everything but the credentials is shared with Pi's agent dir.
		assert.equal(readlinkSync(join(charter.agentDir, "settings.json")), join(agentDir, "settings.json"));
		assert.equal(readlinkSync(join(charter.agentDir, "extensions")), join(agentDir, "extensions"));
		assert.equal(existsSync(join(charter.agentDir, "auth.json")), false);

		const set = await cli.request("charter.setCredentials", { charterId: "personal", set: { anthropic: ` ${KEY} ` } });
		assert.deepEqual(set.changed, ["anthropic"]);
		assert.deepEqual(set.charter.credentials, [{ provider: "anthropic", kind: "api_key", keyHint: "1111" }]);
		const authPath = join(charter.agentDir, "auth.json");
		assert.equal(lstatSync(authPath).isSymbolicLink(), false);
		assert.equal(statSync(authPath).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), { anthropic: { type: "api_key", key: KEY } });
		// Pi's own auth.json is untouched.
		assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")), { anthropic: MAIN_LOGIN });

		const registry = readFileSync(join(home, "charters", "charters.json"), "utf8");
		assert.equal(statSync(join(home, "charters", "charters.json")).mode & 0o777, 0o600);
		const everything = [
			registry,
			JSON.stringify(set),
			JSON.stringify(await cli.request("charter.list", {})),
			JSON.stringify(events),
			logs.join("\n"),
			existsSync(join(home, "config.json")) ? readFileSync(join(home, "config.json"), "utf8") : "",
		].join("\n");
		assert.ok(!everything.includes("FAKE"), "no secret outside the charter's auth.json");

		// Refusals: an empty key, a key Pi would run as a command, a bad provider name.
		for (const [setting, pattern] of [
			[{ anthropic: "  " }, /empty/u],
			[{ anthropic: "!op read x" }, /may not start with "!"/u],
			[{ "Bad Provider": "x" }, /not a provider name/u],
		] as const)
			await assert.rejects(cli.request("charter.setCredentials", { charterId: "personal", set: setting }), pattern);
		const cleared = await cli.request("charter.setCredentials", { charterId: "personal", clear: ["anthropic"] });
		assert.deepEqual(cleared.charter.credentials, []);
	});

	it("publishes settings.changed when a charter's auth.json changes outside helmd (a Terminal login)", async () => {
		const cli = await connect();
		const { charter } = await cli.request("charter.create", { name: "Personal" });
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		writeFileSync(join(charter.agentDir, "auth.json"), JSON.stringify({ anthropic: MAIN_LOGIN }), { mode: 0o600 });
		await waitFor(() => events.some((e) => e.type === "settings.changed" && e.fields.includes("charter:personal")));
		assert.ok(!JSON.stringify(events).includes("FAKE"));
		const list = await cli.request("charter.list", {});
		assert.deepEqual(list.charters.find((c) => c.id === "personal")?.credentials[0]?.kind, "oauth");
	});

	it("a captain's threads run with its charter's agent dir; changing the charter restarts them on the new one", async () => {
		const cli = await connect();
		await cli.request("charter.create", { name: "Personal", description: "side projects" });
		await cli.request("charter.create", { name: "Work", description: "the day job" });
		const { captain } = await cli.request("captain.create", {
			name: "Cantrip",
			purpose: "p",
			charter: "personal",
			charterChoice: { by: "classifier", reason: "classifier: Personal 0.91" },
			firstMessage: "hi",
		});
		assert.equal(captain.charter, "personal");
		assert.deepEqual(
			[captain.charterChoice?.by, captain.charterChoice?.reason],
			["classifier", "classifier: Personal 0.91"],
		);
		await waitFor(() => world.children.length === 1 && daemon?.ctx.store.getThread(captain.threadId)?.state === "idle");
		assert.equal(world.children[0]?.options.env?.PI_CODING_AGENT_DIR, join(home, "charters", "personal"));

		const { thread } = await cli.request("thread.start", { captainId: "cantrip", name: "Fix", task: "t" });
		await waitFor(() => world.children.length === 2 && daemon?.ctx.store.getThread(thread.id)?.state === "idle");
		assert.equal(world.children[1]?.options.env?.PI_CODING_AGENT_DIR, join(home, "charters", "personal"), "crew too");

		const updated = await cli.request("captain.update", { captainId: "cantrip", patch: { charter: "work" } });
		assert.equal(updated.captain.charter, "work");
		assert.equal(updated.captain.charterChoice?.by, "user");
		await waitFor(() => world.children.filter((c) => c.status === "ready").length === 0);
		await cli.request("captain.send", { captainId: "cantrip", text: "again" });
		await waitFor(() => world.children.length === 3);
		assert.equal(world.children[2]?.options.env?.PI_CODING_AGENT_DIR, join(home, "charters", "work"));

		// Main again: no override, the children inherit Pi's own agent dir.
		await cli.request("captain.update", { captainId: "cantrip", patch: { charter: "main" } });
		await assert.rejects(
			cli.request("captain.update", { captainId: "cantrip", patch: { charter: "nope" } }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
		await assert.rejects(
			cli.request("captain.create", { name: "X", purpose: "p", charter: "nope" }),
			(e: HelmError) => e.code === ErrorCode.NotFound,
		);
	});

	it("new captains without a choice get the default charter, recorded as such", async () => {
		const cli = await connect();
		await cli.request("charter.create", { name: "Personal", makeDefault: true });
		const { captain } = await cli.request("captain.create", { name: "Board", purpose: "p" });
		assert.equal(captain.charter, "personal");
		assert.equal(captain.charterChoice?.by, "default");
		const { captain: explicit } = await cli.request("captain.create", { name: "Ops", purpose: "p", charter: "main" });
		assert.equal(explicit.charter, "main");
		assert.equal(explicit.charterChoice?.by, "user");
	});

	it("refuses to remove main, the default, or a charter in use; removing one deletes its credentials", async () => {
		const cli = await connect();
		await cli.request("charter.create", { name: "Personal" });
		await cli.request("charter.create", { name: "Work" });
		await cli.request("charter.setCredentials", { charterId: "work", set: { anthropic: KEY } });
		await cli.request("captain.create", { name: "Board", purpose: "p", charter: "personal" });
		await assert.rejects(cli.request("charter.delete", { charterId: "main" }), /cannot be removed/u);
		await assert.rejects(
			cli.request("charter.delete", { charterId: "personal" }),
			/captains sail under personal: board/u,
		);
		await cli.request("charter.setDefault", { charterId: "work" });
		await assert.rejects(cli.request("charter.delete", { charterId: "work" }), /is the default/u);
		await cli.request("charter.setDefault", { charterId: "main" });
		await cli.request("charter.delete", { charterId: "work" });
		assert.equal(existsSync(join(home, "charters", "work")), false);
		const list = await cli.request("charter.list", {});
		assert.deepEqual(
			list.charters.map((c) => [c.id, c.captains]),
			[
				["main", []],
				["personal", ["board"]],
			],
		);
		await assert.rejects(cli.request("charter.create", { name: "personal" }), /exists|already named/u);
	});

	it("charter.login prepares the agent dir and says what to run; main needs no override", async () => {
		const cli = await connect();
		await cli.request("charter.create", { name: "Personal" });
		const login = await cli.request("charter.login", { charterId: "personal" });
		assert.deepEqual(login.args, ["auth", "login", "anthropic"]);
		assert.deepEqual(login.env, { PI_CODING_AGENT_DIR: join(home, "charters", "personal") });
		const main = await cli.request("charter.login", { charterId: "main", provider: "openai-codex" });
		assert.deepEqual([main.env, main.args], [{}, ["auth", "login", "openai-codex"]]);
	});

	it("captains and crew cannot reach charters; Dispatch may only list them", async () => {
		for (const method of Object.keys(METHOD_ROLES).filter((m) => m.startsWith("charter."))) {
			const roles = METHOD_ROLES[method as keyof typeof METHOD_ROLES];
			assert.ok(!roles.includes("captain") && !roles.includes("crew"), `${method} is not for agents`);
			if (method !== "charter.list") assert.deepEqual(roles, ["cli"], `${method} is the user's tools only`);
		}
		const cli = await connect();
		await cli.request("charter.create", { name: "Personal" });
		const { captain } = await cli.request("captain.create", { name: "Board", purpose: "p" });
		const { thread } = await cli.request("thread.start", { captainId: "board", name: "Fix", task: "t" });
		const asCaptain = await connect("captain", captain.threadId);
		const asCrew = await connect("crew", thread.id);
		for (const client of [asCaptain, asCrew]) {
			await assert.rejects(client.request("charter.list", {}), (e: HelmError) => e.code === ErrorCode.Forbidden);
			await assert.rejects(
				client.request("charter.setCredentials", { charterId: "personal", set: { anthropic: KEY } }),
				(e: HelmError) => e.code === ErrorCode.Forbidden,
			);
		}
		// Nor move itself to another account.
		await assert.rejects(
			asCaptain.request("captain.update", { captainId: "board", patch: { charter: "personal" } }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		const dispatch = await connect("dispatch");
		assert.equal((await dispatch.request("charter.list", {})).charters.length, 2);
		await assert.rejects(
			dispatch.request("charter.create", { name: "Sneaky" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		await waitFor(() => daemon?.ctx.store.getThread(thread.id)?.state === "idle");
	});

	it("helm charter: new, edit (key on stdin), default, list, captain set --charter, rm", async () => {
		const env = { ...testEnv(home), PI_CODING_AGENT_DIR: agentDir };
		let io = captureIO(env);
		assert.equal(await runCli(["charter", "new", "Personal", "--description", "my own projects"], io), 0);
		assert.match(
			io.out.join(""),
			/Personal \(personal\)\n {2}description: my own projects\n {2}credentials: no credentials/u,
		);
		io = captureIO(env, `${KEY}\n`);
		assert.equal(await runCli(["charter", "edit", "Personal", "--api-key", "anthropic"], io), 0);
		assert.match(io.out.join(""), /credentials: anthropic key/u);
		assert.ok(!io.out.join("").includes("FAKE"));
		io = captureIO(env);
		assert.equal(await runCli(["charter", "default", "personal"], io), 0);
		assert.match(io.out.join(""), /\[default\]/u);
		io = captureIO(env);
		assert.equal(await runCli(["charter", "list", "--json"], io), 0);
		const listed = JSON.parse(io.out.join(""));
		assert.deepEqual(
			listed.charters.map((c: { id: string; default: boolean }) => [c.id, c.default]),
			[
				["main", false],
				["personal", true],
			],
		);

		const cli = await connect();
		await cli.request("captain.create", { name: "Cantrip", purpose: "p", charter: "main" });
		io = captureIO(env);
		assert.equal(await runCli(["captain", "set", "cantrip", "--charter", "Personal"], io), 0);
		assert.match(io.out.join(""), /charter: +personal \(set by the user\)/u);
		assert.equal(daemon?.ctx.store.getCaptain("cantrip")?.charter, "personal");
		await assert.rejects(
			runCli(["captain", "set", "cantrip", "--charter", "nope"], captureIO(env)),
			/no charter "nope"/u,
		);
		await assert.rejects(runCli(["charter", "rm", "personal"], captureIO(env)), /default charter/u);
		await assert.rejects(runCli(["charter", "edit", "personal"], captureIO(env)), /nothing to change/u);
		await assert.rejects(runCli(["charter", "bogus"], captureIO(env)), /usage:/u);
	});
});
