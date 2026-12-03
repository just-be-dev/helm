/**
 * The browser extension's native host: Chrome's framing, and the bridge to a real (test) helmd
 * on a FakePiWorld: listing and matching captains, reading the conversation, sending as the
 * user, and pushing events.
 */

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { encodeFrame, FrameDecoder, FrameTooLargeError } from "../../src/browser/framing.ts";
import { serveNativeHost, toConversation } from "../../src/browser/host.ts";
import { HelmClient } from "../../src/client/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

describe("native messaging framing", () => {
	it("prefixes the UTF-8 JSON with its byte length, little-endian", () => {
		const frame = encodeFrame({ a: "é" });
		assert.equal(frame.readUInt32LE(0), Buffer.byteLength('{"a":"é"}'));
		assert.equal(frame.subarray(4).toString("utf8"), '{"a":"é"}');
	});

	it("decodes frames split across chunks and several frames in one chunk", () => {
		const d = new FrameDecoder();
		const bytes = Buffer.concat([
			encodeFrame({ id: 1 }),
			encodeFrame({ id: 2, text: "x".repeat(300) }),
			encodeFrame([3]),
		]);
		const out: unknown[] = [];
		for (let i = 0; i < bytes.length; i += 7) out.push(...d.push(bytes.subarray(i, i + 7)));
		assert.deepEqual(out, [{ id: 1 }, { id: 2, text: "x".repeat(300) }, [3]]);
		assert.equal(d.pending, 0);
		// A header alone waits for its body.
		assert.deepEqual(d.push(encodeFrame({ id: 4 }).subarray(0, 3)), []);
		assert.equal(d.pending, 3);
	});

	it("refuses frames over the limits", () => {
		assert.throws(() => encodeFrame({ big: "x".repeat(2 * 1024 * 1024) }), FrameTooLargeError);
		const header = Buffer.alloc(4);
		header.writeUInt32LE(100);
		assert.throws(() => new FrameDecoder(10).push(header), FrameTooLargeError);
	});
});

describe("toConversation", () => {
	it("keeps user and assistant text, newest last, at most limit", () => {
		const items = [
			{ entryId: "1", timestamp: "t1", role: "user" as const, text: "hi" },
			{ entryId: "2", timestamp: "t2", role: "tool" as const, text: "ls output" },
			{ entryId: "3", timestamp: "t3", role: "assistant" as const, text: "  " },
			{ entryId: "4", timestamp: "t4", role: "assistant" as const, text: "done" },
			{ entryId: "5", timestamp: "t5", role: "user" as const, text: "thanks" },
		];
		assert.deepEqual(
			toConversation(items, 2).map((c) => [c.entryId, c.role, c.text]),
			[
				["4", "captain", "done"],
				["5", "user", "thanks"],
			],
		);
	});
});

/** A host on in-memory streams, with a helper to call it like the extension does. */
function startHost(h: Harness, findServer: (port: number) => Promise<{ port: number; cwd?: string }>) {
	const input = new PassThrough();
	const output = new PassThrough();
	const decoder = new FrameDecoder(1024 * 1024);
	const received: Array<Record<string, unknown>> = [];
	output.on("data", (chunk: Buffer) => {
		for (const m of decoder.push(chunk)) received.push(m as Record<string, unknown>);
	});
	const clients: HelmClient[] = [];
	const done = serveNativeHost(input, output, {
		connect: async () => {
			const c = await HelmClient.connect({
				socketPath: h.daemon.paths.socket,
				hello: { role: "cli", client: { name: "helm-browser" } },
				backoff: { initialMs: 20, maxMs: 100 },
			});
			clients.push(c);
			return c;
		},
		findServer,
		helmHome: h.home,
		worktreesDir: join(h.home, "worktrees"),
		version: "test",
	});
	let nextId = 1;
	return {
		received,
		async call(method: string, params?: unknown): Promise<Record<string, unknown>> {
			const id = nextId++;
			input.write(encodeFrame(params === undefined ? { id, method } : { id, method, params }));
			return waitFor(() => received.find((m) => m.id === id), 5000);
		},
		async close() {
			input.end();
			await done;
		},
		clients,
	};
}

