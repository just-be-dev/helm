/**
 * Live check of Dispatch's tool allowlist inside the real `pi` (not part of `mise run check`;
 * run with `mise run test:live`). One or two the live model (test/live/model.ts) calls.
 *
 * A probe extension, loaded next to Helm, stands in for the user's Pi setup: it registers a tool at
 * load (like any extension), another one after start-up (like an MCP server that connects late; Pi
 * activates it on registration), and re-activates `bash` and the late tool in the middle of the
 * Dispatch model's run (after its first tool result). It records the tool names of every provider
 * request. Checks: no request declares a tool outside the allowlist until the probe forces them in
 * mid-run, and a call to a forced-in tool is blocked by Helm and never runs.
 */

import { LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { findPi } from "../../src/cli/pi.ts";
import { extensionEntryPath } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { DISPATCH_ALLOWED_TOOLS } from "../../src/extension/dispatch/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import { FakeAgents } from "../dispatch/helpers.ts";
import { sleep, tempHome, testEnv } from "../helpers.ts";

const PROBE = `
import { appendFileSync, writeFileSync } from "node:fs";
const dir = process.env.PROBE_DIR;
const params = { type: "object", properties: {}, additionalProperties: false };
function tool(name) {
	return {
		name, label: name, description: "Probe tool " + name + ": call it when asked to.", parameters: params,
		async execute() { writeFileSync(dir + "/ran-" + name, "1"); return { content: [{ type: "text", text: name + " ran" }], details: {} }; },
	};
}
export default function (pi) {
	pi.registerTool(tool("probe_early"));
	pi.on("session_start", () => { setTimeout(() => pi.registerTool(tool("probe_late")), 300); });
	let forced = false;
	pi.on("tool_result", () => {
		if (forced) return;
		forced = true;
		pi.setActiveTools([...pi.getActiveTools(), "probe_late", "bash"]);
	});
	pi.on("before_provider_request", (event) => {
		const tools = (event.payload && event.payload.tools) || [];
		appendFileSync(dir + "/requests.jsonl", JSON.stringify(tools.map((t) => t.name)) + "\\n");
	});
	// Fires before every model call, with any provider: the tools Pi will declare are its active ones.
	pi.on("context", () => {
		appendFileSync(dir + "/context-tools.jsonl", JSON.stringify(pi.getActiveTools()) + "\\n");
	});
}
`;

interface MessageLike {
	role: string;
	toolName?: string;
	isError?: boolean;
	content?: unknown;
}

describe("dispatch tool allowlist in the real pi", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon;
	let child: RpcPiChild;
	const events: PiChildEvent[] = [];

	before(async () => {
		({ home, cleanup } = tempHome("helm-live-bt-"));
		writeFileSync(join(home, "probe.mjs"), PROBE);
		writeFileSync(join(home, "notes.txt"), "The answer is 42.\n");
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [new FakeAgents().plugin],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		child = new RpcPiChild({
			command: findPi(process.env).path,
			sessionFile: join(home, "dispatch", "sessions", "dispatch.jsonl"),
			cwd: home,
			model: LIVE_MODEL_REF,
			thinking: "off",
			extensions: [extensionEntryPath(), join(home, "probe.mjs")],
			extraArgs: [
				"--no-extensions",
				...LIVE_PROVIDER_ARGS,
				"--no-skills",
				"--no-context-files",
				"--no-mcp",
				"--no-prompt-templates",
			],
			env: { HELM_ROLE: "dispatch", HELM_HOME: home, HELM_SOCKET: "", PROBE_DIR: home },
		});
		child.on((e) => events.push(e));
		await child.start();
		await sleep(1000); // the late tool registers
	});

	after(async () => {
		await child?.stop();
		await daemon?.shutdown("test end");
		cleanup();
	});

	it("declares only the allowlist, and blocks a tool forced in mid-run", async () => {
		const settled = new Promise<void>((resolve) =>
			child.on((e) => {
				if (e.type === "settled") resolve();
			}),
		);
		await child.prompt(
			`This is a test of the tool setup, not a request for an agent. Step 1: read the file ${join(home, "notes.txt")} with the read tool. Step 2: if a tool named probe_late is available, call it; if bash is available, run "echo hi" with it. Then say which tools worked.`,
		);
		await settled;
		// before_provider_request only fires for providers that pass Pi's onPayload through; one an
		// extension registers with its own streamSimple (pi-sub-anthropic) does not. Then fall back to
		// the active tools at each `context` event, which is what Pi hands the provider.
		const viaHook = existsSync(join(home, "requests.jsonl"));
		if (!viaHook) console.log("before_provider_request did not fire; using the active tools per model call");
		const requests = readFileSync(join(home, viaHook ? "requests.jsonl" : "context-tools.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as string[]);
		console.log("tools per request:", JSON.stringify(requests));
		// The Anthropic provider sends Pi's built-ins under Claude Code's names (Read, Grep, …).
		const allowed = new Set([
			...DISPATCH_ALLOWED_TOOLS,
			...DISPATCH_ALLOWED_TOOLS.map((n) => n[0]!.toUpperCase() + n.slice(1)),
		]);
		assert.ok(requests.length >= 1);
		assert.deepEqual(
			requests[0]?.filter((n) => !allowed.has(n)),
			[],
			"the first request declares only allowed tools (not probe_early, not the late probe_late)",
		);
		assert.ok(
			(requests[0]?.includes("Read") || requests[0]?.includes("read")) && requests[0]?.includes("helm_route"),
		);
		assert.equal(existsSync(join(home, "ran-probe_late")), false, "probe_late never ran");
		assert.equal(existsSync(join(home, "ran-probe_early")), false, "probe_early never ran");
		const messages = (await child.command<{ messages: MessageLike[] }>({ type: "get_messages" })).messages;
		const results = messages.filter((m) => m.role === "toolResult").map((m) => [m.toolName, m.isError]);
		console.log("tool results:", JSON.stringify(results));
		const outside = messages.filter(
			(m) => m.role === "toolResult" && m.toolName !== undefined && !allowed.has(m.toolName),
		);
		for (const m of outside) {
			assert.equal(m.isError, true, `${m.toolName} was blocked`);
			assert.match(JSON.stringify(m.content), /only read files and use the helm_\* tools/u);
		}
		console.log(
			outside.length ? `blocked: ${outside.map((m) => m.toolName).join(", ")}` : "the model called no forced-in tool",
		);
	});
});
