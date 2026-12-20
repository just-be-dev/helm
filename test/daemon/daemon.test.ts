import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { daemonEntryPath, ensureDaemon } from "../../src/client/ensure-daemon.ts";
import { HelmClient } from "../../src/client/index.ts";
import {
	createMemoryLogger,
	DaemonAlreadyRunningError,
	type DaemonPlugin,
	type RunningDaemon,
	readPid,
	startDaemon,
} from "../../src/daemon/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError, type HelmEvent, PROTOCOL_VERSION, type Thread } from "../../src/protocol/index.ts";
import { agentThreadId, emptyUsage, HelmStore, helmPaths } from "../../src/store/index.ts";
import { sleep, tempHome, testEnv, waitFor } from "../helpers.ts";

async function start(home: string, plugins: DaemonPlugin[] = []): Promise<RunningDaemon> {
	return startDaemon({
		home,
		env: testEnv(home),
		plugins,
		logger: createMemoryLogger(),
		piChildFactory: new FakePiWorld().factory,
	});
}

async function connect(daemon: RunningDaemon, role: "dispatch" | "cli" = "dispatch"): Promise<HelmClient> {
	return HelmClient.connect({
		socketPath: daemon.paths.socket,
		hello: { role },
		backoff: { initialMs: 20, maxMs: 100 },
	});
}

/** Send raw lines and collect responses (for protocol-level checks). */
function raw(socketPath: string, lines: unknown[], expect: number): Promise<Array<Record<string, unknown>>> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		const got: Array<Record<string, unknown>> = [];
		let buf = "";
		socket.on("data", (d) => {
			buf += d.toString();
			let nl = buf.indexOf("\n");
			while (nl !== -1) {
				got.push(JSON.parse(buf.slice(0, nl)));
				buf = buf.slice(nl + 1);
				nl = buf.indexOf("\n");
			}
			if (got.length >= expect) {
				socket.end();
				resolve(got);
			}
		});
		socket.on("error", reject);
		socket.on("connect", () => {
			for (const line of lines) socket.write(typeof line === "string" ? `${line}\n` : `${JSON.stringify(line)}\n`);
		});
	});
}

