/**
 * Dispatch was called "the bridge" before. These tests pin down what still answers to the old
 * names, so a live install carries on across the rename: an older client or extension (role
 * `bridge`, `bridge.*` methods, `HELM_BRIDGE_HOSTED`), the user's config (`models.bridge`, …), and
 * a Helm home laid out before the rename (`bridge/`, its sessions, `launch.json`, ledger rows).
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { HelmClient } from "../../src/client/index.ts";
import { dispatchHostPlugin } from "../../src/daemon/dispatch-host/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { UsageLedger } from "../../src/daemon/usage/ledger.ts";
import { type FakePiChild, FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	cacheRetentionEnv,
	compactionSettings,
	isHostedDispatch,
	LEGACY_DISPATCH_EVENT_NOTIFICATION,
	legacyMethodName,
	PROTOCOL_VERSION,
	parseExtensionRole,
	resolveConfig,
	resolveMethodAlias,
	resolveRole,
} from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

describe("legacy names: protocol and environment", () => {
	it("reads role bridge as dispatch, in hello and in HELM_ROLE", () => {
		assert.equal(resolveRole("bridge"), "dispatch");
		assert.equal(resolveRole("dispatch"), "dispatch");
		assert.equal(resolveRole("cli"), "cli");
		assert.equal(resolveRole("toString"), undefined);
		assert.equal(resolveRole("bridges"), undefined);
		assert.equal(parseExtensionRole("bridge"), "dispatch");
		assert.equal(parseExtensionRole("cli"), undefined);
	});

	it("maps bridge.* methods to dispatch.* and back", () => {
		assert.equal(resolveMethodAlias("bridge.open"), "dispatch.open");
		assert.equal(resolveMethodAlias("bridge.event"), "dispatch.event");
		assert.equal(resolveMethodAlias("status"), "status");
		assert.equal(legacyMethodName("dispatch.subscribe"), "bridge.subscribe");
		assert.equal(legacyMethodName("status"), undefined);
	});

	it("reads HELM_BRIDGE_HOSTED when HELM_DISPATCH_HOSTED is unset", () => {
		assert.equal(isHostedDispatch({ HELM_DISPATCH_HOSTED: "1" }), true);
		assert.equal(isHostedDispatch({ HELM_BRIDGE_HOSTED: "1" }), true);
		assert.equal(isHostedDispatch({}), false);
		assert.equal(isHostedDispatch({ HELM_DISPATCH_HOSTED: "0", HELM_BRIDGE_HOSTED: "1" }), false, "the new name wins");
	});
});

describe("legacy names: config keys", () => {
	it("reads models.bridge, models.bridgeThinking, pi.cacheRetention.bridge and compaction.bridge", () => {
		const file = {
			models: { bridge: "anthropic/claude-haiku-4-5", bridgeThinking: "low" },
			pi: { cacheRetention: { bridge: "short" } },
			compaction: { bridge: { startTokens: 50_000, swapTokens: 90_000 } },
		};
		const before = structuredClone(file);
		const { config, warnings } = resolveConfig(file);
		assert.deepEqual(warnings, []);
		assert.equal(config.models.dispatch, "anthropic/claude-haiku-4-5");
		assert.equal(config.models.dispatchThinking, "low");
		assert.equal(config.pi.cacheRetention.dispatch, "short");
		assert.deepEqual(cacheRetentionEnv(config, "dispatch"), { PI_CACHE_RETENTION: "short" });
		assert.equal(compactionSettings(config, "dispatch").startTokens, 50_000);
		assert.equal(compactionSettings(config, "dispatch").swapTokens, 90_000);
		assert.deepEqual(file, before, "the parsed file is not changed");
	});

	it("prefers the new keys and says the old one is ignored", () => {
		const { config, warnings } = resolveConfig({
			models: { bridge: "anthropic/claude-haiku-4-5", dispatch: "anthropic/claude-sonnet-4-5" },
		});
		assert.equal(config.models.dispatch, "anthropic/claude-sonnet-4-5");
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /ignoring models\.bridge/u);
	});
});

describe("legacy names: CLI", () => {
	it("helm bridge is a hidden alias of helm dispatch", async () => {
		const io = (): CliIO & { out: string[] } => {
			const out: string[] = [];
			return { env: {}, out, stdout: (t) => out.push(t), stderr: () => {}, readStdin: async () => "" };
		};
		// A bad action fails in the dispatch command itself (before connecting), not as an unknown command.
		await assert.rejects(runCli(["bridge", "nope"], io()), /usage: helm orchestrator status\|stop/u);
		await assert.rejects(runCli(["dispatch", "nope"], io()), /usage: helm orchestrator status\|stop/u);
		await assert.rejects(runCli(["orchestrator", "nope"], io()), /usage: helm orchestrator status\|stop/u);
		const help = io();
		await runCli(["--help"], help);
		assert.doesNotMatch(help.out.join(""), /bridge/iu, "the alias is not listed");
	});
});

/** One JSON-RPC exchange on a raw socket, as an older client would send it. */
async function rawSession(
	socketPath: string,
	requests: Array<{ method: string; params: unknown }>,
): Promise<{ replies: Array<{ result?: unknown; error?: { code: number; message: string } }>; notes: string[] }> {
	const socket = createConnection(socketPath);
	const replies = new Map<number, { result?: unknown; error?: { code: number; message: string } }>();
	const notes: string[] = [];
	let buffer = "";
	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			const msg = JSON.parse(buffer.slice(0, nl));
			buffer = buffer.slice(nl + 1);
			if (typeof msg.id === "number") replies.set(msg.id, msg);
			else if (typeof msg.method === "string") notes.push(msg.method);
			nl = buffer.indexOf("\n");
		}
	});
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	const out = [];
	for (const [i, r] of requests.entries()) {
		socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: i, method: r.method, params: r.params })}\n`);
		out.push(await waitFor(() => replies.get(i)));
	}
	await new Promise((r) => setTimeout(r, 50));
	socket.destroy();
	return { replies: out, notes };
}

describe("legacy names: a new client against a helmd from before the rename", () => {
	it("says hello as bridge, calls bridge.* and hears bridge.event when helmd knows only those", async () => {
		const { home, cleanup } = tempHome("helm-oc-");
		const socketPath = join(home, "old.sock");
		const seen: string[] = [];
		// The old helmd's answers: unknown role dispatch, unknown dispatch.* methods.
		const server = createServer((socket) => {
			let buffer = "";
			socket.on("data", (chunk) => {
				buffer += chunk.toString("utf8");
				for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
					const msg = JSON.parse(buffer.slice(0, nl));
					buffer = buffer.slice(nl + 1);
					const reply = (body: object) => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...body })}\n`);
					seen.push(msg.method === "hello" ? `hello ${msg.params.role}` : msg.method);
					if (msg.method === "hello" && msg.params.role !== "bridge" && msg.params.role !== "cli")
						reply({ error: { code: -32602, message: `unknown role ${msg.params.role}` } });
					else if (msg.method === "hello")
						reply({
							result: {
								protocolVersion: PROTOCOL_VERSION,
								connectionId: "c1",
								role: msg.params.role,
								daemon: { pid: 1, version: "old", startedAt: "t" },
							},
						});
					else if (msg.method.startsWith("dispatch."))
						reply({ error: { code: -32601, message: `unknown method ${msg.method}` } });
					else {
						reply({ result: { subscriptionId: "s1", state: { status: "ready" } } });
						socket.write(
							`${JSON.stringify({ jsonrpc: "2.0", method: "bridge.event", params: { subscriptionId: "s1", event: { type: "status", key: "k" } } })}\n`,
						);
					}
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		const client = await HelmClient.connect({
			socketPath,
			hello: { role: "dispatch", client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		try {
			assert.equal(client.hello.role, "dispatch");
			const events: unknown[] = [];
			client.onNotification("dispatch.event", (params) => events.push(params));
			const { subscriptionId } = await client.request("dispatch.subscribe", {});
			assert.equal(subscriptionId, "s1");
			await waitFor(() => events.length === 1);
			assert.deepEqual(seen, ["hello dispatch", "hello bridge", "dispatch.subscribe", "bridge.subscribe"]);
		} finally {
			await client.close();
			await new Promise((resolve) => server.close(resolve));
			cleanup();
		}
	});
});

