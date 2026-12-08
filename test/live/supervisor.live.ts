/**
 * Live end-to-end test of the supervisor against the real `pi` (not part of `mise run check`;
 * run with `mise run test:live`). Three short calls to the live model (test/live/model.ts):
 *
 * 1. `agent.create` starts the agent's Pi child (with the Helm extension loaded) and sends
 *    its first message; the turn ends with `agent.reply`.
 * 2. `thread.start` (through the API) starts one thread.
 * 3. The thread's settled turn reaches the agent as a report and wakes it.
 */

import assert from "node:assert/strict";
import { accessSync, constants, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { type Supervisor, supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import type { HelmConfigFile, HelmEvent } from "../../src/protocol/index.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { LIVE_MODEL, LIVE_PROVIDER_ARGS } from "./model.ts";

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

const HAIKU = LIVE_MODEL;

describe("supervisor against the real pi", () => {
	let home: string;
	let cleanup: () => void;
	let daemon: RunningDaemon | undefined;
	let client: HelmClient | undefined;
	let supervisor: Supervisor | undefined;
	const logger = createMemoryLogger();
	before(() => {
		({ home, cleanup } = tempHome("helm-live-sup-"));
	});
	after(async () => {
		await client?.close();
		await daemon?.shutdown("test end");
		if (process.env.HELM_LIVE_DEBUG) console.log(logger.lines.join("\n"));
		cleanup();
	});

	it("creates an agent, starts a thread through the API, and the report reaches the agent", async () => {
		const config: HelmConfigFile = {
			models: { agent: HAIKU, thread: { coding: HAIKU, simple: HAIKU, trivial: HAIKU } },
			// Hermetic and cheap: no user extensions, skills, context files, templates, or MCP.
			// Explicit -e (the Helm extension) still loads.
			pi: {
				command: findPi(),
				extraArgs: [
					"--no-extensions",
					...LIVE_PROVIDER_ARGS,
					"--no-skills",
					"--no-context-files",
					"--no-mcp",
					"--no-prompt-templates",
				],
			},
			limits: { idleStopSeconds: 600 },
		};
		writeFileSync(join(home, "config.json"), JSON.stringify(config));
		daemon = await startDaemon({
			home,
			env: testEnv(home),
			logger,
			plugins: [
				supervisorPlugin({
					onReady: (p) => {
						supervisor = p.supervisor;
					},
				}),
			],
		});
		client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "dispatch" } });
		const events: HelmEvent[] = [];
		await client.subscribe({ sinceSeq: 0 }, (e) => events.push(e));
		const find = <T extends HelmEvent["type"]>(type: T, pred: (e: Extract<HelmEvent, { type: T }>) => boolean) =>
			waitFor(
				() => events.find((e) => e.type === type && pred(e as never)) as Extract<HelmEvent, { type: T }>,
				120_000,
				100,
			);

		const created = await client.request("agent.create", {
			name: "Live",
			// The rest of this test reuses the thread and counts processes, so the agent must
			// leave it alone: a Haiku agent sometimes archived it on the report ("Test thread
			// archived."), which is fine behavior for an agent but ended the test at the count.
			purpose:
				"A test agent. Never archive, stop, or message threads. When a thread report arrives, reply with one short sentence and use no tools.",
			thinking: "off",
			firstMessage: "Reply with exactly: READY. Do not use any tools.",
		});
		const first = await find("agent.reply", (e) => e.agentId === created.agent.id);
		console.log("agent first reply:", first.text);
		assert.match(first.text, /READY/);
		// WP7: a firstMessage is delivered as the user's message, so its answer shows in Dispatch.
		assert.equal(first.inReplyToUser, true);

		const workThread = await client.request("thread.start", {
			agentId: created.agent.id,
			name: "Echo",
			task: "Reply with exactly: THREAD-DONE-7. Do not use any tools.",
			kind: "trivial",
			thinking: "off",
		});
		assert.equal(workThread.delivery, "started");
		const threadReply = await find("thread.reply", (e) => e.threadId === workThread.thread.id);
		console.log("thread reply:", threadReply.text, JSON.stringify(threadReply.usage));
		assert.match(threadReply.text, /THREAD-DONE-7/);
		assert.ok(threadReply.usage.costUsd > 0);

		const report = await find("agent.message", (e) => e.source === "report");
		assert.match(report.text, /THREAD-DONE-7/);
		const second = await find("agent.reply", (e) => e.seq > report.seq);
		console.log("agent reply to the report:", second.text.slice(0, 300));
		await waitFor(() => supervisor?.thread(created.thread.id).state === "idle", 30_000, 100);

		const read = await client.request("thread.read", { threadId: created.thread.id, transcript: true });
		const users = read.transcript?.items.filter((i) => i.role === "user") ?? [];
		assert.equal(users.length, 2, "first message and one report");
		assert.match(users[1]?.text ?? "", /Thread report[\s\S]*THREAD-DONE-7/);
		const status = await client.request("status", {});
		console.log("usage:", JSON.stringify(status.usage), "processes:", status.counts.processes);
		assert.equal(status.usage.turns, 3);
		assert.equal(status.counts.processes, 2);

		// Interrupt through helmd on the real pi: a long run, a queued follow-up, then an interrupt.
		// The aborted run is recorded, the interrupting message runs, and the follow-up is carried
		// along (clear_queue + abort + prompt + re-queue), all without a report for the aborted run.
		const long = await client.request("thread.send", {
			threadId: workThread.thread.id,
			text: "Count from 1 to 300, one number per line. Do not use any tools.",
		});
		assert.equal(long.delivery, "started");
		await waitFor(() => supervisor?.thread(workThread.thread.id).state === "running", 30_000, 20);
		const queued = await client.request("thread.send", {
			threadId: workThread.thread.id,
			text: "After that, reply with exactly: FOLLOW-9.",
		});
		assert.equal(queued.delivery, "queued");
		const interrupt = await client.request("thread.send", {
			threadId: workThread.thread.id,
			text: "Stop counting. Reply with exactly: INTERRUPT-3. Do not use any tools.",
			mode: "interrupt",
		});
		assert.equal(interrupt.delivery, "interrupted");
		const threadReplies = () => events.filter((e) => e.type === "thread.reply" && e.threadId === workThread.thread.id);
		await waitFor(() => threadReplies().length >= 3, 120_000, 100);
		await waitFor(() => supervisor?.thread(workThread.thread.id).state === "idle", 60_000, 100);
		const [, aborted, after] = threadReplies() as Array<Extract<HelmEvent, { type: "thread.reply" }>>;
		console.log("aborted run:", aborted?.aborted, JSON.stringify(aborted?.text.slice(0, 40)));
		console.log("after interrupt:", JSON.stringify(after?.text));
		assert.equal(aborted?.aborted, true);
		assert.equal(after?.aborted, false);
		assert.match(after?.text ?? "", /FOLLOW-9|INTERRUPT-3/);
		const transcript = await client.request("thread.read", { threadId: workThread.thread.id, transcript: true });
		const threadUsers = transcript.transcript?.items.filter((i) => i.role === "user").map((i) => i.text) ?? [];
		console.log("thread user messages:", JSON.stringify(threadUsers));
		assert.ok(threadUsers.some((t) => t.includes("INTERRUPT-3")));
		assert.equal(threadUsers.filter((t) => t.includes("FOLLOW-9")).length, 1, "the follow-up ran exactly once");
		await waitFor(() => supervisor?.thread(created.thread.id).state === "idle", 60_000, 100);

		await daemon.shutdown("test end");
		assert.equal(supervisor?.stats().processes, 0);
		daemon = undefined;
	});
});
