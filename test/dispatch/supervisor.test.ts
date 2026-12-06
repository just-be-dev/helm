/**
 * The Dispatch module against the real supervisor (helmd with `supervisorPlugin` on a FakePiWorld):
 * the order in which helmd publishes events around `agent.send` is the real one here.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Dispatch } from "../../src/extension/dispatch/dispatch.ts";
import { registerDispatch } from "../../src/extension/dispatch/index.ts";
import { HELM_MESSAGE } from "../../src/extension/shared/messages.ts";
import { tempHome, useClassifierRouter, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";
import { FakePi, testHelm } from "./helpers.ts";

describe("dispatch with the real supervisor", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness;
	let pi: FakePi;
	let helm: ReturnType<typeof testHelm>;
	let dispatch: Dispatch;

	beforeEach(async () => {
		({ home, cleanup } = tempHome("helm-bs-"));
		useClassifierRouter(home);
		h = await boot(home);
		await h.client.request("agent.create", { name: "Board", purpose: "The board app", alias: "b" });
		await h.event("agent.reply", (e) => e.agentId === "board");
		pi = new FakePi();
		helm = testHelm(home);
		dispatch = registerDispatch(pi.api, helm, {
			createClassifier: () => ({ label: "none", classify: async () => undefined }),
		});
		await pi.emit("session_start", { type: "session_start", reason: "startup" });
		await dispatch.eventsReady;
	});

	afterEach(async () => {
		await helm.dispose();
		await h.close();
		cleanup();
	});

	it("routes, shows the agent's answer once, and counts the user message once", async () => {
		assert.equal((await pi.input("@board fix the flaky test")).action, "handled");
		const routed = pi.messagesOf(HELM_MESSAGE.routed);
		assert.equal(routed.length, 1);
		const messageId = (routed[0]?.details as { messageId: string } | undefined)?.messageId;
		await waitFor(() => pi.messagesOf(HELM_MESSAGE.reply).length === 1);
		const reply = pi.messagesOf(HELM_MESSAGE.reply)[0]?.details as { inReplyTo?: string; text: string };
		assert.equal(reply.inReplyTo, messageId);
		assert.equal(reply.text, "ok: fix the flaky test");
		// helmd published agent.message before agent.send answered; it is Dispatch's own.
		assert.ok(h.eventsOf("agent.message").some((e) => e.messageId === messageId));
		assert.deepEqual(
			dispatch.state.recent.filter((t) => t.from === "user").map((t) => [t.text, t.to]),
			[["fix the flaky test", "board"]],
		);
	});
});
