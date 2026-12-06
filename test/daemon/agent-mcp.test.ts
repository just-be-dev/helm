/**
 * Per-agent MCP servers: `agent.mcp` edits an agent's `pi.mcp`, its children get a generated
 * Pi agent directory over the user's and the Helm-wide (config.json `pi.mcp`) layer.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

describe("agent.mcp", () => {
	let home: string;
	let cleanup: () => void;
	let userDir: string;
	let daemon: RunningDaemon | undefined;
	let world: FakePiWorld;
	const clients: HelmClient[] = [];
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-mcp-"));
		userDir = join(home, "pi-agent");
		mkdirSync(userDir, { recursive: true });
		writeFileSync(join(userDir, "auth.json"), "{}");
		writeFileSync(
			join(userDir, "mcp.json"),
			JSON.stringify({ mcpServers: { sesh: { command: "seshd" }, linear: { url: "https://l/mcp" } } }),
		);
		writeFileSync(join(home, "config.json"), JSON.stringify({ pi: { mcp: { disable: ["sesh"] } } }));
		process.env.PI_CODING_AGENT_DIR = userDir;
		world = new FakePiWorld();
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [supervisorPlugin({ extensionPath: null })],
			logger: createMemoryLogger(),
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

	async function connect(role: "cli" | "agent" | "thread" = "cli", threadId?: string): Promise<HelmClient> {
		if (!daemon) throw new Error("boot first");
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: threadId ? { role, threadId, token: daemon.ctx.tokens.issue(threadId) } : { role, client: { name: "t" } },
			reconnect: false,
		});
		clients.push(client);
		return client;
	}

	const mcpOf = (dir: string | undefined): Record<string, { enabled?: boolean }> =>
		JSON.parse(readFileSync(join(dir as string, "mcp.json"), "utf8")).mcpServers;

	it("children get the Helm-wide layer, then the agent's; a change restarts them with the new dir", async () => {
		const cli = await connect();
		const { agent } = await cli.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => world.children.length === 1 && daemon?.ctx.store.getThread(agent.threadId)?.state === "idle");
		const first = world.children[0]?.options.env?.PI_CODING_AGENT_DIR;
		assert.notEqual(first, undefined);
		assert.equal(mcpOf(first).sesh?.enabled, false, "Helm-wide: sesh off");

		const read = await cli.request("agent.mcp", { agentId: agent.id });
		assert.equal(read.agentDir, first);
		assert.equal(read.baseDir, userDir);
		assert.deepEqual(
			read.servers.map((s) => [s.name, s.enabled, s.changedBy ?? null]),
			[
				["sesh", false, "helm"],
				["linear", true, null],
			],
		);

		const changed = await cli.request("agent.mcp", { agentId: agent.id, enable: ["sesh"], disable: ["linear"] });
		assert.deepEqual(changed.agent.pi?.mcp, { disable: ["linear"], enable: ["sesh"] });
		assert.deepEqual(daemon?.ctx.store.getAgent(agent.id)?.pi?.mcp, { disable: ["linear"], enable: ["sesh"] });
		await waitFor(() => world.children.filter((c) => c.status === "ready").length === 0);
		await cli.request("agent.send", { agentId: agent.id, text: "again" });
		await waitFor(() => world.children.length === 2);
		const second = world.children[1]?.options.env?.PI_CODING_AGENT_DIR;
		assert.equal(second, changed.agentDir);
		assert.notEqual(second, first);
		assert.equal(mcpOf(second).sesh?.enabled, undefined, "turned back on");
		assert.equal(mcpOf(second).linear?.enabled, false);

		const reset = await cli.request("agent.mcp", { agentId: agent.id, reset: true });
		assert.equal(reset.agent.pi, undefined, "nothing left on the record");
		assert.equal(reset.agentDir, first);

		// Pi env for Dispatch: the Helm-wide layer only.
		const env = await cli.request("pi.env", {});
		assert.equal(env.env.PI_CODING_AGENT_DIR, first);
	});

	it("only the user changes MCP servers: agent and thread connections are refused, bad params too", async () => {
		const cli = await connect();
		const a = await cli.request("agent.create", { name: "Alpha", purpose: "p" });
		const asAgent = await connect("agent", a.agent.threadId);
		await assert.rejects(
			asAgent.request("agent.mcp", { enable: ["sesh"] }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		await assert.rejects(
			// SAFETY: deliberately the wrong type, to check the handler validates it.
			cli.request("agent.mcp", { agentId: a.agent.id, disable: "linear" as unknown as string[] }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams,
		);
		assert.equal(daemon?.ctx.store.getAgent(a.agent.id)?.pi, undefined);
	});

	it("settings.mcp reads and edits the Helm-wide layer in config.json, names overriding agents", async () => {
		const cli = await connect();
		const a = await cli.request("agent.create", { name: "Alpha", purpose: "p" });
		await cli.request("agent.mcp", { agentId: a.agent.id, enable: ["sesh"] });
		const read = await cli.request("settings.mcp", {});
		const sesh = read.servers.find((s) => s.name === "sesh");
		assert.equal(sesh?.agent, "off");
		assert.equal(sesh?.enabled, false);
		assert.deepEqual(sesh?.overriddenBy, ["Alpha"]);
		assert.equal(read.servers.find((s) => s.name === "linear")?.agent, "inherit");
		assert.deepEqual(read.mcp, { disable: ["sesh"] });

		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({ projects: { root: "/p" }, pi: { mcp: { disable: ["sesh"] } } }),
		);
		daemon?.ctx.reloadConfig();
		const changed = await cli.request("settings.mcp", { inherit: ["sesh"], disable: ["linear"] });
		assert.equal(changed.servers.find((s) => s.name === "linear")?.agent, "off");
		assert.equal(changed.servers.find((s) => s.name === "sesh")?.enabled, true);
		const file = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
		assert.deepEqual(file, { projects: { root: "/p" }, pi: { mcp: { disable: ["linear"] } } });

		const reset = await cli.request("settings.mcp", { reset: true });
		assert.equal(reset.mcp, undefined);
		assert.deepEqual(JSON.parse(readFileSync(join(home, "config.json"), "utf8")), { projects: { root: "/p" } });

		const asAgent = await connect("agent", a.agent.threadId);
		await assert.rejects(
			asAgent.request("settings.mcp", { disable: ["sesh"] }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
	});

	it("helm agent mcp and helm agent show --effective", async () => {
		const out: string[] = [];
		const err: string[] = [];
		const io: CliIO = {
			stdout: (s) => {
				out.push(s);
			},
			stderr: (s) => {
				err.push(s);
			},
			env: testEnv(home),
			readStdin: async () => "",
		};
		const cli = await connect();
		await cli.request("agent.create", { name: "Board", purpose: "p" });
		assert.equal(await runCli(["agent", "mcp", "board", "--disable", "linear,sesh"], io), 0, err.join(""));
		assert.match(out.join(""), /linear\s+off\s+http\s+codemode\s+user, off by agent/);
		out.length = 0;
		assert.equal(await runCli(["agent", "show", "board", "--effective"], io), 0, err.join(""));
		assert.match(out.join(""), /sesh\s+off\s+stdio\s+codemode\s+user, off by agent/);
		assert.match(out.join(""), /its own pi\.mcp: \{"disable":\["linear","sesh"\]\}/);
		out.length = 0;
		assert.equal(await runCli(["mcp", "--enable", "sesh"], io), 0, err.join(""));
		assert.match(out.join(""), /sesh\s+on\s+stdio\s+codemode\s+user, set by helm-wide/);
		assert.match(out.join(""), /config\.json pi\.mcp: \{"enable":\["sesh"\]\}/);
		assert.match(out.join(""), /sesh: set by agent Board/);
	});
});
