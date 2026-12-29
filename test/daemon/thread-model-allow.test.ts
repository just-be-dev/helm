/**
 * `agent.allowThreadModel` (`thread_model_allow`): an agent adds a model the user asked for to its
 * own thread allowlist; only models its profile runs, only its own list, and the change is published.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { modelsPlugin } from "../../src/daemon/models/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmEvent } from "../../src/protocol/index.ts";
import { tempHome, testEnv, fakeClaudePlugin } from "../helpers.ts";
import { join } from "node:path";

const TABLE = `provider          model                 context  max-out  thinking  images
pi-sub-anthropic  claude-fable-5-2      1M       128K     yes       yes
pi-sub-anthropic  claude-haiku-4-5      200K     64K      yes       yes
`;

describe("agent.allowThreadModel", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];
	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-allow-"));
		const env = { ...testEnv(home), PI_CODING_AGENT_DIR: fakeClaudePlugin(join(home, "pi-agent")) };
		daemon = await startDaemon({
			home,
			env,
			plugins: [
				supervisorPlugin({ extensionPath: null, wakeWindowMs: 0 }),
				modelsPlugin({ listModels: async () => TABLE, env }),
			],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
			disposeTimeoutMs: 5000,
		});
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close().catch(() => undefined);
		await daemon?.shutdown("test done");
		daemon = undefined;
		cleanup();
	});

	async function connect(threadId?: string): Promise<HelmClient> {
		if (!daemon) throw new Error("boot first");
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: threadId
				? { role: "agent", threadId, token: daemon.ctx.tokens.issue(threadId) }
				: { role: "cli", client: { name: "t" } },
			reconnect: false,
		});
		clients.push(client);
		return client;
	}

	it("adds to its own list, records who and why, publishes; refuses other agents and unknown models", async () => {
		const cli = await connect();
		const { agent: plato } = await cli.request("agent.create", { name: "Plato", purpose: "p" });
		const { agent: other } = await cli.request("agent.create", { name: "Other", purpose: "q" });
		const events: HelmEvent[] = [];
		daemon?.ctx.onEvent((e) => events.push(e));
		const me = await connect(plato.threadId);

		const r = await me.request("agent.allowThreadModel", {
			model: "pi-sub-anthropic/claude-fable-5-2",
			maxThinking: "high",
			request: "get a fable instance to review the spec",
		});
		assert.equal(r.changed, true);
		const entry = r.agent.threadAllowed?.find((e) => e.model.id === "claude-fable-5-2");
		assert.equal(entry?.maxThinking, "high");
		assert.equal(entry?.allowedBy?.name, "Plato");
		assert.equal(entry?.allowedBy?.request, "get a fable instance to review the spec");
		assert.ok(daemon?.ctx.store.getAgent(plato.id)?.threadAllowed?.some((e) => e.model.id === "claude-fable-5-2"));
		const ev = events.find((e) => e.type === "agent.changed" && e.threadModelAllowed);
		assert.equal(ev?.type === "agent.changed" ? ev.threadModelAllowed?.model.id : undefined, "claude-fable-5-2");

		// Same again: no change, no event.
		const before = events.length;
		assert.equal(
			(await me.request("agent.allowThreadModel", { model: "pi-sub-anthropic/claude-fable-5-2", maxThinking: "high" }))
				.changed,
			false,
		);
		assert.equal(events.length, before);

		// Kept by its neutral name, which is the same model.
		assert.equal(entry?.model.provider, "anthropic");
		const again = await me.request("agent.allowThreadModel", {
			model: "anthropic/claude-fable-5-2",
			maxThinking: "high",
		});
		assert.equal(again.changed, false);
		await assert.rejects(me.request("agent.allowThreadModel", { model: "anthropic/claude-nope" }), /can run/u);
		await assert.rejects(
			me.request("agent.allowThreadModel", { agentId: other.id, model: "anthropic/claude-haiku-4-5" }),
			/only change its own/u,
		);
		await assert.rejects(cli.request("agent.allowThreadModel", { model: "anthropic/claude-haiku-4-5" }));
		assert.equal(daemon?.ctx.store.getAgent(other.id)?.threadAllowed, undefined);

		// The user removes it with agent.update (helm agent set --disallow).
		const { agent: after } = await cli.request("agent.update", {
			agentId: plato.id,
			patch: { threadAllowedRemove: [{ provider: "pi-sub-anthropic", id: "claude-fable-5-2" }] },
		});
		assert.equal(
			after.threadAllowed?.some((e) => e.model.id === "claude-fable-5-2"),
			false,
		);
	});
});