describe("helmd skeleton", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let openClient: HelmClient | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helmd-"));
	});
	afterEach(async () => {
		await openClient?.close();
		openClient = undefined;
		await daemon?.shutdown("test end");
		daemon = undefined;
		cleanup();
	});

	it("listens with mode 0600, writes a pid file, and answers hello and status", async () => {
		daemon = await start(home);
		const paths = daemon.paths;
		assert.equal(statSync(paths.socket).mode & 0o777, 0o600);
		assert.equal(readPid(paths.pid), process.pid);
		const client = await connect(daemon);
		assert.equal(client.hello.daemon.pid, process.pid);
		assert.equal(client.hello.protocolVersion, PROTOCOL_VERSION);
		const status = await client.request("status", {});
		assert.equal(status.counts.agents, 0);
		assert.equal(status.headSeq, 1); // daemon.started
		const config = await client.request("config.get", {});
		assert.equal(config.config.limits.maxRunningThreads, 6);
		await client.close();
	});

	it("starts and answers under a HELM_HOME too long for a socket path", async () => {
		const deep = join(home, "pi-dirs", "467deb164048550f", "agents", "a".repeat(60));
		mkdirSync(deep, { recursive: true });
		assert.ok(Buffer.byteLength(join(deep, "run", "helm.sock")) > 104);
		daemon = await start(deep);
		assert.ok(Buffer.byteLength(daemon.paths.socket) <= 103, daemon.paths.socket);
		assert.equal(statSync(dirname(daemon.paths.socket)).mode & 0o777, 0o700);
		const client = await connect(daemon);
		assert.equal(client.hello.daemon.pid, process.pid);
		await client.close();
		await daemon.shutdown("test end");
		daemon = undefined;
		assert.equal(existsSync(helmPaths(deep, testEnv(deep)).socket), false, "the socket is removed on shutdown");
	});

	it("rejects requests before hello, bad versions, unknown methods, and forbidden roles", async () => {
		daemon = await start(home);
		const replies = await raw(
			daemon.paths.socket,
			[
				"{nope",
				{ jsonrpc: "2.0", id: 1, method: "status", params: {} },
				{ jsonrpc: "2.0", id: 2, method: "hello", params: { role: "dispatch", protocolVersion: 999 } },
				{
					jsonrpc: "2.0",
					id: 3,
					method: "hello",
					params: { role: "thread", protocolVersion: PROTOCOL_VERSION, threadId: "x", token: "y" },
				},
			],
			4,
		);
		const byId = (id: unknown) => replies.find((r) => r.id === id) as { error: { code: number } };
		assert.equal((replies.find((r) => r.id === null) as { error: { code: number } }).error.code, ErrorCode.ParseError);
		assert.equal(byId(1).error.code, ErrorCode.Unauthorized);
		assert.equal(byId(2).error.code, ErrorCode.VersionMismatch);
		assert.equal(byId(3).error.code, ErrorCode.Unauthorized);

		const cli = await connect(daemon, "cli");
		await assert.rejects(cli.request("routing.log" as "status", {}), (e: HelmError) => e.code === ErrorCode.Forbidden);
		await assert.rejects(
			cli.request("agent.create", { name: "x", purpose: "y" }),
			(e: HelmError) => e.code === ErrorCode.NotImplemented,
		);
		await cli.close();
	});

	it("authenticates agent and thread children by token and returns self", async () => {
		const plugin: DaemonPlugin = (ctx) => {
			const m = { provider: "anthropic", id: "claude-haiku-4-5" };
			const now = new Date().toISOString();
			ctx.store.createAgent({
				id: "board",
				name: "Board",
				purpose: "p",
				model: m,
				threadModels: { coding: m, simple: m, trivial: m },
				threadId: agentThreadId("board"),
				state: "active",
				createdAt: now,
				updatedAt: now,
			});
			const thread: Thread = {
				id: "board-1",
				agentId: "board",
				role: "thread",
				name: "t",
				cwd: "/",
				model: m,
				thinking: "low",
				sessionFile: ctx.store.sessionFileFor("board", "board-1"),
				state: "idle",
				usage: emptyUsage(),
				createdAt: now,
				updatedAt: now,
			};
			ctx.store.saveThread(thread);
			ctx.tokens.issue("board-1");
			return undefined;
		};
		daemon = await start(home, [plugin]);
		const token = daemon.ctx.tokens.issue("board-1");
		const workThread = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "thread", threadId: "board-1", token },
		});
		assert.equal(workThread.hello.self?.agent.id, "board");
		assert.match(workThread.hello.self?.drivePath ?? "", /agents\/board\/drive$/);
		await assert.rejects(
			workThread.request("thread.start", { name: "x", task: "y" }),
			(e: HelmError) => e.code === ErrorCode.Forbidden,
		);
		await workThread.close();
		await assert.rejects(
			HelmClient.connect({
				socketPath: daemon.paths.socket,
				hello: { role: "agent", threadId: "board-1", token },
				reconnect: false,
			}),
			/has role thread, not agent/,
		);
		await assert.rejects(
			HelmClient.connect({
				socketPath: daemon.paths.socket,
				hello: { role: "thread", threadId: "board-1", token: "wrong" },
				reconnect: false,
			}),
			(e: HelmError) => e.code === ErrorCode.Unauthorized,
		);
	});

	it("lets a plugin replace stub handlers and publishes events to subscribers with replay", async () => {
		const plugin: DaemonPlugin = (ctx) => {
			ctx.handlers.register("agent.list", () => ({ agents: [] }));
			return undefined;
		};
		daemon = await start(home, [plugin]);
		const ctx = daemon.ctx;
		assert.equal(ctx.handlers.isStub("agent.list"), false);
		assert.throws(() => ctx.handlers.register("agent.list", () => ({ agents: [] })), /already registered/);
		ctx.handlers.register("agent.list", () => ({ agents: [] }), { replace: true });

		for (let i = 0; i < 3; i++) ctx.publish({ type: "daemon.stopping", reason: `old${i}` }); // seq 2..4
		const client = await connect(daemon);
		openClient = client;
		assert.deepEqual(await client.request("agent.list", {}), { agents: [] });

		const seen: HelmEvent[] = [];
		const sub = await client.subscribe({ sinceSeq: 2 }, (e) => seen.push(e));
		ctx.publish({ type: "daemon.stopping", reason: "live" }); // seq 5
		await waitFor(() => seen.length === 3);
		assert.deepEqual(
			seen.map((e) => e.seq),
			[3, 4, 5],
		);

		const filtered: HelmEvent[] = [];
		await client.subscribe({ types: ["agent.changed"] }, (e) => filtered.push(e));
		ctx.publish({ type: "daemon.stopping", reason: "ignored" });
		// Both subscriptions share the connection, so once the unfiltered one has seq 6 the
		// filtered one would have it too.
		await waitFor(() => seen.length === 4);
		assert.equal(filtered.length, 0);
		await sub.close();
		ctx.publish({ type: "daemon.stopping", reason: "after close" });
		await sleep(30);
		assert.equal(seen.length, 4);
		await client.close();
	});

	it("refuses to start twice and takes over a stale pid file", async () => {
		daemon = await start(home);
		await assert.rejects(start(home), DaemonAlreadyRunningError);
		await daemon.shutdown("restart");
		daemon = undefined;
		const paths = helmPaths(home, testEnv(home));
		assert.equal(existsSync(paths.socket), false);
		assert.equal(existsSync(paths.pid), false);

		// A pid file left by a dead process does not block startup.
		const { writeFileSync } = await import("node:fs");
		writeFileSync(paths.pid, "999999\n");
		daemon = await start(home);
		assert.equal(readPid(paths.pid), process.pid);
	});

	it("shuts down on the shutdown method, runs plugin disposers, and logs daemon.stopping", async () => {
		let disposed = false;
		daemon = await start(home, [
			() => () => {
				disposed = true;
			},
		]);
		const client = await connect(daemon, "cli");
		assert.deepEqual(await client.request("shutdown", {}), { ok: true });
		await daemon.closed;
		daemon = undefined;
		assert.equal(disposed, true);
		const lines = readFileSync(helmPaths(home, testEnv(home)).events, "utf8")
			.trim()
			.split("\n");
		assert.equal(JSON.parse(lines.at(-1)!).type, "daemon.stopping");
		await client.close();
	});

	it("passes shutdown { force } to plugin disposers", async () => {
		const seen: unknown[] = [];
		daemon = await start(home, [() => (options) => void seen.push(options)]);
		const client = await connect(daemon, "cli");
		assert.deepEqual(await client.request("shutdown", { force: true }), { ok: true });
		await daemon.closed;
		daemon = undefined;
		assert.deepEqual(seen, [{ force: true }]);
		await client.close();
	});

	it("marks running threads interrupted on start and reports them in daemon.started", async () => {
		// State left behind by a helmd that died while c-1 was running.
		{
			const store = new HelmStore(helmPaths(home, testEnv(home)));
			{
				const m = { provider: "a", id: "b" };
				const now = new Date().toISOString();
				store.createAgent({
					id: "c",
					name: "C",
					purpose: "p",
					model: m,
					threadModels: { coding: m, simple: m, trivial: m },
					threadId: "c-agent",
					state: "active",
					createdAt: now,
					updatedAt: now,
				});
				store.saveThread({
					id: "c-1",
					agentId: "c",
					role: "thread",
					name: "t",
					cwd: "/",
					model: m,
					thinking: "low",
					sessionFile: "/x",
					state: "running",
					usage: emptyUsage(),
					createdAt: now,
					updatedAt: now,
				});
			}
		}
		let seenByPlugin: string[] = [];
		daemon = await start(home, [
			(ctx) => {
				// A plugin runs before recovery, so it can react to the interrupted threads.
				ctx.onEvent((e) => {
					if (e.type === "daemon.started") seenByPlugin = e.interrupted;
				});
				return undefined;
			},
		]);
		assert.deepEqual(seenByPlugin, ["c-1"]);
		const events = daemon.ctx.events.readSince(0);
		const started = events.filter((e) => e.type === "daemon.started").at(-1);
		assert.deepEqual(started?.type === "daemon.started" ? started.interrupted : undefined, ["c-1"]);
		assert.ok(events.some((e) => e.type === "thread.state" && e.threadId === "c-1" && e.state === "interrupted"));
		assert.equal(daemon.ctx.store.getThread("c-1")?.state, "interrupted");
	});
});

