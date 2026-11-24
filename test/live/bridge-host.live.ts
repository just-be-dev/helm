/**
 * Live check of the bridge host (WP10) with the real `pi` (not part of `mise run check`; run with
 * `mise run test:live`). One anthropic/claude-haiku-4-5 call.
 *
 * helmd starts the hosted bridge (the Helm extension in the bridge role), a slash command runs
 * without a model turn, a message escalates to the bridge model (no captains, no classifier), its
 * answer streams, and `bridge.read` returns it from the session file.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPi } from "../../src/cli/pi.ts";
import { HelmClient } from "../../src/client/index.ts";
import { bridgeHostPlugin } from "../../src/daemon/bridge-host/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import {
	BRIDGE_EVENT_NOTIFICATION,
	type BridgeEvent,
	type BridgeEventNotificationParams,
} from "../../src/protocol/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

describe("bridge host with the real pi", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;

	before(async () => {
		({ home, cleanup } = tempHome("helm-lbh-"));
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				models: { bridge: "anthropic/claude-haiku-4-5", bridgeThinking: "off" },
				pi: {
					extraArgs: ["--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--no-prompt-templates"],
				},
			}),
		);
		const env = { ...testEnv(home), HELM_PI_BIN: findPi(process.env).path };
		Object.assign(process.env, { HELM_PI_BIN: env.HELM_PI_BIN });
		daemon = await startDaemon({ home, env, plugins: [bridgeHostPlugin()], logger: createMemoryLogger() });
		client = await HelmClient.connect({
			socketPath: daemon.paths.socket,
			hello: { role: "cli", client: { name: "live" } },
		});
	});

	after(async () => {
		await client?.close();
		await daemon?.shutdown("test done");
		cleanup();
	});

	it("routes through the hosted bridge: command, escalation, stream, transcript", async () => {
		if (!client) throw new Error("no client");
		const events: BridgeEvent[] = [];
		client.onNotification(BRIDGE_EVENT_NOTIFICATION, (p) => events.push((p as BridgeEventNotificationParams).event));
		await client.request("bridge.subscribe", {});
		const opened = await client.request("bridge.open", {});
		assert.equal(opened.state.status, "ready");
		assert.equal(opened.state.model?.id, "claude-haiku-4-5");

		const command = await client.request("bridge.send", { text: "/captain list" });
		assert.equal(command.disposition, "handled", "a bridge command runs without a model turn");

		const sent = await client.request("bridge.send", { text: "Reply with exactly the word: ready" });
		assert.equal(sent.disposition, "started", "no captains: the message escalates to the bridge model");
		const busyAt = await waitFor(() => {
			const i = events.findIndex((e) => e.type === "state" && e.state.busy);
			return i >= 0 ? i + 1 : undefined;
		}, 30_000);
		await waitFor(() => events.slice(busyAt).some((e) => e.type === "state" && !e.state.busy), 120_000, 100);
		assert.ok(
			events.some((e) => e.type === "stream" && e.done === true),
			"the answer streamed",
		);

		const read = await client.request("bridge.read", {});
		const items = read.items;
		assert.ok(items.some((i) => i.role === "user" && i.text.includes("exactly the word")));
		const answer = items.findLast((i) => i.role === "assistant");
		assert.match(answer?.text ?? "", /ready/i);
	});
});
