/**
 * Settings: the classifier credentials the Helm app stores in Pi's auth.json through helmd.
 * Every test uses a temp agent directory; never the user's ~/.pi.
 */

import assert from "node:assert/strict";
import {
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import {
	applyChange,
	classifierStatuses,
	credentialStatuses,
	piAgentDir,
	readValues,
	settingsPlugin,
	updatePiAuth,
	validateChange,
} from "../../src/daemon/settings/index.ts";
import type { PiAuthData } from "../../src/daemon/settings/pi-auth.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError, type HelmEvent } from "../../src/protocol/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

// Fake values only; none of these is a real credential.
const CF_KEY = "cf-key-FAKE-1111";
const GW_TOKEN = "gw-token-FAKE-2222";
const OTHER_KEY = "other-FAKE-4444";
const ANTHROPIC = { type: "oauth", access: "a-FAKE", refresh: "r-FAKE", expires: 1 };

function change(set: Record<string, string> = {}, clear: string[] = []) {
	return validateChange({ set, clear });
}

describe("settings: auth.json mapping", () => {
	it("stores Cloudflare as Pi's api_key credential with the account id in env, keeping other providers", () => {
		const { data, changed } = applyChange(
			{ anthropic: ANTHROPIC },
			change({ cloudflareApiKey: CF_KEY, cloudflareAccountId: "acc123" }),
		);
		assert.deepEqual(data, {
			anthropic: ANTHROPIC,
			"cloudflare-workers-ai": { type: "api_key", key: CF_KEY, env: { CLOUDFLARE_ACCOUNT_ID: "acc123" } },
		});
		assert.deepEqual(changed, ["cloudflareApiKey", "cloudflareAccountId"]);
	});

	it("a gateway without its own token authenticates with the API key; a token replaces it and reads back", () => {
		const base = applyChange(
			{},
			change({ cloudflareApiKey: CF_KEY, cloudflareAccountId: "acc", cloudflareGatewayId: "gw" }),
		).data;
		assert.deepEqual(base["cloudflare-ai-gateway"], {
			type: "api_key",
			key: CF_KEY,
			env: { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_GATEWAY_ID: "gw" },
		});
		assert.equal(readValues(base).cloudflareGatewayToken, undefined, "the copied API key is not a token");

		const withToken = applyChange(base, change({ cloudflareGatewayToken: GW_TOKEN }));
		assert.equal(withToken.data["cloudflare-ai-gateway"]?.key, GW_TOKEN);
		assert.deepEqual(withToken.changed, ["cloudflareGatewayToken"]);

		// A new API key follows into the gateway only while there is no separate token.
		const rotated = applyChange(base, change({ cloudflareApiKey: "cf-key-FAKE-new" }));
		assert.equal(rotated.data["cloudflare-ai-gateway"]?.key, "cf-key-FAKE-new");
		const rotatedWithToken = applyChange(withToken.data, change({ cloudflareApiKey: "cf-key-FAKE-new" }));
		assert.equal(rotatedWithToken.data["cloudflare-ai-gateway"]?.key, GW_TOKEN);

		// Clearing the token goes back to the API key; clearing the gateway id removes the entry.
		assert.equal(
			applyChange(withToken.data, change({}, ["cloudflareGatewayToken"])).data["cloudflare-ai-gateway"]?.key,
			CF_KEY,
		);
		const noGateway = applyChange(withToken.data, change({}, ["cloudflareGatewayId"]));
		assert.equal(noGateway.data["cloudflare-ai-gateway"], undefined);
		assert.deepEqual(noGateway.changed, ["cloudflareGatewayId", "cloudflareGatewayToken"]);
	});

	it("keeps unrelated env values, removes emptied entries, and refuses a token without a gateway", () => {
		const data: PiAuthData = {
			"cloudflare-workers-ai": { type: "api_key", key: CF_KEY, env: { CLOUDFLARE_ACCOUNT_ID: "a", OTHER: "x" } },
			example: { type: "api_key", key: OTHER_KEY },
		};
		const cleared = applyChange(data, change({}, ["cloudflareApiKey", "cloudflareAccountId"]));
		assert.deepEqual(cleared.data, {
			"cloudflare-workers-ai": { type: "api_key", env: { OTHER: "x" } },
			example: { type: "api_key", key: OTHER_KEY },
		});
		assert.throws(
			() => applyChange({}, change({ cloudflareGatewayToken: GW_TOKEN })),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		assert.deepEqual(applyChange(data, change({ cloudflareAccountId: "a" })).changed, []);
	});

	it("leaves other providers' credentials alone and does not check their candidates", () => {
		const data: PiAuthData = { openrouter: { type: "oauth", access: "x", refresh: "y", expires: 1 } };
		assert.deepEqual(applyChange(data, change({ cloudflareApiKey: CF_KEY })).data.openrouter, data.openrouter);
		const [candidate] = classifierStatuses(["openrouter/cloudflare/clef"], data, {});
		assert.deepEqual(candidate, { model: "openrouter/cloudflare/clef", provider: "openrouter", status: "unchecked" });
	});

	it("validates values without ever echoing them", () => {
		const bad: Array<[Record<string, unknown>, RegExp]> = [
			[{ set: { cloudflareApiKey: "!security find-generic-password -ws x" } }, /may not start with "!"/u],
			[{ set: { cloudflareApiKey: "sk-or-FAKE\nsecond" } }, /line breaks/u],
			[{ set: { cloudflareApiKey: "   " } }, /empty/u],
			[{ set: { cloudflareApiKey: 42 } }, /must be a string/u],
			[{ set: { cloudflareAccountId: "acc/../x" } }, /letters, digits/u],
			[{ set: { nope: "x" } }, /unknown credential field/u],
			[{ set: { cloudflareApiKey: CF_KEY }, clear: ["cloudflareApiKey"] }, /both set and cleared/u],
			[{ clear: "cloudflareApiKey" }, /array/u],
			[{ other: 1 }, /unknown parameter/u],
		];
		for (const [params, message] of bad) {
			assert.throws(
				() => validateChange(params),
				(e: HelmError) =>
					e.code === ErrorCode.InvalidParams &&
					message.test(e.message) &&
					!e.message.includes("FAKE") &&
					!e.message.includes("security"),
				JSON.stringify(params),
			);
		}
		assert.deepEqual(validateChange({ set: { cloudflareApiKey: `  ${CF_KEY} ` } }), {
			set: { cloudflareApiKey: CF_KEY },
			clear: [],
		});
	});

	it("reports set/unset, ids but never secrets, and environment flags", () => {
		const data = applyChange(
			{},
			change({
				cloudflareApiKey: CF_KEY,
				cloudflareAccountId: "acc",
				cloudflareGatewayId: "gw",
			}),
		).data;
		const statuses = credentialStatuses(data, { CLOUDFLARE_GATEWAY_TOKEN: "env-FAKE" });
		const by = Object.fromEntries(statuses.map((s) => [s.field, s]));
		assert.equal(by.cloudflareApiKey?.stored, true);
		assert.equal(by.cloudflareApiKey?.value, undefined);
		assert.equal(by.cloudflareAccountId?.value, "acc");
		assert.equal(by.cloudflareGatewayId?.value, "gw");
		assert.equal(by.cloudflareGatewayToken?.stored, false);
		assert.equal(by.cloudflareGatewayToken?.environment, true);
		assert.ok(!JSON.stringify(statuses).includes("FAKE"));
	});

	it("tells which classifier candidates have credentials, stored or from the environment", () => {
		const candidates = [
			"cloudflare-workers-ai/@cf/cloudflare/clef-flash",
			"cloudflare-workers-ai/@cf/cloudflare/clef",
			"openai/gpt-6-luna",
			"bad",
		];
		const data = applyChange({}, change({ cloudflareApiKey: CF_KEY })).data;
		assert.deepEqual(classifierStatuses(candidates, data, { CLOUDFLARE_ACCOUNT_ID: "acc" }), [
			{
				model: candidates[0],
				provider: "cloudflare-workers-ai",
				status: "ready",
				source: "settings",
			},
			{ model: candidates[1], provider: "cloudflare-workers-ai", status: "ready", source: "settings" },
			{ model: candidates[2], provider: "openai", status: "unchecked" },
			{ model: "bad", status: "invalid" },
		]);
		assert.deepEqual(classifierStatuses([candidates[0] as string], data, {})[0]?.missing, ["Cloudflare account ID"]);
	});

	it("finds Pi's agent directory like Pi does", () => {
		assert.equal(piAgentDir({ PI_CODING_AGENT_DIR: "/x/agent" }), "/x/agent");
		assert.match(piAgentDir({ PI_CODING_AGENT_DIR: "~/a" }), /\/a$/u);
		assert.match(piAgentDir({}), /\.pi\/agent$/u);
	});
});

describe("settings: the auth.json file", () => {
	let home: string;
	let cleanup: () => void;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-set-"));
	});
	afterEach(() => cleanup());

	it("creates the directory and file private, and writes 0600", async () => {
		const path = join(home, "agent", "auth.json");
		await updatePiAuth(path, (data) => ({
			data: { ...data, example: { type: "api_key", key: OTHER_KEY } },
			result: 0,
		}));
		assert.equal(statSync(join(home, "agent")).mode & 0o777, 0o700);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { example: { type: "api_key", key: OTHER_KEY } });
	});

	it("waits for Pi's lock, takes over a stale one, and gives up on a held one", async () => {
		const path = join(home, "auth.json");
		writeFileSync(path, JSON.stringify({ anthropic: ANTHROPIC }), { mode: 0o600 });
		const lock = `${path}.lock`;
		mkdirSync(lock);
		await assert.rejects(
			updatePiAuth(path, () => ({ result: 0 }), { timeoutMs: 60 }),
			(e: HelmError) => e.code === ErrorCode.Unavailable,
		);
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		await updatePiAuth(path, (data) => ({
			data: { ...data, example: { type: "api_key", key: OTHER_KEY } },
			result: 0,
		}));
		assert.throws(() => statSync(lock), "the lock is released");
		const stored = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(stored.anthropic, ANTHROPIC, "other credentials are kept");
	});

	it("keeps a symlinked auth.json a symlink and locks its real path", async () => {
		const real = join(home, "real-auth.json");
		writeFileSync(real, "{}", { mode: 0o600 });
		mkdirSync(join(home, "agent"));
		const link = join(home, "agent", "auth.json");
		symlinkSync(real, link);
		await updatePiAuth(link, () => ({ data: { example: { type: "api_key", key: OTHER_KEY } }, result: 0 }));
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.equal(readlinkSync(link), real);
		assert.equal(JSON.parse(readFileSync(real, "utf8")).example.key, OTHER_KEY);
	});

	it("refuses malformed JSON without quoting it", async () => {
		const path = join(home, "auth.json");
		writeFileSync(path, `{"example": {"key": "${OTHER_KEY}"`);
		await assert.rejects(
			updatePiAuth(path, () => ({ result: 0 })),
			(e: HelmError) => e.code === ErrorCode.InvalidState && !e.message.includes("FAKE"),
		);
	});
});

