import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../../src/daemon/index.ts";
import { redactDeep, redactText, REDACTED, SecretsRegistry, secretsPlugin } from "../../../src/daemon/secrets/index.ts";
import { parseSecretRef, tryParseSecretRef } from "../../../src/daemon/secrets/ref.ts";
import { FakePiWorld } from "../../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../../src/protocol/index.ts";
import { tempHome, testEnv } from "../../helpers.ts";

const SECRET = "sk-FAKE-secret-value-1234";

describe("secret references", () => {
	it("parses <provider>://<path> and keeps the path as written", () => {
		assert.deepEqual(parseSecretRef("op://Work/Anthropic/credential"), {
			provider: "op",
			path: "Work/Anthropic/credential",
			raw: "op://Work/Anthropic/credential",
		});
		assert.equal(parseSecretRef("ENV://NAME").provider, "env");
		assert.equal(parseSecretRef("file://~/k").path, "~/k");
	});

	it("rejects bare names, empty paths and bad schemes", () => {
		for (const bad of ["ANTHROPIC_API_KEY", "env://", "://x", "1op://x", "op:/x", ""]) {
			assert.equal(tryParseSecretRef(bad), undefined, bad);
		}
		assert.throws(
			() => parseSecretRef("ANTHROPIC_API_KEY"),
			(e: HelmError) =>
				e.code === ErrorCode.SecretUnavailable && (e.data as { reason: string }).reason === "invalid-ref",
		);
	});
});

describe("SecretsRegistry", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => ({ home, cleanup } = tempHome("helm-sec-")));
	afterEach(() => cleanup());

	it("enables env always and other providers only when configured", async () => {
		const plain = new SecretsRegistry({ deps: { env: { A_KEY: SECRET }, homeDir: home } });
		assert.deepEqual(plain.ids(), ["env"]);
		assert.equal((await plain.resolve("env://A_KEY")).value, SECRET);
		await assert.rejects(
			plain.resolve("file://~/x"),
			(e: HelmError) => (e.data as { reason: string }).reason === "not-configured",
		);
		await assert.rejects(
			plain.resolve("nope://x"),
			(e: HelmError) => e.code === ErrorCode.SecretUnavailable && /unknown secret provider/.test(e.message),
		);
		await assert.rejects(
			plain.resolve("env://MISSING"),
			(e: HelmError) => (e.data as { reason: string }).reason === "not-found",
		);
		plain.dispose();

		mkdirSync(join(home, "keys"));
		writeFileSync(join(home, "keys", "linear"), `${SECRET}\n`);
		const withFile = new SecretsRegistry({
			config: { providers: { file: { root: "~/keys" }, vault9: {} } },
			deps: { env: { A_KEY: "x" }, homeDir: home },
		});
		assert.deepEqual(withFile.ids(), ["env", "file"]);
		assert.equal((await withFile.resolve("file://~/keys/linear")).value, SECRET);
		await assert.rejects(withFile.resolve("file:///etc/hosts"), (e: HelmError) => /outside/.test(e.message));
		const listed = await withFile.list({ provider: "file" });
		assert.deepEqual(
			listed.map((l) => l.name),
			["linear"],
		);
		const status = await withFile.status();
		assert.deepEqual(
			status.map((s) => [s.id, s.ready, s.reason]),
			[
				["env", true, undefined],
				["file", true, undefined],
				["vault9", false, "not-installed"],
			],
		);
		withFile.dispose();
	});

	it("uses injected factories and lists names, never values", async () => {
		const registry = new SecretsRegistry({
			config: { providers: { fake: {} } },
			deps: { env: { HELM_A: SECRET, OTHER: "y" }, homeDir: home },
			factories: {
				fake: () => ({
					id: "fake",
					status: async () => ({ id: "fake", ready: false, reason: "locked" }),
					get: async () => "v",
					list: async () => [],
				}),
			},
		});
		assert.equal((await registry.status()).find((s) => s.id === "fake")?.reason, "locked");
		const env = await registry.list({ provider: "env", scope: "HELM_" });
		assert.deepEqual(env, [{ ref: "env://HELM_A", name: "HELM_A", provider: "env" }]);
		assert.ok(!JSON.stringify(env).includes(SECRET));
		registry.dispose();
	});

	it("registers resolved values for redaction until disposed", async () => {
		const registry = new SecretsRegistry({ deps: { env: { K: SECRET }, homeDir: home } });
		assert.equal(redactText(`key=${SECRET}`), `key=${SECRET}`);
		await registry.resolve("env://K");
		assert.equal(redactText(`key=${SECRET}!`), `key=${REDACTED}!`);
		assert.deepEqual(redactDeep({ a: [SECRET], b: 1 }), { a: [REDACTED], b: 1 });
		registry.dispose();
		assert.equal(redactText(SECRET), SECRET);
	});
});

describe("secrets plugin", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	let logger: ReturnType<typeof createMemoryLogger>;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-secd-"));
		writeFileSync(join(home, "key.txt"), SECRET);
		writeFileSync(join(home, "config.local.json"), JSON.stringify({ secrets: { providers: { file: {} } } }));
		logger = createMemoryLogger();
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [secretsPlugin({ env: { HELM_TEST_KEY: SECRET }, homeDir: home })],
			logger,
			piChildFactory: new FakePiWorld().factory,
		});
		client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "cli", client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
	});
	afterEach(async () => {
		await client?.close();
		await daemon?.shutdown("test done");
		cleanup();
	});

	it("serves status/list/resolve without ever returning, logging or publishing a value", async () => {
		const c = client as HelmClient;
		const d = daemon as RunningDaemon;
		const status = await c.request("secrets.status", {});
		assert.deepEqual(
			status.providers.map((p) => p.id),
			["env", "file"],
		);
		const listed = await c.request("secrets.list", { provider: "env" });
		assert.deepEqual(listed.secrets, [{ ref: "env://HELM_TEST_KEY", name: "HELM_TEST_KEY", provider: "env" }]);

		const resolved = await c.request("secrets.resolve", { ref: "env://HELM_TEST_KEY" });
		assert.deepEqual(resolved, { ref: "env://HELM_TEST_KEY", provider: "env", ok: true, length: SECRET.length });
		assert.equal((await c.request("secrets.resolve", { ref: "file://key.txt" })).length, SECRET.length);
		await assert.rejects(
			c.request("secrets.resolve", { ref: "HELM_TEST_KEY" }),
			(e: HelmError) => e.code === ErrorCode.SecretUnavailable,
		);

		// A value that leaks into a log line or an event payload is scrubbed.
		d.ctx.log.warn(`oops ${SECRET}`, { token: SECRET });
		d.ctx.publish({ type: "daemon.stopping", reason: `leaked ${SECRET}` });
		const logText = logger.lines.join("\n");
		assert.ok(logText.includes(`oops ${REDACTED}`));
		assert.ok(!logText.includes(SECRET), "no value in log output");
		const events = readFileSync(d.paths.events, "utf8");
		assert.ok(!events.includes(SECRET), "no value in events.jsonl");
	});
});
