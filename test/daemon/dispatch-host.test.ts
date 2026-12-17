/**
 * The Dispatch host (WP10): helmd runs Dispatch as a Pi child for the Helm app.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { dispatchHostPlugin, readDispatchTranscript } from "../../src/daemon/dispatch-host/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { HELM_MESSAGE } from "../../src/extension/shared/messages.ts";
import { type FakePiChild, FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	DISPATCH_EVENT_NOTIFICATION,
	DISPATCH_ITEM_TYPES,
	type DispatchEvent,
	type DispatchEventNotificationParams,
	ErrorCode,
	type HelmError,
	imageId,
} from "../../src/protocol/index.ts";
import { b64, png } from "../fixtures/images.ts";
import { deferred, sleep, tempHome, testEnv, waitFor } from "../helpers.ts";

function line(entry: unknown): string {
	return `${JSON.stringify(entry)}\n`;
}

function writeSession(path: string, entries: unknown[]): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, entries.map(line).join(""));
}

const SAMPLE = [
	{ type: "session", version: 3, id: "s0", timestamp: "t0", cwd: "/x" },
	{ type: "message", id: "e1", timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
	{
		type: "custom_message",
		id: "e2",
		timestamp: "t2",
		customType: "helm-route-hint",
		content: "hint",
		display: false,
	},
	{
		type: "message",
		id: "e3",
		timestamp: "t3",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hm" },
				{ type: "toolCall", id: "c1", name: "helm_route", arguments: {} },
			],
			stopReason: "toolUse",
		},
	},
	{
		type: "message",
		id: "e4",
		timestamp: "t4",
		message: { role: "toolResult", toolName: "helm_route", content: [{ type: "text", text: "routed" }] },
	},
	{
		type: "custom_message",
		id: "e5",
		timestamp: "t5",
		customType: "helm-routed",
		content: "→ Board (Orchestrator model)",
		display: true,
		details: { messageId: "m1", text: "hello", agentId: "board", agentName: "Board", step: "escalation" },
	},
	{ type: "custom", id: "e6", timestamp: "t6", customType: "helm-dispatch-cursor", data: { seq: 4 } },
	{
		type: "custom",
		id: "e7",
		timestamp: "t7",
		customType: "helm-reply",
		data: { agentId: "board", agentName: "Board", threadId: "board-agent", text: "On it.", seq: 5 },
	},
	{
		type: "message",
		id: "e8",
		timestamp: "t8",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" },
	},
	{ type: "compaction", id: "e9", timestamp: "t9", summary: "earlier talk" },
];

describe("Dispatch host: transcript", () => {
	let home: string;
	let cleanup: () => void;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-bt-"));
	});
	afterEach(() => cleanup());

	it("DISPATCH_ITEM_TYPES mirrors the Dispatch extension's HELM_MESSAGE", () => {
		assert.deepEqual([...DISPATCH_ITEM_TYPES].sort(), Object.values(HELM_MESSAGE).sort());
	});

	it("reads user, assistant, tool and Helm items from messages and entries, skipping bookkeeping", () => {
		const file = join(home, "s.jsonl");
		writeSession(file, SAMPLE);
		const result = readDispatchTranscript(file);
		assert.deepEqual(
			result.items.map((i) => [i.entryId, i.role, i.customType ?? "", i.text]),
			[
				["e1", "user", "", "hello"],
				["e3", "assistant", "", ""],
				["e4", "tool", "", "routed"],
				["e5", "helm", "helm-routed", "→ Board (Orchestrator model)"],
				["e7", "helm", "helm-reply", "On it."],
				["e8", "assistant", "", ""],
				["e9", "summary", "", "earlier talk"],
			],
		);
		assert.deepEqual(result.items[1]?.toolCalls, ["helm_route"]);
		const reply = result.items[4]?.details as { agentName?: string } | undefined;
		assert.equal(reply?.agentName, "Board");
		assert.equal(result.items[5]?.stopReason, "error");
		assert.equal(result.items[5]?.errorMessage, "overloaded");
		assert.equal(result.lastEntryId, "e9");
	});

	it("network failures: flagged, Pi's retries collapsed to one, held messages read as the user's", () => {
		const file = join(home, "s.jsonl");
		const fail = (id: string, error: string) => ({
			type: "message",
			id,
			message: { role: "assistant", content: [], stopReason: "error", errorMessage: error },
		});
		writeSession(file, [
			{ type: "message", id: "n1", message: { role: "user", content: "status?" } },
			fail("n2", "OAuth refresh failed for pi-sub-anthropic: getaddrinfo ENOTFOUND api.anthropic.com"),
			fail("n3", "getaddrinfo ENOTFOUND api.anthropic.com"),
			fail("n4", "ECONNRESET: The socket connection was closed unexpectedly."),
			{ type: "custom_message", id: "n5", customType: "helm-held", content: "and now?", display: true },
			{ type: "custom_message", id: "n6", customType: "helm-network-retry", content: "[helm] retry", display: false },
			fail("n7", "401 invalid x-api-key"),
		]);
		const items = readDispatchTranscript(file).items;
		assert.deepEqual(
			items.map((i) => [i.entryId, i.role, i.network ?? false, i.text]),
			[
				["n1", "user", false, "status?"],
				["n4", "assistant", true, ""],
				["n5", "user", false, "and now?"],
				["n7", "assistant", false, ""],
			],
		);
	});

	it("reads from a cursor, flags an unknown cursor, and survives a torn last line", () => {
		const file = join(home, "s.jsonl");
		writeSession(file, SAMPLE);
		writeFileSync(file, `${readFileSync(file, "utf8")}{"type":"message","id":"e10`, { flag: "w" });
		const after = readDispatchTranscript(file, { sinceEntryId: "e5" });
		assert.deepEqual(
			after.items.map((i) => i.entryId),
			["e7", "e8", "e9"],
		);
		assert.equal(after.reset, undefined);
		const unknown = readDispatchTranscript(file, { sinceEntryId: "nope", limit: 2 });
		assert.equal(unknown.reset, true);
		assert.equal(unknown.truncated, true);
		assert.deepEqual(
			unknown.items.map((i) => i.entryId),
			["e8", "e9"],
		);
		assert.deepEqual(readDispatchTranscript(join(home, "missing.jsonl")).items, []);
	});
});

describe("Dispatch host: helmd", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	const clients: HelmClient[] = [];

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-bh-"));
	});
	afterEach(async () => {
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown("test done");
		daemon = undefined;
		cleanup();
	});

	async function boot(
		world: FakePiWorld,
		options: Parameters<typeof dispatchHostPlugin>[0] = {},
	): Promise<RunningDaemon> {
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [dispatchHostPlugin({ extensionPath: null, ...options })],
			logger: createMemoryLogger(),
			piChildFactory: world.factory,
		});
		return daemon;
	}

	async function connect(role: "cli" | "dispatch" = "cli", pid?: number): Promise<HelmClient> {
		if (!daemon) throw new Error("boot first");
		const client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role, client: { name: "test", ...(pid !== undefined ? { pid } : {}) } },
			backoff: { initialMs: 20, maxMs: 100 },
		});
		clients.push(client);
		return client;
	}

	async function subscribe(client: HelmClient): Promise<{ events: DispatchEvent[]; subscriptionId: string }> {
		const events: DispatchEvent[] = [];
		client.onNotification(DISPATCH_EVENT_NOTIFICATION, (params) => {
			events.push((params as DispatchEventNotificationParams).event);
		});
		const { subscriptionId } = await client.request("dispatch.subscribe", {});
		return { events, subscriptionId };
	}

	it("dispatch.seen: none at first, then a mark that only moves forward and survives a restart", async () => {
		const world = new FakePiWorld();
		await boot(world);
		const client = await connect();
		assert.deepEqual(await client.request("dispatch.seen", {}), {});
		const first = (await client.request("dispatch.seen", { until: "2026-03-01T10:00:00.000Z" })).seen;
		assert.equal(first?.until, "2026-03-01T10:00:00.000Z");
		// An older entry (a second window behind) does not move it back; `at` still says they looked.
		const older = (await client.request("dispatch.seen", { until: "2026-03-01T09:00:00.000Z" })).seen;
		assert.equal(older?.until, "2026-03-01T10:00:00.000Z");
		assert.ok(older && first && older.at >= first.at);
		assert.equal((await client.request("dispatch.seen", { until: "nope" })).seen?.until, "2026-03-01T10:00:00.000Z");
		for (const c of clients.splice(0)) await c.close();
		await daemon?.shutdown("restart");
		const running = await boot(world);
		const again = await connect();
		assert.equal((await again.request("dispatch.seen", {})).seen?.until, "2026-03-01T10:00:00.000Z");
		assert.ok(existsSync(join(running.paths.dispatchDir, "seen.json")));
	});

	it("starts Dispatch as a Pi child in the Dispatch directory and continues the newest session", async () => {
		const world = new FakePiWorld();
		await boot(world);
		const client = await connect();
		const before = await client.request("dispatch.state", {});
		assert.equal(before.state.status, "stopped");
		assert.equal(world.children.length, 0, "dispatch.state starts nothing");

		const { state } = await client.request("dispatch.open", {});
		assert.equal(state.status, "ready");
		const child = world.children[0] as FakePiChild;
		assert.equal(child.options.env?.HELM_ROLE, "dispatch");
		assert.equal(child.options.env?.PI_CACHE_RETENTION, "long", "Dispatch asks for the 1-hour prompt cache");
		assert.equal(child.options.cwd, join(home, "dispatch"));
		assert.equal(dirname(child.options.sessionFile), join(home, "dispatch", "sessions"));
		assert.deepEqual(
			child.options.model,
			{ provider: "anthropic", id: "claude-sonnet-5-5" },
			"a new session gets the model",
		);
		assert.deepEqual(JSON.parse(readFileSync(join(home, "dispatch", "launch.json"), "utf8")), {
			model: "anthropic/claude-sonnet-5-5",
		});

		// The session exists now (Pi wrote it); after a stop, the next start continues it without --model.
		writeSession(child.options.sessionFile, SAMPLE);
		await client.request("dispatch.stop", {});
		assert.equal((await client.request("dispatch.state", {})).state.status, "stopped");
		await client.request("dispatch.open", {});
		const second = world.children[1] as FakePiChild;
		assert.equal(second.options.sessionFile, child.options.sessionFile);
		assert.equal(second.options.model, undefined, "an unchanged config keeps the session's own model");

		const read = await client.request("dispatch.read", { sinceEntryId: "e5" });
		assert.deepEqual(
			read.items.map((i) => i.entryId),
			["e7", "e8", "e9"],
		);
	});

	it("sends what the user types, as a prompt, or a steer while a turn runs", async () => {
		// The first turn runs until the test lets it end, so "also this" always lands mid-turn.
		const turn = deferred();
		const world = new FakePiWorld({
			respond: async ({ text }) => {
				if (text === "@board fix it") await turn.promise;
				return `ok ${text}`;
			},
		});
		await boot(world);
		const client = await connect();
		const { events } = await subscribe(client);
		const first = await client.request("dispatch.send", { text: "@board fix it" });
		assert.equal(first.disposition, "started");
		const child = world.children[0] as FakePiChild;
		await waitFor(() => events.some((e) => e.type === "state" && e.state.busy));
		const second = await client.request("dispatch.send", { text: "also this" });
		assert.equal(second.disposition, "queued");
		assert.deepEqual(child.received, [
			{ text: "@board fix it", via: "prompt" },
			{ text: "also this", via: "steer" },
		]);
		turn.resolve();
		await waitFor(() => events.some((e) => e.type === "state" && !e.state.busy && e.state.status === "ready"));
		await waitFor(() => events.some((e) => e.type === "changed"));
		await assert.rejects(client.request("dispatch.send", { text: "  " }), (e: HelmError) => {
			return e.code === ErrorCode.InvalidParams;
		});
	});

	it("sends images with a message as image content, and as stored file paths with a slash command", async () => {
		const world = new FakePiWorld();
		await boot(world);
		const client = await connect();
		const shot = png(640, 480, "app");
		const sent = await client.request("dispatch.send", {
			text: "@board look",
			images: [{ mimeType: "image/png", data: b64(shot), name: "shot.png" }],
		});
		assert.equal(sent.disposition, "started");
		const child = world.children[0] as FakePiChild;
		assert.deepEqual(child.received[0], {
			text: "@board look",
			via: "prompt",
			images: [{ type: "image", mimeType: "image/png", data: b64(shot) }],
		});
		const stored = join(home, "attachments", `${imageId(shot)}.png`);
		assert.ok(existsSync(stored));
		await waitFor(() => !child.busy);

		// Pi hands a command only its text: the images go as paths Dispatch reads.
		await client.request("dispatch.send", {
			text: "/to board look",
			images: [{ mimeType: "image/png", data: b64(shot) }],
		});
		assert.deepEqual(child.received[1], { text: `/to board look ${stored}`, via: "prompt" });
		await waitFor(() => !child.busy);

		// An id the client chose goes as the last line, after the paths (src/protocol/message-id.ts).
		await client.request("dispatch.send", {
			text: "/to board what is this?",
			images: [{ mimeType: "image/png", data: b64(shot) }],
			messageId: "m-ask-1",
		});
		assert.deepEqual(child.received[2], {
			text: `/to board what is this? ${stored}\n[helm:message-id m-ask-1]`,
			via: "prompt",
		});
		await waitFor(() => !child.busy);
		await assert.rejects(client.request("dispatch.send", { text: "hi", messageId: "bad id!" }), (e: HelmError) => {
			assert.equal(e.code, ErrorCode.InvalidParams);
			return true;
		});

		// Images alone are a message; too many are refused before anything is sent.
		const only = await client.request("dispatch.send", {
			text: "",
			images: [{ mimeType: "image/png", data: b64(shot) }],
		});
		assert.equal(only.disposition, "started");
		const many = Array.from({ length: 9 }, (_, i) => ({ mimeType: "image/png", data: b64(png(1, 1, `x${i}`)) }));
		await assert.rejects(
			client.request("dispatch.send", { text: "many", images: many }),
			(e: HelmError) => e.code === ErrorCode.LimitReached,
		);
		assert.equal(child.received.filter((r) => r.text === "many").length, 0);
	});

	it("dispatch.read returns the images of user messages as stored references", async () => {
		const world = new FakePiWorld();
		await boot(world);
		const client = await connect();
		const img = png(12, 8, "read");
		writeSession(join(home, "dispatch", "sessions", "s.jsonl"), [
			{ type: "session", version: 3, id: "s0", timestamp: "t0", cwd: "/x" },
			{
				type: "message",
				id: "u1",
				timestamp: "t1",
				message: {
					role: "user",
					content: [
						{ type: "text", text: "what is this?" },
						{ type: "image", mimeType: "image/png", data: b64(img) },
					],
				},
			},
			{
				type: "message",
				id: "u2",
				timestamp: "t2",
				message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: b64(img) }] },
			},
		]);
		const read = await client.request("dispatch.read", {});
		assert.equal(read.items.length, 2);
		assert.equal(read.items[0]?.text, "what is this?");
		assert.deepEqual(read.items[0]?.images, [
			{ id: imageId(img), mimeType: "image/png", bytes: img.length, width: 12, height: 8 },
		]);
		assert.equal(read.items[1]?.text, "", "an image-only message is an item too");
		assert.equal(read.items[1]?.images?.length, 1);
		assert.ok(existsSync(join(home, "attachments", `${imageId(img)}.png`)));
	});

	it("streams the turn, relays notices and status lines", async () => {
		const world = new FakePiWorld();
		await boot(world, { streamIntervalMs: 0 });
		const client = await connect();
		const { events } = await subscribe(client);
		await client.request("dispatch.open", {});
		const child = world.children[0] as FakePiChild;
		child.inject({ type: "pi_event", event: { type: "message_start", message: { role: "assistant" } } as never });
		child.inject({
			type: "pi_event",
			event: {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" },
			} as never,
		});
		child.inject({
			type: "pi_event",
			event: {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
			} as never,
		});
		await waitFor(() => events.some((e) => e.type === "stream" && e.text === "Hello"));
		child.inject({ type: "pi_event", event: { type: "message_end", message: { role: "assistant" } } as never });
		await waitFor(() => events.some((e) => e.type === "stream" && e.done === true && e.text === "Hello"));
		child.inject({
			type: "pi_event",
			event: { type: "tool_execution_start", toolCallId: "1", toolName: "helm_route", args: {} } as never,
		});
		child.inject({
			type: "ui",
			request: { type: "extension_ui_request", id: "n1", method: "notify", message: "2 agents", notifyType: "info" },
		});
		child.inject({
			type: "ui",
			request: {
				type: "extension_ui_request",
				id: "n2",
				method: "setStatus",
				statusKey: "helm-router",
				statusText: "→ Board",
			},
		});
		await waitFor(() => events.some((e) => e.type === "status" && e.text === "→ Board"));
		assert.ok(events.some((e) => e.type === "tool" && e.name === "helm_route" && e.phase === "start"));
		assert.ok(events.some((e) => e.type === "notice" && e.notice.text === "2 agents"));
		const { state } = await client.request("dispatch.state", {});
		assert.equal(state.statusLines["helm-router"], "→ Board");
		assert.equal(state.notices.at(-1)?.text, "2 agents");
	});

	it("forwards Dispatch's dialogs to subscribers and returns their answer; cancels without one", async () => {
		const world = new FakePiWorld({
			respond: () => ({
				text: "asked",
				dialog: {
					type: "extension_ui_request",
					id: "d1",
					method: "select",
					title: "Which agent?",
					options: ["Board", "Docs"],
				},
			}),
		});
		await boot(world);
		const client = await connect();
		const { events } = await subscribe(client);
		await client.request("dispatch.send", { text: "/captain archive" });
		const asked = await waitFor(() => events.find((e) => e.type === "dialog"));
		assert.equal(asked.type === "dialog" && asked.dialog.title, "Which agent?");
		assert.deepEqual(asked.type === "dialog" && asked.dialog.options, ["Board", "Docs"]);
		assert.equal((await client.request("dispatch.state", {})).state.dialogs.length, 1);
		assert.equal((await client.request("dispatch.respond", { dialogId: "d1", answer: { value: "Docs" } })).ok, true);
		assert.equal((await client.request("dispatch.respond", { dialogId: "d1", answer: { value: "Docs" } })).ok, false);
		const child = world.children[0] as FakePiChild;
		await waitFor(() => child.events.find((e) => e.type === "dialog"));
		const dialog = child.events.find((e) => e.type === "dialog");
		assert.deepEqual(dialog?.type === "dialog" && dialog.answer, { value: "Docs" });
		assert.ok(events.some((e) => e.type === "dialogClosed" && e.id === "d1"));

		// Nobody subscribed: the dialog is cancelled at once.
		const other = await connect();
		await client.close();
		await sleep(30);
		await other.request("dispatch.send", { text: "/captain archive" });
		await waitFor(() => child.events.filter((e) => e.type === "dialog").length === 2);
		const last = child.events.filter((e) => e.type === "dialog").at(-1);
		assert.deepEqual(last?.type === "dialog" && last.answer, { cancelled: true });
	});

	it("refuses to start while Dispatch is open in a terminal, and only cli may call dispatch methods", async () => {
		const world = new FakePiWorld();
		await boot(world);
		const terminal = await connect("dispatch", 4242);
		const client = await connect();
		await assert.rejects(client.request("dispatch.open", {}), (e: HelmError) => e.code === ErrorCode.Conflict);
		assert.equal(world.children.length, 0);
		await assert.rejects(terminal.request("dispatch.send", { text: "hi" }), (e: HelmError) => {
			return e.code === ErrorCode.Forbidden;
		});
		await terminal.close();
		await sleep(30);
		assert.equal((await client.request("dispatch.open", {})).state.status, "ready");
	});

	it("keeps Dispatch while subscribed and stops it when idle with nobody watching", async () => {
		const world = new FakePiWorld();
		await boot(world, { idleStopMs: 60 });
		const client = await connect();
		const { subscriptionId } = await subscribe(client);
		await client.request("dispatch.open", {});
		await sleep(150);
		assert.equal(world.live().length, 1, "a subscriber keeps it");
		assert.equal((await client.request("dispatch.unsubscribe", { subscriptionId })).unsubscribed, true);
		await waitFor(() => world.live().length === 0, 2000);
		assert.equal((await client.request("dispatch.state", {})).state.status, "stopped");
	});

	it("reports a crash as error and starts again on the next send", async () => {
		const world = new FakePiWorld();
		await boot(world);
		const client = await connect();
		await client.request("dispatch.open", {});
		(world.children[0] as FakePiChild).crash(9);
		await sleep(20);
		const crashed = await client.request("dispatch.state", {});
		assert.equal(crashed.state.status, "error");
		assert.match(crashed.state.error ?? "", /code 9/);
		await client.request("dispatch.send", { text: "hi" });
		assert.equal(world.children.length, 2);
		assert.ok(existsSync(join(home, "dispatch", "sessions")));
	});
});
