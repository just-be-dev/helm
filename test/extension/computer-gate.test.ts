/**
 * The computer-use gate in the Pi extension (src/extension/computer-gate): which tool calls need the
 * screen lease, and how a call waits for the user's answer to the approval card. helmd is a fake
 * client here; test/daemon/computer.test.ts covers helmd's side.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type ComputerGateClient,
	computerGate,
	registerComputerGate,
} from "../../src/extension/computer-gate/index.ts";
import { driverStatus, parsePermissions } from "../../src/daemon/computer/driver.ts";
import {
	type ComputerAcquireParams,
	type ComputerAcquireResult,
	editMcpConfig,
	type HelmEvent,
	needsScreenLease,
} from "../../src/protocol/index.ts";

class FakeHelm implements ComputerGateClient {
	calls: ComputerAcquireParams[] = [];
	listener: ((event: HelmEvent) => void) | undefined;
	readonly answers: ComputerAcquireResult[];
	constructor(answers: ComputerAcquireResult[]) {
		this.answers = answers;
	}
	async request(_method: "computer.acquire", params: ComputerAcquireParams) {
		this.calls.push(params);
		const next = this.answers.shift();
		if (!next) throw new Error("no more answers");
		return next;
	}
	async subscribe(_params: unknown, onEvent: (event: HelmEvent) => void) {
		this.listener = onEvent;
		return {};
	}
	emit(change: "granted" | "denied" | "dropped", itemId: string) {
		// SAFETY: the gate reads only type, change and itemId.
		this.listener?.({
			type: "computer.changed",
			change,
			itemId,
			threadId: "t",
			seq: 1,
			time: "",
		} as unknown as HelmEvent);
	}
}

const tick = () => new Promise((r) => setImmediate(r));

describe("computer gate", () => {
	it("needs the lease for every computer tool but get_guide, and nothing else", () => {
		assert.equal(needsScreenLease("mcp__computer__screenshot"), true);
		assert.equal(needsScreenLease("mcp__computer__get_window_state"), true);
		assert.equal(needsScreenLease("mcp__computer__get_guide"), false);
		assert.equal(needsScreenLease("mcp__other__click"), false);
		assert.equal(needsScreenLease("bash"), false);
	});

	it("lets a call with the lease through at once", async () => {
		const helm = new FakeHelm([{ status: "granted" }]);
		assert.deepEqual(await computerGate(async () => helm).check("click"), { ok: true });
		assert.deepEqual(helm.calls, [{ tool: "click" }]);
	});

	it("waits on the card, then asks again without opening a new one", async () => {
		const helm = new FakeHelm([{ status: "pending", itemId: "n1" }, { status: "granted" }]);
		const result = computerGate(async () => helm).check("screenshot");
		await tick();
		helm.emit("granted", "n1");
		assert.deepEqual(await result, { ok: true });
		assert.deepEqual(helm.calls[1], { tool: "screenshot", noNewRequest: true });
	});

	it("blocks with helmd's reason on deny, busy and setup", async () => {
		const helm = new FakeHelm([
			{ status: "pending", itemId: "n2" },
			{ status: "denied", message: "The user did not allow it." },
			{ status: "busy", message: "Another thread is using the computer." },
			{ status: "setup", message: "Computer use is not set up." },
		]);
		const gate = computerGate(async () => helm);
		const first = gate.check("click");
		await tick();
		helm.emit("denied", "n2");
		assert.deepEqual(await first, { ok: false, reason: "The user did not allow it." });
		assert.deepEqual(await gate.check("click"), { ok: false, reason: "Another thread is using the computer." });
		assert.deepEqual(await gate.check("click"), { ok: false, reason: "Computer use is not set up." });
	});

	it("stops waiting when the run is aborted or the card times out", async () => {
		const helm = new FakeHelm([
			{ status: "pending", itemId: "n3" },
			{ status: "pending", itemId: "n4" },
		]);
		const abort = new AbortController();
		const gate = computerGate(async () => helm, 20);
		const waiting = gate.check("click", abort.signal);
		await tick();
		abort.abort();
		assert.equal((await waiting).ok, false);
		const late = await gate.check("click");
		assert.match(late.ok ? "" : late.reason, /did not answer/);
	});

	it("registers a tool_call handler that blocks a refused call and passes others", async () => {
		let handler: ((event: { toolName: string }, ctx: { signal?: AbortSignal }) => Promise<unknown>) | undefined;
		// SAFETY: registerComputerGate only calls pi.on("tool_call", …).
		const pi = { on: (_name: string, fn: typeof handler) => (handler = fn) } as unknown as ExtensionAPI;
		const helm = new FakeHelm([{ status: "busy", message: "busy now" }]);
		registerComputerGate(pi, { client: async () => helm });
		assert.ok(handler);
		assert.equal(await handler({ toolName: "bash" }, {}), undefined);
		assert.equal(await handler({ toolName: "mcp__computer__get_guide" }, {}), undefined);
		assert.deepEqual(await handler({ toolName: "mcp__computer__click" }, {}), { block: true, reason: "busy now" });
		// helmd unreachable: blocked, not let through.
		const blocked = (await handler({ toolName: "mcp__computer__click" }, {})) as { block: boolean };
		assert.equal(blocked.block, true);
	});
});

describe("cua-driver status", () => {
	it("reads the grants from permissions status --json", () => {
		assert.deepEqual(parsePermissions(JSON.stringify({ accessibility: true, screen_recording: false, extra: 1 })), {
			accessibility: true,
			screenRecording: false,
		});
		assert.deepEqual(parsePermissions(JSON.stringify({ status: "unknown", reason: "x" })), {});
		assert.deepEqual(parsePermissions("not json"), {});
	});

	it("is ready only with both macOS grants", () => {
		assert.equal(driverStatus(undefined, undefined, {}).installed, false);
		const missing = driverStatus("/x/cua-driver", "0.82.1", { accessibility: true, screenRecording: false }, "darwin");
		assert.equal(missing.ready, false);
		assert.match(missing.problem ?? "", /Screen Recording/);
		assert.deepEqual(
			driverStatus("/x/cua-driver", "0.82.1", { accessibility: true, screenRecording: true }, "darwin"),
			{
				installed: true,
				path: "/x/cua-driver",
				version: "0.82.1",
				accessibility: true,
				screenRecording: true,
				ready: true,
			},
		);
	});
});

describe("agent MCP layer edits", () => {
	it("adds and removes a server with its on/off setting", () => {
		const on = editMcpConfig({ disable: ["x"] }, { add: { computer: { command: "c" } }, enable: ["computer"] });
		assert.deepEqual(on, { disable: ["x"], add: { computer: { command: "c" } }, enable: ["computer"] });
		assert.deepEqual(editMcpConfig(on, { remove: ["computer"] }), { disable: ["x"] });
	});
});
