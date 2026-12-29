/**
 * What a profile's Claude models run on: an account (`pi-sub-anthropic`), an API key (`anthropic`), or an
 * account signed in the old way; and that the plugin is loaded, or missed out loud. Made-up credentials.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createMemoryLogger } from "../../src/daemon/index.ts";
import { oneClaude } from "../../src/daemon/models/index.ts";
import { ProviderMapper } from "../../src/daemon/provider-map.ts";
import { SubscriptionLimitsReader } from "../../src/daemon/usage/limits.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { parsePiModelTable } from "../../src/protocol/models.ts";
import { sameModel } from "../../src/protocol/thread-models.ts";
import { helmPaths } from "../../src/store/paths.ts";
import {
	claudeLogin,
	PI_AGENT_DIR_ENV,
	profileAgentDir,
	readProfiles,
	writeProfiles,
} from "../../src/store/profiles.ts";
import { fakeClaudePlugin, tempHome, testEnv } from "../helpers.ts";

const ACCOUNT = { "pi-sub-anthropic": { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 } };
const KEY = { anthropic: { type: "api_key", key: "made-up" } };
const OLD = { anthropic: { type: "oauth", access: "o", refresh: "r", expires: 4102444800000 } };
const TABLE = `provider          model                 context  max-out  thinking  images
pi-sub-anthropic  claude-opus-5-6       1M       128K     yes       yes
pi-sub-anthropic  claude-haiku-4-5      200K     64K      yes       yes
anthropic         claude-haiku-4-5      200K     64K      yes       yes
openai-codex      gpt-6                 272K     128K     yes       yes
`;

function setup(plugin: boolean) {
	const { home, cleanup } = tempHome("helm-claude-");
	const paths = helmPaths(home);
	const piDir = join(home, "pi-agent");
	if (plugin) fakeClaudePlugin(piDir, false);
	const env: NodeJS.ProcessEnv = { ...testEnv(home), PI_CODING_AGENT_DIR: piDir };
	delete env.ANTHROPIC_API_KEY;
	const signIn = (profile: string, auth: object): void => {
		const file = join(profileAgentDir(paths, profile, env), "auth.json");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(auth));
	};
	const world = new FakePiWorld();
	const factory = new ProviderMapper({
		paths,
		configLocal: paths.configLocal,
		cachePath: paths.piModelsCache,
		runDir: paths.runDir,
		log: createMemoryLogger(),
		env,
		listModels: async () => TABLE,
	}).wrap(world.factory);
	/** The provider a child on the profile runs `provider/claude-haiku-4-5` on, and whether it loads the plugin. */
	const run = (profile: string, provider = "anthropic", extraArgs: string[] = []): [string | undefined, boolean] => {
		const childEnv: Record<string, string> =
			profile === "main" ? {} : { [PI_AGENT_DIR_ENV]: profileAgentDir(paths, profile, env) };
		factory({
			sessionFile: join(home, "s.jsonl"),
			cwd: home,
			model: { provider, id: "claude-haiku-4-5" },
			env: childEnv,
			extraArgs,
		});
		const options = world.children.at(-1)?.options;
		return [options?.model?.provider, (options?.extensions ?? []).some((e) => e.endsWith("pi-sub-anthropic"))];
	};
	return { paths, env, signIn, run, world, cleanup };
}

test("the profile's login decides the provider, Main included; an account wins over a key", () => {
	const s = setup(true);
	for (const profile of ["main", "work"]) {
		s.signIn(profile, ACCOUNT);
		assert.equal(claudeLogin(s.paths, profile, s.env), "account");
		assert.deepEqual(s.run(profile), ["pi-sub-anthropic", true]);
		s.signIn(profile, { ...KEY, ...ACCOUNT });
		assert.equal(claudeLogin(s.paths, profile, s.env), "account");
		assert.deepEqual(s.run(profile), ["pi-sub-anthropic", true]);
		s.signIn(profile, KEY);
		assert.equal(claudeLogin(s.paths, profile, s.env), "api_key");
		assert.deepEqual(s.run(profile), ["anthropic", false]);
		s.signIn(profile, OLD);
		assert.equal(claudeLogin(s.paths, profile, s.env), "old_account");
		assert.deepEqual(s.run(profile), ["anthropic", false], "until the user signs in again");
		s.signIn(profile, { ...OLD, ...ACCOUNT });
		assert.deepEqual(s.run(profile), ["pi-sub-anthropic", true]);
	}
	s.cleanup();
});

test("an account child loads the plugin whatever its model and flags; a stored pi-sub-anthropic model still runs", () => {
	const s = setup(true);
	s.signIn("main", ACCOUNT);
	assert.deepEqual(s.run("main", "anthropic", ["--no-extensions"]), ["pi-sub-anthropic", true]);
	assert.deepEqual(s.run("main", "pi-sub-anthropic"), ["pi-sub-anthropic", true]);
	assert.deepEqual(s.run("main", "openai-codex"), ["openai-codex", true], "its compaction may use Claude");
	s.cleanup();
});

test("without the plugin an account child does not start, and no other login is used", () => {
	const s = setup(false);
	s.signIn("main", { ...KEY, ...ACCOUNT });
	assert.throws(() => s.run("main"), /pi-sub-anthropic Pi extension, which is not installed/u);
	assert.equal(s.world.children.length, 0);
	s.signIn("main", KEY);
	assert.deepEqual(s.run("main"), ["anthropic", false]);
	s.cleanup();
});

test("the pickers list Claude once, from the provider that runs it", () => {
	const all = parsePiModelTable(TABLE);
	assert.deepEqual(
		oneClaude(all, "pi-sub-anthropic").map((m) => m.id),
		["anthropic/claude-haiku-4-5", "anthropic/claude-opus-5-6", "openai-codex/gpt-6"],
	);
	assert.deepEqual(
		oneClaude(all, "anthropic").map((m) => m.id),
		["anthropic/claude-haiku-4-5", "openai-codex/gpt-6"],
	);
	assert.ok(sameModel({ provider: "pi-sub-anthropic", id: "x" }, { provider: "anthropic", id: "x" }));
});

test("one Claude account on two profiles is one allowance; an old login it replaced is not read", () => {
	const s = setup(true);
	const account = (access: string, expires: number, orgId = "org") => ({
		"pi-sub-anthropic": { type: "oauth", access, expires, accountId: "acc", orgId },
	});
	const at = new Date(0).toISOString();
	const registry = readProfiles(s.paths);
	for (const id of ["work", "other"]) registry.profiles.push({ id, name: id, createdAt: at, updatedAt: at });
	writeProfiles(s.paths, registry);
	s.signIn("main", { ...OLD, ...account("t1", 10) });
	s.signIn("work", account("t2", 20));
	s.signIn("other", account("t3", 5, "org2"));
	assert.deepEqual(
		new SubscriptionLimitsReader(s.paths, { env: s.env }).logins().map((l) => [l.profileId, l.provider, l.access]),
		[
			["main", "pi-sub-anthropic", "t2"],
			["other", "pi-sub-anthropic", "t3"],
		],
	);
	s.cleanup();
});
