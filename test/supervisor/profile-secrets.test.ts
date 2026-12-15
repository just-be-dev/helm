/**
 * Profile secret materialization (portable agents P0-7): at child start helmd resolves the
 * profile's secret references, passes the values in the child's environment, and writes a
 * `<PROVIDER>_API_KEY` into the profile's own auth.json (0600). No value reaches an event or a
 * log. Temp HELM_HOME and Pi agent directory; FakePiWorld children; `env://` refs only.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { apiKeyProvider, profileReadiness, profilesPlugin } from "../../src/daemon/profiles/index.ts";
import { SecretsRegistry, secretsPlugin } from "../../src/daemon/secrets/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmEvent } from "../../src/protocol/index.ts";
import { missingLogin, readProfiles } from "../../src/store/profiles.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

// Fake values only.
const KEY = "sk-ant-FAKE-materialized-2222";
const TOKEN = "gh-FAKE-token-3333";

describe("profile secrets: materialized at child start", () => {
	let home: string;
	let cleanup: () => void;
	let agentDir: string;
	let daemon: RunningDaemon | undefined;
	let world: FakePiWorld;
	let logs: string[];
	const clients: HelmClient[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const secretEnv = { HELM_TEST_ANTHROPIC: KEY, HELM_TEST_GH: TOKEN };

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-psec-"));
		agentDir = join(home, "pi-agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		world = new FakePiWorld();
		const logger = createMemoryLogger();
		logs = logger.lines;
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [
				secretsPlugin({ env: secretEnv, homeDir: home }),
				supervisorPlugin({ extensionPath: null }),
				profilesPlugin({ env: { PI_CODING_AGENT_DIR: agentDir }, watchMs: 50 }),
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

	async function cli(): Promise<HelmClient> {
		if (!daemon) throw new Error("boot first");
		const c = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "cli", client: { name: "t" } },
			reconnect: false,
		});
		clients.push(c);
		return c;
	}

	it("passes resolved values as env, writes the API key into the profile's auth.json 0600, leaks nothing", async () => {
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		const c = await cli();
		const { profile } = await c.request("profile.create", { name: "Personal" });
		await c.request("profile.update", {
			profileId: profile.id,
			patch: { secrets: { ANTHROPIC_API_KEY: "env://HELM_TEST_ANTHROPIC", GH_TOKEN: "env://HELM_TEST_GH" } },
		});
		await c.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi", profile: profile.id });
		await waitFor(() => world.children.length > 0);
		const env = world.children[0]?.options.env ?? {};
		assert.equal(env.ANTHROPIC_API_KEY, KEY);
		assert.equal(env.GH_TOKEN, TOKEN);
		assert.equal(env.PI_CODING_AGENT_DIR, profile.agentDir);

		const authPath = join(profile.agentDir, "auth.json");
		assert.equal(statSync(authPath).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), { anthropic: { type: "api_key", key: KEY } });

		const outside = [
			JSON.stringify(events),
			logs.join("\n"),
			...["personal.json", "personal.private.json"].map((f) => readFileSync(join(home, "profiles", f), "utf8")),
		].join("\n");
		assert.ok(!outside.includes("FAKE"), "no secret value outside the child env and auth.json");
	});

	it("keeps an OAuth login and fails the start (naming the ref, not a value) when a ref cannot be resolved", async () => {
		const c = await cli();
		const { profile } = await c.request("profile.create", { name: "Personal" });
		const oauth = { type: "oauth", access: "a-x", refresh: "r-x", expires: 1 };
		writeFileSync(join(profile.agentDir, "auth.json"), JSON.stringify({ anthropic: oauth }), { mode: 0o600 });
		await c.request("profile.update", {
			profileId: profile.id,
			patch: { secrets: { ANTHROPIC_API_KEY: "env://HELM_TEST_ANTHROPIC", MISSING: "env://HELM_TEST_NOPE" } },
		});
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		await c.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi", profile: profile.id });
		await waitFor(() => logs.some((l) => l.includes("HELM_TEST_NOPE")));
		assert.equal(world.children.length, 0, "no child on missing credentials");
		assert.ok(!JSON.stringify(events).includes("FAKE") && !logs.join("\n").includes("FAKE"));

		// The OAuth login stays when the key resolves.
		await c.request("profile.update", {
			profileId: profile.id,
			patch: { secrets: { ANTHROPIC_API_KEY: "env://HELM_TEST_ANTHROPIC" } },
		});
		await c.request("agent.create", { name: "Ops", purpose: "p", firstMessage: "hi", profile: profile.id });
		await waitFor(() => world.children.length > 0);
		assert.deepEqual(JSON.parse(readFileSync(join(profile.agentDir, "auth.json"), "utf8")), { anthropic: oauth });
	});

	it("readiness lists providers that are not ready and logins this machine lacks", async () => {
		const c = await cli();
		const { profile } = await c.request("profile.create", { name: "Work" });
		await c.request("profile.update", {
			profileId: profile.id,
			patch: { secrets: { GH_TOKEN: "op://Work/GH/token" }, logins: ["openai-codex"] },
		});
		if (!daemon) throw new Error("boot first");
		const record = readProfiles(daemon.paths).profiles.find((p) => p.id === profile.id);
		if (!record) throw new Error("no record");
		const registry = new SecretsRegistry({ deps: { env: {}, homeDir: home } });
		const problems = await profileReadiness(daemon.ctx, registry, record, {});
		assert.equal(problems.length, 2, problems.join("\n"));
		assert.match(problems[0] ?? "", /secret provider op/);
		assert.match(problems[1] ?? "", /no login for openai-codex/);
		// A `<PROVIDER>_API_KEY` secret counts as the login.
		assert.equal(missingLogin(daemon.paths, profile.id, "openai", {}, new Set(["OPENAI_API_KEY"])), undefined);
	});

	it("maps API key names to providers", () => {
		assert.equal(apiKeyProvider("ANTHROPIC_API_KEY"), "anthropic");
		assert.equal(apiKeyProvider("OPENAI_CODEX_API_KEY"), "openai-codex");
		assert.equal(apiKeyProvider("GH_TOKEN"), undefined);
	});
});