describe("native host bridge to helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	let projectDir: string;

	beforeEach(async () => {
		({ home, cleanup } = tempHome());
		projectDir = join(home, "projects", "site");
		mkdirSync(join(projectDir, "web"), { recursive: true });
		h = await boot(home);
		await h.client.request("captain.create", { name: "Site", purpose: "the marketing site", projectDir });
		await h.client.request("captain.create", { name: "Other", purpose: "something else" });
		await h.client.request("digest.deployment", {
			captainId: "site",
			set: { url: "https://site.example.com", label: "prod" },
		});
	});
	afterEach(async () => {
		await h.close();
		cleanup();
	});

	it("lists, matches, sends as the user, and pushes the reply", async () => {
		const host = startHost(h, async (port) => ({ port, cwd: join(projectDir, "web") }));
		try {
			const hello = await host.call("hello");
			assert.deepEqual(hello.result, { version: "test", helmHome: home, connected: true });

			const captains = (await host.call("captains")).result as {
				captains: Array<{ id: string; deployments: unknown[] }>;
			};
			assert.deepEqual(captains.captains.map((c) => c.id).sort(), ["other", "site"]);

			const deployed = (await host.call("match", { url: "https://www.site.example.com/pricing" })).result as {
				captainId?: string;
				reason?: string;
			};
			assert.equal(deployed.captainId, "site");
			assert.equal(deployed.reason, "deployment");

			const local = (await host.call("match", { url: "http://localhost:5173/" })).result as {
				captainId?: string;
				reason?: string;
				localPort?: number;
				serverCwd?: string;
			};
			assert.equal(local.captainId, "site");
			assert.equal(local.reason, "projectDir");
			assert.equal(local.localPort, 5173);
			assert.equal(local.serverCwd, join(projectDir, "web"));

			const unknown = (await host.call("match", { url: "https://elsewhere.dev/" })).result as { captainId?: string };
			assert.equal(unknown.captainId, undefined);

			assert.deepEqual((await host.call("subscribe")).result, { subscribed: true });
			const sent = (await host.call("send", { captainId: "site", text: "make the button blue", messageId: "m1" }))
				.result as { messageId: string; delivery: string };
			assert.equal(sent.messageId, "m1");

			const reply = await waitFor(() =>
				host.received.find(
					(m) =>
						m.push === "event" &&
						(m.event as { type: string; inReplyTo?: string }).type === "captain.reply" &&
						(m.event as { inReplyTo?: string }).inReplyTo === "m1",
				),
			);
			assert.match((reply.event as { text: string }).text, /make the button blue/);
			const message = host.received.find(
				(m) => m.push === "event" && (m.event as { type: string }).type === "captain.message",
			);
			assert.ok(message);
			assert.equal((message.event as { source?: string }).source, "user");

			const again = (await host.call("send", { captainId: "site", text: "make the button blue", messageId: "m1" }))
				.result as { duplicate?: boolean };
			assert.equal(again.duplicate, true);

			const captain = (await host.call("captain", { captainId: "site" })).result as {
				captain: { id: string; deployments: Array<{ url: string }> };
				needsYou: unknown[];
				conversation: unknown[];
			};
			assert.equal(captain.captain.id, "site");
			assert.equal(captain.captain.deployments[0]?.url, "https://site.example.com");
			assert.deepEqual(captain.needsYou, []);
		} finally {
			await host.close();
		}
	});

	it("answers errors by id and ignores malformed requests", async () => {
		const host = startHost(h, async (port) => ({ port }));
		try {
			const bad = await host.call("send", { captainId: "site" });
			assert.equal((bad.error as { code: number }).code, -32602);
			const missing = await host.call("captain", { captainId: "nope" });
			assert.ok(missing.error);
			const unknownMethod = await host.call("thread.stop", { threadId: "x" });
			assert.match((unknownMethod.error as { message: string }).message, /unknown method/);
		} finally {
			await host.close();
		}
		// The host closed its helmd connection when the input ended.
		assert.ok(host.clients.every((c) => c.status === "closed"));
	});
});