describe("legacy names: helmd with a Helm home from before the rename", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-lg-"));
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		cleanup();
	});

	/** The layout an existing install has: `bridge/` with a session and launch.json, old config keys, ledger rows. */
	function oldLayout(): { sessionFile: string; sessionBytes: number } {
		const sessionFile = join(home, "bridge", "sessions", "2026-01-01_old.jsonl");
		mkdirSync(dirname(sessionFile), { recursive: true });
		const lines = [
			{ type: "session", version: 3, id: "s0", timestamp: "t0", cwd: join(home, "bridge") },
			{
				type: "message",
				id: "e1",
				timestamp: "t1",
				message: { role: "user", content: [{ type: "text", text: "hi" }] },
			},
			{ type: "custom", id: "e2", timestamp: "t2", customType: "helm-bridge-cursor", data: { seq: 3 } },
		];
		const text = lines.map((l) => `${JSON.stringify(l)}\n`).join("");
		writeFileSync(sessionFile, text);
		writeFileSync(join(home, "bridge", "launch.json"), JSON.stringify({ model: "anthropic/claude-haiku-4-5" }));
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({ models: { bridge: "anthropic/claude-haiku-4-5" }, pi: { cacheRetention: { bridge: "short" } } }),
		);
		const row = ["2026-01-01T09", "anthropic/claude-haiku-4-5", "turn", 1, 10, 100, 0, 0, 0.25];
		writeFileSync(
			join(home, "usage.jsonl"),
			`${JSON.stringify({ src: sessionFile, to: Buffer.byteLength(text), r: "bridge", rows: [row] })}\n`,
		);
		return { sessionFile, sessionBytes: Buffer.byteLength(text) };
	}

	it("keeps using bridge/ when it is the only one, and dispatch/ otherwise", () => {
		assert.equal(helmPaths(home, {}).dispatchDir, join(home, "dispatch"), "a new home");
		oldLayout();
		assert.equal(helmPaths(home, {}).dispatchDir, join(home, "bridge"));
		assert.equal(helmPaths(home, {}).dispatchSessions, join(home, "bridge", "sessions"));
		mkdirSync(join(home, "dispatch"));
		assert.equal(helmPaths(home, {}).dispatchDir, join(home, "dispatch"), "dispatch/ wins once it exists");
	});

	it("reads the ledger's bridge rows as dispatch, without counting the session again", () => {
		oldLayout();
		const ledger = new UsageLedger(helmPaths(home, {}));
		assert.deepEqual(
			[...ledger.rows()].map((r) => [r.role, r.costUsd]),
			[["dispatch", 0.25]],
		);
		assert.equal(ledger.scan(), 1, "only the routing log is new");
		assert.equal([...ledger.rows()].filter((r) => r.role === "dispatch" && r.kind === "turn").length, 1);
	});

	it("restarts on the existing session: same file, same directory, old config keys, nothing moved", async () => {
		const { sessionFile, sessionBytes } = oldLayout();
		const listing = () => readdirSync(join(home, "bridge"), { recursive: true }).map(String).sort();
		const before = listing();
		const world = new FakePiWorld();
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [dispatchHostPlugin({ extensionPath: null })],
			logger: createMemoryLogger(),
			piChildFactory: world.factory,
		});
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "cli", client: { name: "test" } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		clients.push(client);
		await client.request("dispatch.open", {});
		const child = world.children[0] as FakePiChild;
		assert.equal(child.options.sessionFile, sessionFile, "the conversation carries on");
		assert.equal(child.options.cwd, join(home, "bridge"));
		assert.equal(child.options.model, undefined, "models.bridge unchanged since launch.json: no --model");
		assert.equal(child.options.env?.HELM_ROLE, "dispatch");
		assert.equal(child.options.env?.HELM_DISPATCH_HOSTED, "1");
		assert.equal(child.options.env?.PI_CACHE_RETENTION, "short", "pi.cacheRetention.bridge is read");
		assert.equal(existsSync(join(home, "dispatch")), false, "no second directory");
		assert.equal(readFileSync(sessionFile).byteLength, sessionBytes);
		assert.deepEqual(
			JSON.parse(readFileSync(join(home, "config.json"), "utf8")).models,
			{ bridge: "anthropic/claude-haiku-4-5" },
			"config.json is not rewritten",
		);
		await client.request("dispatch.stop", {});
		assert.deepEqual(listing(), before, "nothing in bridge/ was moved or added");
	});

	it("answers an app and a terminal Dispatch from before the rename", async () => {
		oldLayout();
		const world = new FakePiWorld();
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [dispatchHostPlugin({ extensionPath: null })],
			logger: createMemoryLogger(),
			piChildFactory: world.factory,
		});
		const socket = daemon.paths.socket;
		const hello = (role: string) => ({
			method: "hello",
			params: { role, protocolVersion: PROTOCOL_VERSION, client: { name: "old" } },
		});

		// The old app: role cli, bridge.* methods, bridge.event notifications.
		const app = await rawSession(socket, [
			hello("cli"),
			{ method: "bridge.subscribe", params: {} },
			{ method: "bridge.open", params: {} },
			{ method: "bridge.state", params: {} },
		]);
		assert.deepEqual(
			app.replies.map((r) => r.error?.message),
			[undefined, undefined, undefined, undefined],
		);
		assert.equal((app.replies[3]?.result as { state: { status: string } } | undefined)?.state.status, "ready");
		assert.ok(app.notes.includes(LEGACY_DISPATCH_EVENT_NOTIFICATION), "events arrive as bridge.event");
		assert.ok(!app.notes.includes("dispatch.event"));

		// The old terminal Dispatch: role bridge, allowed what dispatch is (routing.log), not what cli is.
		const terminal = await rawSession(socket, [
			hello("bridge"),
			{ method: "routing.recent", params: {} },
			{ method: "bridge.state", params: {} },
		]);
		assert.equal(terminal.replies[0]?.error, undefined);
		assert.equal(terminal.replies[1]?.error, undefined);
		assert.match(terminal.replies[2]?.error?.message ?? "", /dispatch connections may not call dispatch\.state/u);
		assert.equal(world.children.length, 1);
	});
});