describe("settings: helmd methods", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];
	let authPath: string;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-sd-"));
		const agentDir = join(home, "pi-agent");
		authPath = join(agentDir, "auth.json");
		mkdirSync(agentDir);
		writeFileSync(authPath, JSON.stringify({ anthropic: ANTHROPIC }), { mode: 0o600 });
		const env = { ...testEnv(home), PI_CODING_AGENT_DIR: agentDir, CLOUDFLARE_ACCOUNT_ID: "env-acc" };
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [settingsPlugin({ env })],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		cleanup();
	});

	async function connect(role: "cli" | "dispatch" = "cli"): Promise<HelmClient> {
		if (!daemon) throw new Error("boot first");
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role, client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		clients.push(client);
		return client;
	}

	it("stores credentials in the agent dir's auth.json, answers flags only, and announces the change", async () => {
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		const client = await connect();

		const before = await client.request("settings.get", {});
		assert.equal(before.authFile, authPath);
		const account = before.credentials.find((c) => c.field === "cloudflareAccountId");
		assert.deepEqual([account?.stored, account?.environment], [false, true]);
		assert.equal(before.classifiers[0]?.status, "no-credentials");
		assert.deepEqual(before.classifiers[0]?.missing, ["Cloudflare API key"]);

		const result = await client.request("settings.setCredentials", {
			set: { cloudflareApiKey: CF_KEY, cloudflareGatewayId: "gw" },
		});
		assert.deepEqual(result.changed, ["cloudflareApiKey", "cloudflareGatewayId"]);
		assert.ok(!JSON.stringify(result).includes("FAKE"), "no secret comes back");
		assert.equal(result.classifiers[0]?.status, "ready");
		assert.equal(result.classifiers[1]?.status, "ready");

		const stored = JSON.parse(readFileSync(authPath, "utf8"));
		assert.deepEqual(stored.anthropic, ANTHROPIC);
		assert.deepEqual(stored["cloudflare-workers-ai"], { type: "api_key", key: CF_KEY });
		assert.equal(stored["cloudflare-ai-gateway"]?.env?.CLOUDFLARE_GATEWAY_ID, "gw");
		assert.equal(statSync(authPath).mode & 0o777, 0o600);

		const changed = await waitFor(() => events.find((e) => e.type === "settings.changed"));
		assert.deepEqual((changed as { fields: string[] }).fields, ["cloudflareApiKey", "cloudflareGatewayId"]);
		assert.ok(!JSON.stringify(events).includes("FAKE"));

		const same = await client.request("settings.setCredentials", { set: { cloudflareApiKey: CF_KEY } });
		assert.deepEqual(same.changed, []);

		const cleared = await client.request("settings.setCredentials", { clear: ["cloudflareGatewayId"] });
		assert.deepEqual(cleared.changed, ["cloudflareGatewayId"]);
		assert.equal(JSON.parse(readFileSync(authPath, "utf8"))["cloudflare-ai-gateway"], undefined);
		assert.equal(events.filter((e) => e.type === "settings.changed").length, 2);
	});

	it("only the user's own clients may change credentials; bad values are refused", async () => {
		const dispatch = await connect("dispatch");
		assert.equal((await dispatch.request("settings.get", {})).credentials.length, 4);
		await assert.rejects(
			dispatch.request("settings.setCredentials", { set: { cloudflareApiKey: CF_KEY } }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		const cli = await connect();
		await assert.rejects(
			cli.request("settings.setCredentials", { set: { cloudflareApiKey: "!cat ~/.ssh/id_rsa" } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		assert.equal(JSON.parse(readFileSync(authPath, "utf8"))["cloudflare-workers-ai"], undefined);
	});
	it("side models: defaults, a round trip through config.json, credentials flagged, bad values refused", async () => {
		const client = await connect();
		const before = await client.request("settings.get", {});
		const q = before.sideModels?.find((m) => m.setting === "question");
		assert.equal(q?.model, "anthropic/claude-sonnet-5-6");
		assert.equal(q?.status, "ready"); // auth.json holds an anthropic login
		assert.equal(before.sideModels?.find((m) => m.setting === "activity")?.model, "anthropic/claude-haiku-5-5");

		writeFileSync(join(home, "config.json"), JSON.stringify({ router: { minConfidence: 0.5 } }));
		const after = await client.request("settings.setModels", {
			question: "pi-sub-anthropic/claude-sonnet-5-5",
			questionThinking: "high",
			activity: "",
		});
		const file = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
		assert.equal(file.router.minConfidence, 0.5, "the rest of config.json stays");
		assert.deepEqual(file.models, {
			question: "pi-sub-anthropic/claude-sonnet-5-5",
			questionThinking: "high",
			activity: null,
		});
		const sq = after.sideModels?.find((m) => m.setting === "question");
		assert.equal(sq?.model, "pi-sub-anthropic/claude-sonnet-5-5");
		assert.equal(sq?.thinking, "high");
		assert.equal(sq?.status, "no-credentials");
		assert.equal(after.sideModels?.find((m) => m.setting === "activity")?.status, "off");

		const reset = await client.request("settings.setModels", { question: "", activity: "anthropic/claude-haiku-5-5" });
		assert.equal(reset.sideModels?.find((m) => m.setting === "question")?.model, "anthropic/claude-sonnet-5-6");
		assert.equal(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).models.question, undefined);

		// The thread defaults: only what is named changes in config.json.
		const glm = { provider: "x", id: "glm" };
		assert.equal(reset.threadDefaults?.allowedSet, false);
		const threads = await client.request("settings.setModels", {
			threadModels: { simple: glm },
			threadThinking: { coding: "high" },
			threadAllowedAdd: [{ model: glm, maxThinking: "low" }],
			threadAllowedRemove: [{ provider: "anthropic", id: "claude-haiku-5-5" }],
		});
		assert.deepEqual(threads.threadDefaults?.models.simple, glm);
		assert.deepEqual(threads.threadDefaults?.thinking, { coding: "high", simple: "low", trivial: "off" });
		assert.equal(threads.threadDefaults?.allowedSet, true);
		const written = JSON.parse(readFileSync(join(home, "config.json"), "utf8")).models;
		assert.deepEqual(written.thread, { simple: "x/glm" });
		assert.deepEqual(written.threadThinking, { coding: "high" });
		const names = threads.threadDefaults?.allowed.map((e) => e.model.id) ?? [];
		assert.ok(names.includes("glm") && !names.includes("claude-haiku-5-5"), names.join());
		const builtIn = await client.request("settings.setModels", { threadAllowed: null });
		assert.equal(builtIn.threadDefaults?.allowedSet, false);

		for (const bad of [{ question: "nonsense" }, { questionThinking: "ultra" }]) {
			await assert.rejects(
				client.request("settings.setModels", bad),
				(e: HelmError) => e.code === ErrorCode.InvalidParams,
			);
		}
		const dispatch = await connect("dispatch");
		await assert.rejects(
			dispatch.request("settings.setModels", { question: "" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
	});
});
