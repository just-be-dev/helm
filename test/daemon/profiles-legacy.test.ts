/**
 * Profiles were called charters. What a live install carries over the rename: helmd moves
 * `~/.helm/charters/` to `~/.helm/profiles/`, captain records and old `captain.changed` events with
 * `charter`/`charterChoice` read as `profile`/`profileChoice`, and `helm charter …` and
 * `--charter` still work. Temp HELM_HOME and Pi agent directory only.
 */

import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { profilesPlugin } from "../../src/daemon/profiles/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { EventLog } from "../../src/store/event-log.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { migrateLegacyProfiles, readProfiles } from "../../src/store/profiles.ts";
import { tempHome, testEnv } from "../helpers.ts";

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[] } {
	const out: string[] = [];
	return { env, out, stdout: (t) => out.push(t), stderr: () => undefined, readStdin: async () => "" };
}

const LEGACY_REGISTRY = {
	version: 1,
	defaultId: "personal",
	charters: [
		{ id: "personal", name: "Personal", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
	],
};

describe("profiles: compat with charters", () => {
	let home: string;
	let cleanup: () => void;
	let agentDir: string;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-pl-"));
		agentDir = join(home, "pi-agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), "{}");
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close().catch(() => undefined);
		await daemon?.shutdown("test done");
		daemon = undefined;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		cleanup();
	});

	async function boot(): Promise<HelmClient> {
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [
				supervisorPlugin({ extensionPath: null }),
				profilesPlugin({ env: { PI_CODING_AGENT_DIR: agentDir }, watchMs: 50 }),
			],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
			disposeTimeoutMs: 5000,
		});
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "cli", client: { name: "t" } },
			reconnect: false,
		});
		clients.push(client);
		return client;
	}

	async function stop(): Promise<void> {
		for (const c of clients.splice(0)) await c.close().catch(() => undefined);
		await daemon?.shutdown("restart");
		daemon = undefined;
	}

	function writeLegacyLayout(): string {
		const legacy = join(home, "charters");
		mkdirSync(join(legacy, "personal"), { recursive: true });
		writeFileSync(join(legacy, "charters.json"), JSON.stringify(LEGACY_REGISTRY));
		writeFileSync(join(legacy, "personal", "auth.json"), "{}", { mode: 0o600 });
		symlinkSync(join(agentDir, "settings.json"), join(legacy, "personal", "settings.json"));
		return legacy;
	}

	it("helmd moves charters/ to profiles/ on start: registry renamed and rewritten, agent dirs and links kept", async () => {
		const legacy = writeLegacyLayout();
		const client = await boot();
		assert.equal(existsSync(legacy), false);
		const dir = join(home, "profiles");
		assert.equal(existsSync(join(dir, "charters.json")), false);
		const stored = JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8"));
		assert.deepEqual(
			stored.profiles.map((p: { id: string }) => p.id),
			["main", "personal"],
		);
		assert.equal(stored.charters, undefined);
		assert.equal(stored.defaultId, "personal");
		const link = join(dir, "personal", "settings.json");
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.equal(readlinkSync(link), join(agentDir, "settings.json"));
		assert.equal(readFileSync(link, "utf8"), "{}", "the absolute link still resolves");
		const { profiles } = await client.request("profile.list", {});
		assert.deepEqual(
			profiles.map((p) => p.id),
			["main", "personal"],
		);
	});

	it("the move is skipped when profiles/ already exists", () => {
		const legacy = writeLegacyLayout();
		mkdirSync(join(home, "profiles"));
		const paths = helmPaths(home);
		assert.equal(migrateLegacyProfiles(paths), undefined);
		assert.ok(existsSync(join(legacy, "charters.json")), "left alone");
		assert.equal(migrateLegacyProfiles(helmPaths(join(home, "elsewhere"))), undefined);
	});

	it("a registry file with the old `charters` list still reads", () => {
		const paths = helmPaths(home);
		mkdirSync(join(home, "profiles"));
		writeFileSync(join(home, "profiles", "profiles.json"), JSON.stringify(LEGACY_REGISTRY));
		const registry = readProfiles(paths);
		assert.deepEqual(
			registry.profiles.map((p) => p.id),
			["main", "personal"],
		);
		assert.equal(registry.defaultId, "personal");
	});

	it("captain records and old captain.changed events with charter fields read as profile; the next write renames them", async () => {
		let client = await boot();
		await client.request("profile.create", { name: "Work" });
		const { captain } = await client.request("captain.create", { name: "Board", purpose: "p", profile: "work" });
		const captainJson = join(home, "captains", captain.id, "captain.json");
		assert.ok(existsSync(captainJson));
		const eventsPath = daemon!.paths.events;
		await stop();

		// Rewind both files to what an older helmd wrote.
		const legacyText = (text: string) =>
			text.replaceAll('"profileChoice"', '"charterChoice"').replaceAll('"profile"', '"charter"');
		writeFileSync(captainJson, legacyText(readFileSync(captainJson, "utf8")));
		writeFileSync(eventsPath, legacyText(readFileSync(eventsPath, "utf8")));
		assert.match(readFileSync(captainJson, "utf8"), /"charter": ?"work"/u);

		const changed = new EventLog(eventsPath)
			.readSince(0)
			.find((e) => e.type === "captain.changed" && e.change === "created");
		assert.ok(changed?.type === "captain.changed");
		assert.equal(changed.captain.profile, "work");
		assert.equal(changed.captain.profileChoice?.by, "user");
		assert.equal((changed.captain as unknown as Record<string, unknown>).charter, undefined);

		client = await boot();
		const { captains } = await client.request("captain.list", {});
		const board = captains.find((c) => c.captain.id === captain.id)?.captain;
		assert.equal(board?.profile, "work");
		assert.equal(board?.profileChoice?.by, "user");

		await client.request("captain.update", { captainId: captain.id, patch: { purpose: "new purpose" } });
		const rewritten = JSON.parse(readFileSync(captainJson, "utf8"));
		assert.equal(rewritten.profile, "work");
		assert.equal(rewritten.charter, undefined);
		assert.equal(rewritten.charterChoice, undefined);
	});

	it("`helm charter …` and `--charter` still work (hidden aliases of `helm profile` and --profile)", async () => {
		const client = await boot();
		const io = captureIO(testEnv(home));
		assert.equal(await runCli(["charter", "new", "Personal", "--json"], io), 0);
		const listed = captureIO(testEnv(home));
		assert.equal(await runCli(["charter", "list", "--json"], listed), 0);
		assert.match(listed.out.join(""), /"personal"/u);
		await client.request("captain.create", { name: "Board", purpose: "p" });
		assert.equal(await runCli(["captain", "set", "board", "--charter", "personal"], captureIO(testEnv(home))), 0);
		const { captains } = await client.request("captain.list", {});
		assert.equal(captains[0]?.captain.profile, "personal");
		const help = captureIO(testEnv(home));
		await runCli(["help"], help);
		assert.doesNotMatch(help.out.join(""), /charter/iu);
	});
});
