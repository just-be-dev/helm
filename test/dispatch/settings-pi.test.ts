/**
 * Settings against Pi's real code (the devDependency, Pi 1.5.2): what helmd writes to auth.json is
 * what Pi reads, a running Pi picks it up without a restart, and helmd respects Pi's file lock.
 * No network: catalogs are not refreshed and no model is called.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { applyChange, updatePiAuth, validateChange } from "../../src/daemon/settings/index.ts";
import { PiRegistryClassifier } from "../../src/extension/dispatch/classifier.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome } from "../helpers.ts";

/** Pi's own lock library, loaded the way Pi loads it (a dependency of pi-coding-agent, not of Helm). */
const lockfile = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))("proper-lockfile") as {
	lockSync(path: string): () => void;
};

const PROVIDER_ENV = [
	"CLOUDFLARE_API_KEY",
	"CLOUDFLARE_ACCOUNT_ID",
	"CLOUDFLARE_GATEWAY_ID",
	"CLOUDFLARE_GATEWAY_TOKEN",
	"OPENROUTER_API_KEY",
	"TYPESAFE_API_KEY",
];

describe("settings: Pi reads what helmd stores", () => {
	let home: string;
	let cleanup: () => void;
	let authPath: string;
	const saved: Record<string, string | undefined> = {};

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-sp-"));
		const agentDir = join(home, "agent");
		mkdirSync(agentDir);
		authPath = join(agentDir, "auth.json");
		writeFileSync(authPath, "{}", { mode: 0o600 });
		// Pi must not look at the user's ~/.pi or at credentials in this shell.
		for (const name of ["PI_CODING_AGENT_DIR", ...PROVIDER_ENV]) saved[name] = process.env[name];
		process.env.PI_CODING_AGENT_DIR = agentDir;
		for (const name of PROVIDER_ENV) delete process.env[name];
	});
	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		cleanup();
	});

	async function store(set: Record<string, string>): Promise<void> {
		const change = validateChange({ set });
		await updatePiAuth(authPath, (data) => ({ data: applyChange(data, change).data, result: undefined }));
	}

	it("a running Pi finds the Cloudflare classifier and the gateway after Settings stores them", async () => {
		const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
		const registry = new ModelRegistry(runtime);
		const classifier = new PiRegistryClassifier({
			registry,
			candidates: ["cloudflare-workers-ai/@cf/cloudflare/clef-flash", "typesafe/jev-latest"],
			timeoutMs: 1000,
			env: {},
		});
		const before = await classifier.describe();
		assert.equal(before.model, undefined);
		assert.deepEqual(
			before.tried.map((t) => t.status),
			["no-credentials", "no-credentials"],
		);

		await store({
			cloudflareApiKey: "cf-key-FAKE",
			cloudflareAccountId: "acc123",
			cloudflareGatewayId: "my-gw",
			typesafeApiKey: "ts-FAKE",
		});

		// The same runtime (no restart): Pi re-reads auth.json when it changes.
		const after = await classifier.describe();
		assert.equal(after.model, "cloudflare-workers-ai/@cf/cloudflare/clef-flash");
		assert.deepEqual(
			after.tried.map((t) => t.status),
			["available", "available"],
		);
		assert.match(after.endpoint ?? "", /AI Gateway "my-gw".*cf-aig-gateway-id and cf-aig-authorization/u);
		const gateway = await registry.getProviderAuth("cloudflare-ai-gateway");
		assert.equal(gateway?.env?.CLOUDFLARE_GATEWAY_ID, "my-gw");
		const headers = (gateway?.auth as { headers?: Record<string, string> } | undefined)?.headers;
		assert.equal(headers?.["cf-aig-authorization"], "Bearer cf-key-FAKE");

		await store({ cloudflareGatewayToken: "gw-token-FAKE" });
		const withToken = await registry.getProviderAuth("cloudflare-ai-gateway");
		const tokenHeaders = (withToken?.auth as { headers?: Record<string, string> } | undefined)?.headers;
		assert.equal(tokenHeaders?.["cf-aig-authorization"], "Bearer gw-token-FAKE");
		const workers = await registry.getProviderAuth("cloudflare-workers-ai");
		assert.equal(workers?.env?.CLOUDFLARE_ACCOUNT_ID, "acc123");
	});

	it("waits while Pi holds auth.json's lock", async () => {
		const release = lockfile.lockSync(authPath);
		try {
			await assert.rejects(
				updatePiAuth(authPath, () => ({ result: 0 }), { timeoutMs: 80 }),
				(e: HelmError) => e.code === ErrorCode.Unavailable,
			);
		} finally {
			release();
		}
		assert.equal(await updatePiAuth(authPath, () => ({ result: 1 })), 1);
	});
});