describe("HelmClient reconnect", () => {
	it("reconnects after helmd restarts and resumes the subscription from the last seq", async () => {
		const { home, cleanup } = tempHome("helmc-");
		let daemon: RunningDaemon | undefined = await start(home);
		let client: HelmClient | undefined;
		try {
			client = await connect(daemon);
			const seen: number[] = [];
			const statuses: string[] = [];
			client.onStatus((s) => statuses.push(s));
			await client.subscribe({ sinceSeq: 0 }, (e) => seen.push(e.seq));
			daemon.ctx.publish({ type: "daemon.stopping", reason: "a" }); // 2
			await waitFor(() => seen.length === 2);

			await daemon.shutdown("restart"); // 3: daemon.stopping (delivered or replayed)
			daemon = await start(home); // 4: daemon.started
			daemon.ctx.publish({ type: "daemon.stopping", reason: "b" }); // 5
			await waitFor(() => seen.length === 5, 5000);
			assert.deepEqual(seen, [1, 2, 3, 4, 5]);
			assert.ok(statuses.includes("reconnecting") && statuses.at(-1) === "connected");
			const status = await client.request("status", {});
			assert.equal(status.headSeq, 5);
			await client.close();
			await assert.rejects(client.request("status", {}), (e: HelmError) => e.code === ErrorCode.Unavailable);
		} finally {
			await client?.close();
			await daemon?.shutdown("end");
			cleanup();
		}
	});
});

