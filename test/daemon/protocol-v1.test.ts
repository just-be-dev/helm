/**
 * Protocol v1 (names from before the captains → agents rename) through the adapter in
 * src/protocol/legacy.ts: a client built before the rename (the installed app, a Pi child of an
 * older helmd's extension) keeps working against a v2 helmd.
 */

import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PROTOCOL_VERSION } from "../../src/protocol/index.ts";
import { downgradeToV1, upgradeV1, V1_PROTOCOL_VERSION } from "../../src/protocol/legacy.ts";
import { agentThreadId } from "../../src/store/store.ts";
import { tempHome } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

type Reply = { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } };

/** Send requests on one connection and collect a reply for each (in id order). */
function raw(socketPath: string, requests: Array<[string, unknown]>): Promise<Reply[]> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		const got: Reply[] = [];
		let buf = "";
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`timed out: ${JSON.stringify(got)}`));
		}, 5000);
		let next = 0;
		const sendNext = () => {
			const [method, params] = requests[next] as [string, unknown];
			next++;
			socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: next, method, params })}\n`);
		};
		socket.on("data", (d) => {
			buf += d.toString();
			for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
				const msg = JSON.parse(buf.slice(0, nl)) as Reply & { method?: string };
				buf = buf.slice(nl + 1);
				if (msg.method) continue; // a notification
				got.push(msg);
				if (got.length === requests.length) {
					clearTimeout(timer);
					socket.end();
					resolve(got);
				} else sendNext();
			}
		});
		socket.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		socket.on("connect", sendNext);
	});
}

describe("protocol v1 adapter", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-v1-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("serves a v1 cli client with the old method names, keys and own-thread ids", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { id: "board", name: "Board", purpose: "boards" });
		const [hello, list, get] = await raw(h.daemon.paths.socket, [
			["hello", { role: "cli", protocolVersion: V1_PROTOCOL_VERSION, client: { name: "helm-app" } }],
			["captain.list", {}],
			["captain.get", { captainId: "board" }],
		]);
		assert.equal(hello?.result?.protocolVersion, V1_PROTOCOL_VERSION);
		const captains = list?.result?.captains as Array<Record<string, Record<string, unknown>>>;
		assert.equal(captains.length, 1);
		const info = captains[0] as Record<string, Record<string, unknown>>;
		assert.equal(info.captain?.id, "board");
		assert.equal(info.thread?.id, "board-captain");
		assert.equal(info.thread?.captainId, "board");
		assert.equal(info.thread?.role, "captain");
		assert.ok(info.crew, "thread counts under their old key");
		assert.equal(info.threadCounts, undefined);
		const got = get?.result as Record<string, Record<string, unknown>> | undefined;
		assert.equal(got?.captain?.id, "board");
		assert.ok(Array.isArray(got?.crewThreads));
	});

	it("accepts a v1 agent child (role captain, old own-thread id)", async () => {
		h = await boot(home);
		await h.client.request("agent.create", { id: "board", name: "Board", purpose: "boards" });
		const token = h.ctx.tokens.issue(agentThreadId("board"));
		const [hello, self] = await raw(h.daemon.paths.socket, [
			["hello", { role: "captain", protocolVersion: V1_PROTOCOL_VERSION, threadId: "board-captain", token }],
			["captain.get", {}],
		]);
		assert.equal(hello?.error, undefined, JSON.stringify(hello?.error));
		assert.equal(hello?.result?.role, "captain");
		const s = hello?.result?.self as Record<string, Record<string, unknown>>;
		assert.equal(s.thread?.id, "board-captain");
		assert.equal(s.captain?.id, "board");
		assert.equal(self?.error, undefined, JSON.stringify(self?.error));
	});

	it("still refuses unknown protocol versions", async () => {
		h = await boot(home);
		const [hello] = await raw(h.daemon.paths.socket, [
			["hello", { role: "cli", protocolVersion: PROTOCOL_VERSION + 1 }],
		]);
		assert.ok(hello?.error);
	});

	it("round-trips values between v1 and v2", () => {
		const agents = { has: (id: string) => id === "board" };
		const v2 = {
			type: "agent.changed",
			agentId: "board",
			threadCounts: { open: 1 },
			thread: { id: "board-agent", role: "agent", agentId: "board" },
			task: { createdBy: "agent", text: "the agent board-agent" },
			byThread: { "board-agent": 1 },
		};
		const v1 = downgradeToV1(v2, agents);
		assert.deepEqual(v1, {
			type: "captain.changed",
			captainId: "board",
			crew: { open: 1 },
			thread: { id: "board-captain", role: "captain", captainId: "board" },
			task: { createdBy: "captain", text: "the agent board-agent" },
			byThread: { "board-captain": 1 },
		});
		const { crew, ...rest } = v1;
		assert.deepEqual(upgradeV1({ ...rest, threadCounts: crew }, agents), v2);
		assert.equal(upgradeV1(v2, agents), v2, "unchanged values keep their identity");
	});
});
