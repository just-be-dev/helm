import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatchLaunch } from "../../src/cli/dispatch.ts";
import { providerLoginWarnings } from "../../src/cli/doctor.ts";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import type { DaemonContext } from "../../src/daemon/context.ts";
import { startDaemon } from "../../src/daemon/daemon.ts";
import { ProviderMapper } from "../../src/daemon/provider-map.ts";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { DEFAULT_CONFIG, parseModelRef } from "../../src/protocol/config.ts";
import {
	closestModel,
	explainModelError,
	mapModelRef,
	mapModelString,
	modelFamily,
} from "../../src/protocol/provider-map.ts";
import { loadLocalConfig } from "../../src/store/config.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { missingModelLogin, PI_AGENT_DIR_ENV, profilesDir } from "../../src/store/profiles.ts";
import { tempHome, testEnv, waitFor, fakeClaudePlugin } from "../helpers.ts";

const PI_MODELS = [
	"provider model context max-out thinking images",
	"anthropic claude-opus-5-5 200K 64K yes yes",
	"pi-sub-anthropic claude-opus-5-5 200K 64K yes yes",
	"pi-sub-anthropic claude-sonnet-5-5 200K 64K yes yes",
	"pi-sub-anthropic claude-haiku-4-5 200K 64K yes yes",
	"pi-sub-anthropic claude-haiku-4-5-20251001 200K 64K yes yes",
	"pi-sub-anthropic claude-haiku-3-5 200K 64K yes yes",
].join("\n");
const AVAILABLE = PI_MODELS.split("\n")
	.slice(1)
	.map((l) => l.split(" ").slice(0, 2).join("/"));

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	return { env, out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), readStdin: async () => "" };
}

test("mapModelRef: provider map, kept id, modelIds and the same-family fallback", () => {
	const map = { providers: { anthropic: "pi-sub-anthropic" } };
	const ref = { provider: "anthropic", id: "claude-sonnet-5-5" };
	assert.deepEqual(mapModelRef(ref, undefined).ref, ref);
	assert.deepEqual(mapModelRef({ provider: "openai", id: "gpt" }, map).ref, { provider: "openai", id: "gpt" });
	assert.deepEqual(mapModelRef(ref, map, AVAILABLE), {
		ref: { provider: "pi-sub-anthropic", id: "claude-sonnet-5-5" },
	});
	// No list: the id is kept.
	assert.deepEqual(mapModelRef({ provider: "anthropic", id: "claude-haiku-5-5" }, map).ref, {
		provider: "pi-sub-anthropic",
		id: "claude-haiku-5-5",
	});
	// Missing id: the newest undated model of the family.
	const haiku = mapModelRef({ provider: "anthropic", id: "claude-haiku-5-5" }, map, AVAILABLE);
	assert.deepEqual(haiku.ref, { provider: "pi-sub-anthropic", id: "claude-haiku-4-5" });
	assert.match(haiku.substitution ?? "", /claude-haiku-5-5 → pi-sub-anthropic\/claude-haiku-4-5/);
	// An explicit id map wins.
	const explicit = mapModelRef(
		{ provider: "anthropic", id: "claude-haiku-5-5" },
		{
			...map,
			modelIds: { "pi-sub-anthropic/claude-haiku-5-5": "claude-haiku-3-5" },
		},
	);
	assert.equal(explicit.ref.id, "claude-haiku-3-5");
	assert.equal(modelFamily("claude-haiku-4-5-20251001"), "claude-haiku");
	assert.equal(closestModel("pi-sub-anthropic", "claude-mythos-1", AVAILABLE), undefined);
	assert.equal(mapModelString("not-a-ref", map), "not-a-ref");
});

test("explainModelError names the provider and the per-machine fix", () => {
	const text = explainModelError("OAuth refresh failed for anthropic\n    at stack…", "anthropic");
	assert.match(text, /provider "anthropic"/);
	assert.match(text, /helm profile login/);
	assert.doesNotMatch(text, /at stack/);
	assert.equal(explainModelError("rate limited", "anthropic"), "rate limited");
});

