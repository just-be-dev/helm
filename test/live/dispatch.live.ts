/**
 * Live test of the Dispatch module inside the real `pi` (not part of `mise run check`; run with
 * `mise run test:live`). Pi runs in RPC mode with `HELM_ROLE=dispatch` and only the Helm extension,
 * against a helmd started here with WP2's agent handlers faked (`FakeAgents`). No Cloudflare
 * credentials: the classifier is unavailable, so unaddressed messages escalate.
 *
 * Checks: an @address is handled with no model run and shows in the thread; an address typed while
 * the model streams is still handled and not queued into the run; an escalation reaches the
 * Orchestrator model (the live model (test/live/model.ts)) with the hidden hint and the helm_* tools, and it
 * routes with helm_route; an agent reply event appears in the thread without a model run.
 * Two or three cheap model calls in total.
 */

import { LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";
import assert from "node:assert/strict";
import { accessSync, constants, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { extensionEntryPath } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { PiChildEvent } from "../../src/pi-child/types.ts";
import { FakeAgents } from "../dispatch/helpers.ts";
import { sleep, tempHome, testEnv, waitFor } from "../helpers.ts";

function findPi(): string {
	if (process.env.HELM_PI_BIN) return process.env.HELM_PI_BIN;
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir || dir.includes("node_modules")) continue;
		const candidate = join(dir, "pi");
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// next
		}
	}
	throw new Error("pi not found on PATH; set HELM_PI_BIN");
}

interface AgentMessageLike {
	role: string;
	customType?: string;
	content?: unknown;
	display?: boolean;
	details?: Record<string, unknown>;
}

describe("Dispatch module in the real pi (RPC mode)", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon;
	let world: FakeAgents;
	let child: RpcPiChild;
	const events: PiChildEvent[] = [];

	before(async () => {
		({ home, cleanup } = tempHome("helm-live-br-"));
		world = new FakeAgents();
		world.add("board", "Board", "The board web app: UI, inspector, e2e tests", "b");
		world.add("docs", "Docs", "User documentation and the changelog");
		// No classifiers: the defaults resolve through the user's Pi credentials (a Cloudflare login
		// reaches clef), and a local classifier would route the message before the Orchestrator model sees it.
		writeFileSync(join(home, "config.json"), JSON.stringify({ router: { classifiers: [] } }));
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			plugins: [world.plugin],
			logger: createMemoryLogger(),
			piChildFactory: new FakePiWorld().factory,
		});
		child = new RpcPiChild({
			command: findPi(),
			sessionFile: join(home, "dispatch", "sessions", "dispatch.jsonl"),
			cwd: home,
			model: LIVE_MODEL_REF,
			thinking: "off",
			extensions: [extensionEntryPath()],
			extraArgs: [
				"--no-extensions",
				...LIVE_PROVIDER_ARGS,
				"--no-skills",
				"--no-context-files",
				"--no-mcp",
				"--no-prompt-templates",
			],
			env: {
				HELM_ROLE: "dispatch",
				HELM_HOME: home,
				HELM_SOCKET: "",
				CLOUDFLARE_API_KEY: "",
				CLOUDFLARE_ACCOUNT_ID: "",
				CLOUDFLARE_GATEWAY_ID: "",
			},
		});
		child.on((e) => events.push(e));
		await child.start();
	});

	after(async () => {
		await child?.stop();
		await daemon?.shutdown("test end");
		cleanup();
	});

	const messages = async (): Promise<AgentMessageLike[]> =>
		(await child.command<{ messages: AgentMessageLike[] }>({ type: "get_messages" })).messages;
	const runStarts = () => events.filter((e) => e.type === "run_start").length;

	it("routes an @address without a model run and shows it in the thread", async () => {
		assert.equal(await child.prompt("@board fix the flaky e2e test"), "handled");
		await waitFor(() => world.sends.length === 1, 10_000);
		assert.equal(world.sends[0]?.agentId, "board");
		assert.equal(world.sends[0]?.text, "fix the flaky e2e test");
		await sleep(500);
		assert.equal(runStarts(), 0, "no Orchestrator model run");
		const routed = (await messages()).filter((m) => m.customType === "helm-routed");
		assert.equal(routed.length, 1);
		assert.equal(routed[0]?.content, "→ Board: fix the flaky e2e test");
		assert.ok(!(await messages()).some((m) => m.role === "user"), "the routed text is not a user message of Dispatch");
		const ui = events.filter((e) => e.type === "ui").map((e) => (e.type === "ui" ? e.request : undefined));
		console.log("ui records:", JSON.stringify(ui));
	});

	it("shows an agent reply to the user without a model run", async () => {
		world.reply("board", "Fixed the flake; PR #41 is green.", { inReplyTo: world.sends[0]!.messageId! });
		let replies: AgentMessageLike[] = [];
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			replies = (await messages()).filter((m) => m.customType === "helm-reply");
			if (replies.length > 0) break;
			await sleep(100);
		}
		assert.equal(replies.length, 1);
		assert.equal(replies[0]?.content, "Board: Fixed the flake; PR #41 is green.");
		assert.equal(runStarts(), 0);
	});

	it("escalates to the Orchestrator model, which routes with helm_route; an address typed mid-run is not queued into it", async () => {
		const settled = new Promise<void>((resolve) =>
			child.on((e) => {
				if (e.type === "settled") resolve();
			}),
		);
		assert.equal(
			await child.prompt("Please pass this to the Docs agent: add release notes for version 0.4."),
			"started",
		);
		// While the model runs, type an addressed message: handled by the router, not steered into the run.
		await waitFor(() => runStarts() === 1, 10_000);
		assert.equal(await child.prompt("@board !steer also check the mobile layout", "steer"), "handled");
		await settled;
		const toBoard = world.sends.filter((s) => s.agentId === "board").map((s) => s.text);
		assert.deepEqual(toBoard, ["fix the flaky e2e test", "also check the mobile layout"]);
		assert.equal(world.sends.find((s) => s.text === "also check the mobile layout")?.mode, "steer");

		const all = await messages();
		const hint = all.find((m) => m.customType === "helm-route-hint");
		assert.ok(hint, "the hidden routing hint reached the model's context");
		assert.equal(hint.display, false);
		assert.match(String(hint.content), /classifier is unavailable/u);
		const toDocs = world.sends.filter((s) => s.agentId === "docs");
		console.log("sends:", JSON.stringify(world.sends));
		console.log("assistant:", JSON.stringify(all.filter((m) => m.role === "assistant").map((m) => m.content)));
		assert.equal(toDocs.length, 1, "the Orchestrator model routed the message once with helm_route");
		assert.deepEqual(toDocs[0]?.route, { step: "escalation" });
		assert.equal(
			all.filter((m) => m.role === "user").length,
			1,
			"only the escalated message became a user message; the mid-run address did not",
		);
		const routing = daemon.ctx.routing
			.recent(20, "decision")
			.map((r) => (r.kind === "decision" ? [r.step, r.target] : []));
		console.log("routing.jsonl:", JSON.stringify(routing));
		assert.ok(routing.some(([step, target]) => step === "escalation" && target === "docs"));
	});
});