describe("ensureDaemon", () => {
	it("starts helmd detached under Node, is idempotent, and a second helmd exits with code 3", async () => {
		const { home, cleanup } = tempHome("helme-");
		const env = testEnv(home);
		try {
			const first = await ensureDaemon({ home, env });
			assert.equal(first.started, true);
			const again = await ensureDaemon({ home, env });
			assert.equal(again.started, false);

			const client = await HelmClient.connect({ socketPath: first.socket, hello: { role: "cli" } });
			const status = await client.request("status", {});
			assert.notEqual(status.daemon.pid, process.pid);
			assert.equal(status.daemon.home, home);

			const second = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", daemonEntryPath()], {
				env,
				stdio: "pipe",
			});
			const code = await new Promise<number | null>((resolve) => second.once("exit", resolve));
			assert.equal(code, 3);

			const pid = status.daemon.pid;
			await client.request("shutdown", {});
			await client.close();
			await waitFor(() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch {
					return true;
				}
			}, 5000);
			assert.equal(existsSync(first.socket), false);
		} finally {
			cleanup();
		}
	});

	it("does not start a second helmd when the socket probe times out (a busy helmd or event loop)", async () => {
		// The leak behind a blank app after a reload: a CLI test ran helmd in-process, ensureDaemon's
		// probe of its socket timed out under load, and it spawned a real, detached helmd that came
		// up on the temp home once the test had removed it. That helmd followed live reload and
		// relaunched Helm.app with its own HELM_HOME: Agents 0, and a Dispatch whose pi was gone.
		const { home, cleanup } = tempHome("helmt-");
		const marker = join(home, "spawned");
		const fakeNode = join(home, "fake-node");
		writeFileSync(fakeNode, `#!/bin/sh\ntouch "${marker}"\nsleep 5\n`, { mode: 0o755 });
		const env = testEnv(home);
		try {
			// A slow answer, then a connect: no spawn.
			const probes: number[] = [];
			const result = await ensureDaemon({
				home,
				env,
				node: fakeNode,
				probe: async (_socket, timeoutMs) => (probes.push(timeoutMs) === 1 ? "timeout" : "alive"),
			});
			assert.equal(result.started, false);
			assert.deepEqual(probes, [1000, 2000], "it probes again, longer");
			// Never an answer: an error, still no spawn.
			await assert.rejects(
				ensureDaemon({ home, env, node: fakeNode, probe: async () => "timeout" }),
				/accepts no connection in time; not starting a second helmd/,
			);
			await sleep(200);
			assert.equal(existsSync(marker), false, "no second helmd was spawned");
			// Nothing listens: it does start one.
			await assert.rejects(ensureDaemon({ home, env, node: fakeNode, timeoutMs: 300, probe: async () => "dead" }));
			await waitFor(() => existsSync(marker), 3000);
		} finally {
			cleanup();
		}
	});
});