test("a shutdown ends a running model list and waits for it: nothing is written afterwards", async () => {
	const { home, cleanup } = tempHome();
	const paths = helmPaths(home);
	writeFileSync(paths.configLocal, JSON.stringify({ providers: { anthropic: "pi-sub-anthropic" } }));
	const pi = join(home, "pi");
	const pidFile = join(home, "pid");
	writeFileSync(pi, `#!/bin/sh\necho $$ > '${pidFile}'\nsleep 20\n`, { mode: 0o755 });
	const env = {
		...testEnv(home),
		HELM_PI_BIN: pi,
		PI_CODING_AGENT_DIR: fakeClaudePlugin(join(home, "pi-agent"), false),
	};
	const logger = createMemoryLogger();
	const daemon = await startDaemon({ home, env, piChildFactory: new FakePiWorld().factory, logger });
	try {
		const pid = await waitFor(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")));
		await daemon.shutdown("test");
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.equal(existsSync(paths.piModelsCache), false);
		assert.doesNotMatch(JSON.stringify(logger.lines), /list-models failed/);
	} finally {
		await daemon.shutdown("test");
		cleanup();
	}
});

test("helmd maps every model role's child through config.local.json; config.json is untouched", async () => {
	const { home, cleanup } = tempHome();
	const paths = helmPaths(home);
	const configText = `${JSON.stringify({ models: { dispatch: "anthropic/claude-sonnet-5-5" } }, null, 2)}\n`;
	writeFileSync(paths.config, configText);
	writeFileSync(paths.configLocal, JSON.stringify({ providers: { anthropic: "pi-sub-anthropic" } }));
	const env = { ...testEnv(home), PI_CODING_AGENT_DIR: fakeClaudePlugin(join(home, "pi-agent"), false) };
	const world = new FakePiWorld();
	let ctx: DaemonContext | undefined;
	const logger = createMemoryLogger();
	const daemon = await startDaemon({
		home,
		env,
		piChildFactory: world.factory,
		logger,
		listPiModels: async () => PI_MODELS,
		plugins: [
			(c) => {
				ctx = c;
				return () => {};
			},
		],
	});
	try {
		assert.ok(ctx);
		await waitFor(() =>
			existsSync(paths.piModelsCache) && readFileSync(paths.piModelsCache, "utf8").includes("claude-haiku-4-5")
				? true
				: undefined,
		);
		const m = DEFAULT_CONFIG.models;
		const roles: Record<string, string> = {
			dispatch: m.dispatch,
			agent: m.agent,
			question: m.question,
			activity: m.activity,
			"thread coding": m.thread.coding,
			"thread simple": m.thread.simple,
			"thread trivial": m.thread.trivial,
			...Object.fromEntries(m.threadAllowed.map((c, i) => [`allowed ${i}`, `${c.model.provider}/${c.model.id}`])),
		};
		for (const [role, value] of Object.entries(roles)) {
			const model = parseModelRef(value);
			assert.ok(model, role);
			const child = ctx.piChildFactory({ sessionFile: join(home, `${role}.jsonl`), cwd: home, model });
			const ran = world.children.at(-1);
			assert.equal(ran?.options.model?.provider, "pi-sub-anthropic", role);
			assert.notEqual(ran?.options.model?.id, "claude-haiku-5-5", role);
			void child;
		}
		assert.equal(logger.lines.filter((l) => l.includes("claude-haiku-4-5 (")).length, 1, "substitution logged once");
		// A child without a model is left alone.
		ctx.piChildFactory({ sessionFile: join(home, "none.jsonl"), cwd: home });
		assert.equal(world.children.at(-1)?.options.model, undefined);
	} finally {
		await daemon.shutdown();
	}
	assert.equal(readFileSync(paths.config, "utf8"), configText);
	// The CLI's Orchestrator launch maps too, from the cached list.
	// It only needs a pi to name, not to run, so a machine without Pi passes too.
	const launch = dispatchLaunch(captureIO({ ...env, HELM_PI_BIN: process.execPath }), paths);
	assert.ok(launch.args.includes("pi-sub-anthropic/claude-sonnet-5-5"));
	cleanup();
});

test("helm config providers set / list / unset writes config.local.json only", async () => {
	const { home, cleanup } = tempHome();
	const paths = helmPaths(home);
	writeFileSync(paths.configLocal, JSON.stringify({ projects: { "github.com/a/b": "~/b" } }));
	const io = captureIO(testEnv(home));
	assert.equal(await runCli(["config", "providers", "set", "anthropic", "pi-sub-anthropic"], io), 0);
	let local = loadLocalConfig(paths.configLocal).config;
	assert.deepEqual(local.providers, { anthropic: "pi-sub-anthropic" });
	assert.deepEqual(local.projects, { "github.com/a/b": "~/b" });
	assert.equal(await runCli(["config", "providers"], io), 0);
	assert.ok(io.out.join("").includes("anthropic → pi-sub-anthropic"));
	assert.equal(await runCli(["config", "providers", "unset", "anthropic"], io), 0);
	local = loadLocalConfig(paths.configLocal).config;
	assert.equal(local.providers, undefined);
	assert.equal(await runCli(["config", "providers", "set", "anthropic"], io), 2);
	cleanup();
});

test("doctor warns about a provider with no login and suggests the mapping", () => {
	const available = new Set(AVAILABLE.filter((m) => m.startsWith("pi-sub-anthropic/")));
	const warnings = providerLoginWarnings(["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"], available, {});
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0]?.provider, "anthropic");
	assert.match(warnings[0]?.detail ?? "", /helm config providers set anthropic pi-sub-anthropic/);
	// Mapped: no warning.
	assert.deepEqual(
		providerLoginWarnings(["anthropic/claude-haiku-5-5"], available, { providers: { anthropic: "pi-sub-anthropic" } }),
		[],
	);
});

