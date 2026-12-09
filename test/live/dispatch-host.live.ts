/**
 * Live check of the Dispatch host (WP10) with the real `pi` (not part of `mise run check`; run with
 * `mise run test:live`). One the live model (test/live/model.ts) call.
 *
 * helmd starts the hosted Dispatch (the Helm extension in the Dispatch role), a slash command runs
 * without a model turn, a message escalates to the Orchestrator model (no agents, no classifier), its
 * answer streams, and `dispatch.read` returns it from the session file.
 */

import { LIVE_MODEL, LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPi } from "../../src/cli/pi.ts";
import { HelmClient } from "../../src/client/index.ts";
import { dispatchHostPlugin } from "../../src/daemon/dispatch-host/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import {
	DISPATCH_EVENT_NOTIFICATION,
	type DispatchEvent,
	type DispatchEventNotificationParams,
} from "../../src/protocol/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";

describe("Dispatch host with the real pi", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;

	before(async () => {
		({ home, cleanup } = tempHome("helm-lbh-"));
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				models: { dispatch: LIVE_MODEL, dispatchThinking: "off" },
				pi: {
					extraArgs: [
						"--no-extensions",
						...LIVE_PROVIDER_ARGS,
						"--no-skills",
						"--no-context-files",
						"--no-mcp",
						"--no-prompt-templates",
					],
				},
			}),
		);
		const env = { ...testEnv(home), HELM_PI_BIN: findPi(process.env).path };
		Object.assign(process.env, { HELM_PI_BIN: env.HELM_PI_BIN });
		daemon = await startDaemon({ home, env, plugins: [dispatchHostPlugin()], logger: createMemoryLogger() });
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

	it("routes through the hosted Dispatch: command, escalation, stream, transcript", async () => {
		if (!client) throw new Error("no client");
		const events: DispatchEvent[] = [];
		client.onNotification(DISPATCH_EVENT_NOTIFICATION, (p) =>
			events.push((p as DispatchEventNotificationParams).event),
		);
		await client.request("dispatch.subscribe", {});
		const opened = await client.request("dispatch.open", {});
		assert.equal(opened.state.status, "ready");
		assert.equal(opened.state.model?.id, LIVE_MODEL_REF.id);

		const command = await client.request("dispatch.send", { text: "/captain list" });
		assert.equal(command.disposition, "handled", "a Dispatch command runs without a model turn");

		const sent = await client.request("dispatch.send", { text: "Reply with exactly the word: ready" });
		assert.equal(sent.disposition, "started", "no agents: the message escalates to the Orchestrator model");
		const busyAt = await waitFor(() => {
			const i = events.findIndex((e) => e.type === "state" && e.state.busy);
			return i >= 0 ? i + 1 : undefined;
		}, 30_000);
		await waitFor(() => events.slice(busyAt).some((e) => e.type === "state" && !e.state.busy), 120_000, 100);
		assert.ok(
			events.some((e) => e.type === "stream" && e.done === true),
			"the answer streamed",
		);

		const read = await client.request("dispatch.read", {});
		const items = read.items;
		assert.ok(items.some((i) => i.role === "user" && i.text.includes("exactly the word")));
		const answer = items.findLast((i) => i.role === "assistant");
		assert.match(answer?.text ?? "", /ready/i);
	});
});