describe("review fixes", () => {
	it("routing.log and routing.recent work in the skeleton; thread cannot use them", async () => {
		const { home, cleanup } = tempHome("helmr-");
		const daemon = await start(home);
		const dispatch = await connect(daemon, "dispatch");
		const cli = await connect(daemon, "cli");
		try {
			const { record } = await dispatch.request("routing.log", {
				record: {
					messageId: "m1",
					text: "fix the flake",
					step: "classifier",
					target: "board",
					scores: { board: 0.93 },
				},
			});
			assert.equal(record.kind, "decision");
			assert.ok(record.time);
			await assert.rejects(cli.request("routing.log", { record }), (e: HelmError) => e.code === ErrorCode.Forbidden);
			const { records } = await cli.request("routing.recent", { limit: 5 });
			assert.equal(records.length, 1);
			assert.equal(records[0]?.kind === "decision" ? records[0].target : undefined, "board");
		} finally {
			await dispatch.close();
			await cli.close();
			await daemon.shutdown("end");
			cleanup();
		}
	});

	it("limits a child's event subscription to its own agent", async () => {
		const { home, cleanup } = tempHome("helms-");
		const m = { provider: "a", id: "b" };
		const now = new Date().toISOString();
		const daemon = await start(home, [
			(ctx) => {
				for (const id of ["board", "warp"]) {
					ctx.store.createAgent({
						id,
						name: id,
						purpose: "p",
						model: m,
						threadModels: { coding: m, simple: m, trivial: m },
						threadId: agentThreadId(id),
						state: "active",
						createdAt: now,
						updatedAt: now,
					});
				}
				ctx.store.saveThread({
					id: "board-1",
					agentId: "board",
					role: "thread",
					name: "t",
					cwd: "/",
					model: m,
					thinking: "low",
					sessionFile: "/x",
					state: "idle",
					usage: emptyUsage(),
					createdAt: now,
					updatedAt: now,
				});
				return undefined;
			},
		]);
		const token = daemon.ctx.tokens.issue("board-1");
		const workThread = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "thread", threadId: "board-1", token },
		});
		try {
			const seen: HelmEvent[] = [];
			await workThread.subscribe({ agentId: "warp" }, (e) => seen.push(e));
			for (const agentId of ["warp", "board"]) {
				daemon.ctx.publish({
					type: "digest.changed",
					agentId,
					digest: daemon.ctx.store.getDigest(agentId),
					needsYouChanged: false,
				});
			}
			await waitFor(() => seen.length === 1);
			await sleep(30);
			assert.deepEqual(
				seen.map((e) => e.agentId),
				["board"],
			);
		} finally {
			await workThread.close();
			await daemon.shutdown("end");
			cleanup();
		}
	});

	it("does not keep reconnecting after the first hello is rejected", async () => {
		const { home, cleanup } = tempHome("helmh-");
		const { createServer } = await import("node:net");
		let connections = 0;
		const socketPath = `${home}/fake.sock`;
		const server = createServer((socket) => {
			connections++;
			socket.on("data", (d) => {
				const req = JSON.parse(d.toString().trim()) as { id: number };
				socket.write(
					`${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: ErrorCode.Unauthorized, message: "no" } })}\n`,
				);
				socket.end();
			});
		});
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		try {
			await assert.rejects(
				HelmClient.connect({ socketPath, hello: { role: "cli" }, backoff: { initialMs: 10, maxMs: 20 } }),
				(e: HelmError) => e.code === ErrorCode.Unauthorized,
			);
			await sleep(300);
			assert.equal(connections, 1);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			cleanup();
		}
	});
});
