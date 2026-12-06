/**
 * The browser extension's native host: Chrome's framing, and the bridge to a real (test) helmd
 * on a FakePiWorld: matching captains (the routing hint), sending to Dispatch as the user, reading
 * the browser's exchanges from the Dispatch transcript, and pushing replies.
 */

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it } from "node:test";
import { browserConversation } from "../../src/browser/conversation.ts";
import { encodeFrame, FrameDecoder, FrameTooLargeError } from "../../src/browser/framing.ts";
import { serveNativeHost } from "../../src/browser/host.ts";
import type { ConversationItem } from "../../src/browser/messages.ts";
import { HelmClient } from "../../src/client/index.ts";
import { dispatchHostPlugin } from "../../src/daemon/dispatch-host/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { DispatchItem } from "../../src/protocol/dispatch.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";
import { type FakeDispatch, fakeDispatch } from "./fake-dispatch.ts";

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

describe("browserConversation", () => {
	const block = "[browser] Sent from the Helm browser extension, about this page:\n- URL: https://a.dev/";
	const item = (entryId: string, role: DispatchItem["role"], text: string, extra: Partial<DispatchItem> = {}) =>
		({ entryId, timestamp: `t${entryId}`, role, text, ...extra }) as DispatchItem;
	const shape = (items: ConversationItem[]) => items.map((c) => [c.entryId, c.role, c.to ?? c.from ?? ""]);

	it("keeps browser messages, where they went, and their replies; nothing else", () => {
		const items: DispatchItem[] = [
			item("1", "user", "unrelated typed in the app"),
			item("2", "assistant", "an answer to it"),
			// Routed by the classifier: the helm-routed item is the message.
			item("3", "helm", "→ Site", {
				customType: "helm-routed",
				details: { messageId: "m1", text: `fix it\n\n${block}`, captainId: "site", captainName: "Site" },
			}),
			item("4", "helm", "Other: no", { customType: "helm-reply", details: { text: "no", inReplyTo: "mX" } }),
			item("5", "helm", "Site: done", {
				customType: "helm-reply",
				details: { captainId: "site", captainName: "Site", text: "done", inReplyTo: "m1" },
			}),
			// Escalated: the user's message, Dispatch's reply, then the model routes it.
			item("6", "user", `where is this?\n\n${block}`),
			item("7", "assistant", "Looks like the docs."),
			item("8", "helm", "→ Docs", {
				customType: "helm-routed",
				details: { messageId: "m2", captainId: "docs", captainName: "Docs", step: "escalation" },
			}),
			item("9", "user", "back to unrelated"),
			item("10", "assistant", "sure"),
		];
		const out = browserConversation(items);
		assert.deepEqual(shape(out), [
			["3", "user", ["Site"]],
			["5", "captain", "Site"],
			["6", "user", ["Docs"]],
			["7", "dispatch", ""],
		]);
		assert.equal(out[0]?.messageId, "m1");
		assert.equal(out[1]?.text, "done");
		assert.deepEqual(shape(browserConversation(items, 2)), [
			["6", "user", ["Docs"]],
			["7", "dispatch", ""],
		]);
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

/** Poll the host's `conversation` until it has `count` items. */
async function conversationOf(host: ReturnType<typeof startHost>, count: number): Promise<ConversationItem[]> {
	const deadline = Date.now() + 5000;
	for (;;) {
		const r = (await host.call("conversation", {})).result as { items: ConversationItem[] };
		if (r.items.length === count || Date.now() > deadline) return r.items;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

describe("native host bridge to helmd", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	let projectDir: string;
	let dispatch: FakeDispatch;

	beforeEach(async () => {
		({ home, cleanup } = tempHome());
		projectDir = join(home, "projects", "site");
		mkdirSync(join(projectDir, "web"), { recursive: true });
		const world = new FakePiWorld();
		h = await boot(home, { world, clientRole: "cli", plugins: [dispatchHostPlugin({ extensionPath: null })] });
		dispatch = fakeDispatch(h.client);
		world.respond = (input) => dispatch.respond(input);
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

	it("matches as a hint, sends to Dispatch as the user, shows the exchange, and pushes the reply", async () => {
		const host = startHost(h, async (port) => ({ port, cwd: join(projectDir, "web") }));
		try {
			const hello = await host.call("hello");
			assert.deepEqual(hello.result, { version: "test", helmHome: home, connected: true });

			type Match = { captainId?: string; reason?: string; localPort?: number; serverCwd?: string; hints: unknown[] };
			const deployed = (await host.call("match", { url: "https://www.site.example.com/pricing" })).result as Match;
			assert.equal(deployed.captainId, "site");
			assert.equal(deployed.reason, "deployment");
			assert.deepEqual(deployed.hints, [
				{ captainId: "site", name: "Site", why: "deployment URL https://site.example.com (prod)", projectDir },
			]);

			const local = (await host.call("match", { url: "http://localhost:5173/" })).result as Match;
			assert.equal(local.captainId, "site");
			assert.equal(local.reason, "projectDir");
			assert.equal(local.localPort, 5173);
			assert.equal(local.serverCwd, join(projectDir, "web"));
			assert.deepEqual(local.hints, [
				{ captainId: "site", name: "Site", why: `dev server cwd ${join(projectDir, "web")} (port 5173)`, projectDir },
			]);

			const unknown = (await host.call("match", { url: "https://elsewhere.dev/" })).result as Match;
			assert.equal(unknown.captainId, undefined);
			assert.deepEqual(unknown.hints, []);

			type Mentions = {
				query?: string;
				rows: Array<{ handle: string }>;
				address?: { kind: string; captainId?: string };
			};
			const all = (await host.call("mentions", { text: "@" })).result as Mentions;
			assert.equal(all.query, "");
			assert.deepEqual(all.rows.map((r) => r.handle).sort(), ["other", "site"]);
			const typed = (await host.call("mentions", { text: "@si fix", cursor: 3 })).result as Mentions;
			assert.equal(typed.rows[0]?.handle, "site");
			const addressed = (await host.call("mentions", { text: "@site fix" })).result as Mentions;
			assert.equal(addressed.query, undefined);
			assert.deepEqual(addressed.address, { kind: "match", captainId: "site", name: "Site" });

			assert.deepEqual((await host.call("subscribe")).result, { subscribed: true });
			const text = [
				"make the button blue",
				"",
				"[browser] Sent from the Helm browser extension, about this page:",
				"- URL: http://localhost:5173/",
				`- Matched captain (hint): Site [site], by dev server cwd ${join(projectDir, "web")} (port 5173)`,
			].join("\n");
			const sentFrame = await host.call("send", { text });
			assert.equal(sentFrame.error, undefined, JSON.stringify(sentFrame.error));
			const sent = sentFrame.result as { disposition: string };
			assert.equal(sent.disposition, "started");

			// Dispatch got it word for word, as the user's message, and its router sent it to the hint.
			await waitFor(() => dispatch.routed.length === 1);
			assert.equal(dispatch.routed[0]?.text, text);
			assert.equal(dispatch.routed[0]?.captainId, "site");
			const messageId = dispatch.routed[0]?.messageId;

			const reply = await waitFor(() =>
				host.received.find(
					(m) =>
						m.push === "event" &&
						(m.event as { type: string }).type === "captain.reply" &&
						(m.event as { inReplyTo?: string }).inReplyTo === messageId,
				),
			);
			assert.match((reply.event as { text: string }).text, /make the button blue/);

			const conversation = await conversationOf(host, 2);
			assert.equal(conversation[0]?.role, "user");
			assert.equal(conversation[0]?.text, text);
			assert.deepEqual(conversation[0]?.to, ["Site"]);
			assert.equal(conversation[1]?.role, "captain");
			assert.equal(conversation[1]?.from, "Site");
			assert.match(conversation[1]?.text ?? "", /^ok: make the button blue/);

			// No match: Dispatch answers itself, and the panel shows that reply.
			const bare =
				"what is this?\n\n[browser] Sent from the Helm browser extension, about this page:\n- URL: https://elsewhere.dev/";
			await host.call("send", { text: bare });
			const after = await conversationOf(host, 4);
			assert.deepEqual(
				after.slice(2).map((c) => [c.role, c.to]),
				[
					["user", undefined],
					["dispatch", undefined],
				],
			);
		} finally {
			await host.close();
		}
	});

	it("answers errors by id and ignores malformed requests", async () => {
		const host = startHost(h, async (port) => ({ port }));
		try {
			const bad = await host.call("send", { captainId: "site" });
			assert.equal((bad.error as { code: number }).code, -32602);
			const empty = await host.call("send", { text: "  " });
			assert.ok(empty.error);
			const unknownMethod = await host.call("thread.stop", { threadId: "x" });
			assert.match((unknownMethod.error as { message: string }).message, /unknown method/);
		} finally {
			await host.close();
		}
		// The host closed its helmd connection when the input ended.
		assert.ok(host.clients.every((c) => c.status === "closed"));
	});
});