test("a profile with its own login for a provider keeps it; one without is mapped", async () => {
	const { home, cleanup } = tempHome();
	const paths = helmPaths(home);
	writeFileSync(paths.configLocal, JSON.stringify({ providers: { anthropic: "pi-sub-anthropic" } }));
	// warp logs in to anthropic itself (the work subscription); lab has only pi-sub-anthropic.
	const warp = join(profilesDir(paths), "warp");
	const lab = join(profilesDir(paths), "lab");
	for (const [dir, auth] of [
		[warp, { anthropic: { type: "oauth" } }],
		[lab, { "pi-sub-anthropic": { type: "oauth" } }],
	] as const) {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
	}
	// A generated agent directory (MCP servers) whose auth.json links to warp's.
	const generated = join(home, "pi-dirs", "abc");
	mkdirSync(generated, { recursive: true });
	symlinkSync(join(warp, "auth.json"), join(generated, "auth.json"));
	const env = { ...testEnv(home), PI_CODING_AGENT_DIR: fakeClaudePlugin(join(home, "pi-agent"), false) };
	const world = new FakePiWorld();
	const mapper = new ProviderMapper({
		paths,
		configLocal: paths.configLocal,
		cachePath: paths.piModelsCache,
		runDir: paths.runDir,
		log: createMemoryLogger(),
		env,
		listModels: async () => PI_MODELS,
	});
	const factory = mapper.wrap(world.factory);
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	const ran = (childEnv?: Record<string, string>): string | undefined => {
		factory({ sessionFile: join(home, "s.jsonl"), cwd: home, model, ...(childEnv ? { env: childEnv } : {}) });
		return world.children.at(-1)?.options.model?.provider;
	};
	assert.equal(ran({ [PI_AGENT_DIR_ENV]: warp }), "anthropic", "warp's own login");
	assert.equal(ran({ [PI_AGENT_DIR_ENV]: generated }), "anthropic", "warp through a generated dir");
	assert.equal(ran({ [PI_AGENT_DIR_ENV]: lab }), "pi-sub-anthropic", "lab has no anthropic login");
	assert.equal(ran(), "pi-sub-anthropic", "main: the machine map");
	// Readiness: lab can run anthropic models through the map; a profile with neither login cannot.
	const map = { providers: { anthropic: "pi-sub-anthropic" } };
	assert.equal(missingModelLogin(paths, "lab", "anthropic", map, env), undefined);
	assert.equal(missingModelLogin(paths, "warp", "anthropic", map, env), undefined);
	assert.match(missingModelLogin(paths, "none", "anthropic", map, env) ?? "", /no login for anthropic/);
	await mapper.refresh();
	cleanup();
});
