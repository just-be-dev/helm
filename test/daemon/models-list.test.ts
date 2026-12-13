/**
 * `models.list`: Pi's model table, parsed, cached per profile, and limited to the user's clients.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { type ListModels, modelsPlugin } from "../../src/daemon/models/index.ts";
import { profilesPlugin } from "../../src/daemon/profiles/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { METHOD_ROLES } from "../../src/protocol/index.ts";
import { parsePiModelTable } from "../../src/protocol/models.ts";
import { tempHome, testEnv } from "../helpers.ts";

const TABLE = `provider          model                                 context  max-out  thinking  images
pi-sub-anthropic  claude-opus-5-5                       1M       128K     yes       yes
anthropic         claude-haiku-4-5                      200K     64K      yes       yes
cloudflare-workers-ai  @cf/cloudflare/clef-flash        32768    4096     no        no
`;

describe("parsePiModelTable", () => {
	it("reads provider, id, context and whether the model thinks, sorted", () => {
		assert.deepEqual(parsePiModelTable(TABLE), [
			{ id: "anthropic/claude-haiku-4-5", provider: "anthropic", name: "claude-haiku-4-5", contextWindow: 200_000 },
			{
				id: "cloudflare-workers-ai/@cf/cloudflare/clef-flash",
				provider: "cloudflare-workers-ai",
				name: "@cf/cloudflare/clef-flash",
				thinkingCap: "off",
				contextWindow: 32768,
			},
			{
				id: "pi-sub-anthropic/claude-opus-5-5",
				provider: "pi-sub-anthropic",
				name: "claude-opus-5-5",
				contextWindow: 1_000_000,
			},
		]);
	});
});

describe("models.list", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-models-"));
	});
	afterEach(async () => {
		await client?.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		client = undefined;
		cleanup();
	});

	async function start(listModels: ListModels): Promise<HelmClient> {
		const env = testEnv(home);
		daemon = await startDaemon({
			home,
			env,
			plugins: [modelsPlugin({ listModels, env }), profilesPlugin()],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "cli" }, reconnect: false });
		return client;
	}

	it("lists Pi's models for the user's clients, cached until refresh", async () => {
		assert.deepEqual([...METHOD_ROLES["models.list"]].sort(), ["cli", "dispatch"]);
		let runs = 0;
		const c = await start(async (_command, env) => {
			runs++;
			assert.equal(env.PI_OFFLINE, "1");
			return TABLE;
		});
		const r = await c.request("models.list", {});
		assert.equal(r.profileId, "main");
		assert.equal(r.models.length, 3);
		assert.equal(r.error, undefined);
		await c.request("models.list", {});
		assert.equal(runs, 1);
		await c.request("models.list", { refresh: true });
		assert.equal(runs, 2);
		await assert.rejects(c.request("models.list", { agentId: "nobody" }));
	});

	it("lists a profile's own providers (a ChatGPT login: openai-codex «Astra») by profileId", async () => {
		const CODEX = `${TABLE}openai-codex      gpt-6.3-astra                         272K     128K     yes       yes\n`;
		const c = await start(async (_command, env) => (env.PI_CODING_AGENT_DIR?.includes("/profiles/") ? CODEX : TABLE));
		const { profile } = await c.request("profile.create", { name: "Personal" });
		const main = await c.request("models.list", {});
		assert.equal(
			main.models.some((m) => m.provider === "openai-codex"),
			false,
		);
		const r = await c.request("models.list", { profileId: profile.id });
		assert.equal(r.profileId, profile.id);
		assert.ok(r.models.some((m) => m.id === "openai-codex/gpt-6.3-astra" && m.provider === "openai-codex"));
		await assert.rejects(c.request("models.list", { profileId: "nobody" }));
	});

	it("says why when Pi fails, and does not cache the failure", async () => {
		let fail = true;
		const c = await start(async () => {
			if (fail) throw new Error("pi: command not found");
			return TABLE;
		});
		const r = await c.request("models.list", {});
		assert.deepEqual(r.models, []);
		assert.match(r.error ?? "", /command not found/);
		fail = false;
		assert.equal((await c.request("models.list", {})).models.length, 3);
	});
});
