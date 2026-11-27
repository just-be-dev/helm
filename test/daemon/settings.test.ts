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
const OR_KEY = "sk-or-FAKE-3333";
const TS_KEY = "ts-FAKE-4444";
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
			typesafe: { type: "api_key", key: TS_KEY },
		};
		const cleared = applyChange(data, change({}, ["cloudflareApiKey", "cloudflareAccountId", "typesafeApiKey"]));
		assert.deepEqual(cleared.data, { "cloudflare-workers-ai": { type: "api_key", env: { OTHER: "x" } } });
		assert.throws(
			() => applyChange({}, change({ cloudflareGatewayToken: GW_TOKEN })),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		assert.deepEqual(applyChange(data, change({ typesafeApiKey: TS_KEY })).changed, []);
	});

	it("leaves an OpenRouter /login credential alone", () => {
		const data: PiAuthData = { openrouter: { type: "oauth", access: "x", refresh: "y", expires: 1 } };
		assert.throws(
			() => applyChange(data, change({ openrouterApiKey: OR_KEY })),
			(e: HelmError) => e.code === ErrorCode.InvalidState && /logout openrouter/u.test(e.message),
		);
		assert.throws(() => applyChange(data, change({}, ["openrouterApiKey"])));
		const status = credentialStatuses(data, {}).find((c) => c.field === "openrouterApiKey");
		assert.equal(status?.stored, true);
		assert.equal(status?.storedKind, "oauth");
		const [candidate] = classifierStatuses(["openrouter/cloudflare/clef"], data, {});
		assert.deepEqual(candidate, {
			model: "openrouter/cloudflare/clef",
			provider: "openrouter",
			status: "ready",
			source: "login",
		});
	});

	it("validates values without ever echoing them", () => {
		const bad: Array<[Record<string, unknown>, RegExp]> = [
			[{ set: { openrouterApiKey: "!security find-generic-password -ws x" } }, /may not start with "!"/u],
			[{ set: { openrouterApiKey: "sk-or-FAKE\nsecond" } }, /line breaks/u],
			[{ set: { openrouterApiKey: "   " } }, /empty/u],
			[{ set: { openrouterApiKey: 42 } }, /must be a string/u],
			[{ set: { cloudflareAccountId: "acc/../x" } }, /letters, digits/u],
			[{ set: { nope: "x" } }, /unknown credential field/u],
			[{ set: { typesafeApiKey: TS_KEY }, clear: ["typesafeApiKey"] }, /both set and cleared/u],
			[{ clear: "typesafeApiKey" }, /array/u],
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
		assert.deepEqual(validateChange({ set: { typesafeApiKey: `  ${TS_KEY} ` } }), {
			set: { typesafeApiKey: TS_KEY },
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
				openrouterApiKey: OR_KEY,
			}),
		).data;
		const statuses = credentialStatuses(data, { TYPESAFE_API_KEY: "env-FAKE" });
		const by = Object.fromEntries(statuses.map((s) => [s.field, s]));
		assert.equal(by.cloudflareApiKey?.stored, true);
		assert.equal(by.cloudflareApiKey?.value, undefined);
		assert.equal(by.cloudflareAccountId?.value, "acc");
		assert.equal(by.cloudflareGatewayId?.value, "gw");
		assert.equal(by.cloudflareGatewayToken?.stored, false);
		assert.equal(by.typesafeApiKey?.stored, false);
		assert.equal(by.typesafeApiKey?.environment, true);
		assert.ok(!JSON.stringify(statuses).includes("FAKE"));
	});

	it("tells which classifier candidates have credentials, stored or from the environment", () => {
		const candidates = [
			"cloudflare-workers-ai/@cf/cloudflare/clef-flash",
			"openrouter/cloudflare/clef",
			"typesafe/jev-latest",
			"openai/gpt-6-luna",
			"bad",
		];
		const data = applyChange({}, change({ cloudflareApiKey: CF_KEY })).data;
		assert.deepEqual(classifierStatuses(candidates, data, { CLOUDFLARE_ACCOUNT_ID: "acc", TYPESAFE_API_KEY: "x" }), [
			{
				model: candidates[0],
				provider: "cloudflare-workers-ai",
				status: "ready",
				source: "settings",
			},
			{ model: candidates[1], provider: "openrouter", status: "no-credentials", missing: ["OpenRouter API key"] },
			{ model: candidates[2], provider: "typesafe", status: "ready", source: "environment" },
			{ model: candidates[3], provider: "openai", status: "unchecked" },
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
		await updatePiAuth(path, (data) => ({ data: { ...data, typesafe: { type: "api_key", key: TS_KEY } }, result: 0 }));
		assert.equal(statSync(join(home, "agent")).mode & 0o777, 0o700);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { typesafe: { type: "api_key", key: TS_KEY } });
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
		await updatePiAuth(path, (data) => ({ data: { ...data, typesafe: { type: "api_key", key: TS_KEY } }, result: 0 }));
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
		await updatePiAuth(link, () => ({ data: { typesafe: { type: "api_key", key: TS_KEY } }, result: 0 }));
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.equal(readlinkSync(link), real);
		assert.equal(JSON.parse(readFileSync(real, "utf8")).typesafe.key, TS_KEY);
	});

	it("refuses malformed JSON without quoting it", async () => {
		const path = join(home, "auth.json");
		writeFileSync(path, `{"openrouter": {"key": "${OR_KEY}"`);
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
			set: { cloudflareApiKey: CF_KEY, openrouterApiKey: OR_KEY },
		});
		assert.deepEqual(result.changed, ["cloudflareApiKey", "openrouterApiKey"]);
		assert.ok(!JSON.stringify(result).includes("FAKE"), "no secret comes back");
		assert.equal(result.classifiers[0]?.status, "ready");
		assert.equal(result.classifiers[2]?.status, "ready");

		const stored = JSON.parse(readFileSync(authPath, "utf8"));
		assert.deepEqual(stored.anthropic, ANTHROPIC);
		assert.deepEqual(stored["cloudflare-workers-ai"], { type: "api_key", key: CF_KEY });
		assert.equal(statSync(authPath).mode & 0o777, 0o600);

		const changed = await waitFor(() => events.find((e) => e.type === "settings.changed"));
		assert.deepEqual((changed as { fields: string[] }).fields, ["cloudflareApiKey", "openrouterApiKey"]);
		assert.ok(!JSON.stringify(events).includes("FAKE"));

		const cleared = await client.request("settings.setCredentials", { clear: ["openrouterApiKey"] });
		assert.deepEqual(cleared.changed, ["openrouterApiKey"]);
		assert.equal(JSON.parse(readFileSync(authPath, "utf8")).openrouter, undefined);

		const same = await client.request("settings.setCredentials", { set: { cloudflareApiKey: CF_KEY } });
		assert.deepEqual(same.changed, []);
		assert.equal(events.filter((e) => e.type === "settings.changed").length, 2);
	});

	it("only the user's own clients may change credentials; bad values are refused", async () => {
		const dispatch = await connect("dispatch");
		assert.equal((await dispatch.request("settings.get", {})).credentials.length, 6);
		await assert.rejects(
			dispatch.request("settings.setCredentials", { set: { typesafeApiKey: TS_KEY } }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		const cli = await connect();
		await assert.rejects(
			cli.request("settings.setCredentials", { set: { typesafeApiKey: "!cat ~/.ssh/id_rsa" } }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		assert.equal(JSON.parse(readFileSync(authPath, "utf8")).typesafe, undefined);
	});
});
