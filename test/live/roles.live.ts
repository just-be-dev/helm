/**
 * Live checks of WP5 against the real `pi` (not part of `mise run check`; run with
 * `mise run test:live`). About five short the live model (test/live/model.ts) calls:
 *
 * 1. An agent child (HELM_ROLE=agent, the environment helmd gives children) against a helmd
 *    with test handlers: the agent prompt is in the session's system prompt and a tool call
 *    reaches helmd.
 * 2. A thread child: THREADS.md is injected and ask_agent reaches helmd.
 * 3. The launcher: `bin/helm -- -p …` twice starts helmd and continues one Dispatch session.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findPi } from "../../src/cli/pi.ts";
import { extensionEntryPath } from "../../src/client/index.ts";
import { RpcPiChild } from "../../src/pi-child/index.ts";
import type { SettledRun } from "../../src/pi-child/types.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { startTestHelm, type TestHelm } from "../agent/harness.ts";
import { tempHome, testEnv } from "../helpers.ts";
import { LIVE_MODEL, LIVE_MODEL_REF, LIVE_PROVIDER_ARGS } from "./model.ts";

const PI = findPi(process.env).path;
const MODEL = LIVE_MODEL_REF;
const HERMETIC = ["--no-skills", "--no-context-files", "--no-mcp", "--no-prompt-templates"];
const BIN = fileURLToPath(new URL("../../bin/helm", import.meta.url));

function child(helm: TestHelm, role: "agent" | "thread"): RpcPiChild {
	const thread = role === "agent" ? helm.agent.threadId : helm.workThread.id;
	const sessionFile = join(helm.home, "agents", "board", "sessions", `${thread}.jsonl`);
	return new RpcPiChild({
		command: PI,
		sessionFile,
		cwd: join(helm.home, "agents", "board", "drive"),
		model: MODEL,
		thinking: "off",
		// What helmd passes a child: the Helm extension with -e, and the child environment.
		extensions: [extensionEntryPath()],
		extraArgs: ["--no-extensions", ...LIVE_PROVIDER_ARGS, ...HERMETIC],
		env: {
			HELM_ROLE: role,
			HELM_HOME: helm.home,
			HELM_SOCKET: "",
			HELM_THREAD_ID: thread,
			HELM_AGENT_ID: "board",
			HELM_TOKEN: role === "agent" ? helm.agentToken : helm.threadToken,
		},
	});
}

async function ask(c: RpcPiChild, text: string): Promise<SettledRun> {
	const settled = new Promise<SettledRun>((resolve) =>
		c.on((e) => {
			if (e.type === "settled") resolve(e.run);
			if (e.type === "error") console.log("child error:", e.message);
		}),
	);
	assert.equal(await c.prompt(text), "started");
	return settled;
}

describe("WP5 roles against the real pi", () => {
	it("agent: the prompt is injected and a tool call reaches helmd", async () => {
		const helm = await startTestHelm({ projectDir: "/work/board" });
		const c = child(helm, "agent");
		try {
			await c.start();
			const run = await ask(
				c,
				"Call the thread_list tool once. Then answer in one sentence: what is your purpose, and what is the path of your Drive?",
			);
			console.log("agent reply:", run.text);
			assert.equal(run.errorMessage, undefined);
			const call = helm.calls.find((x) => x.method === "thread.list");
			assert.ok(call, "thread_list reached helmd as thread.list");
			assert.equal(call.role, "agent");
			assert.match(run.text, /inspector/i);
			const session = readFileSync(c.options.sessionFile, "utf8");
			assert.match(session, /<helm_agent>/);
			assert.match(session, /<agent_rules>/);
		} finally {
			await c.stop();
			await helm.stop();
		}
	});

	it("agent: a resumed pre-rename session (old role, env and tool names) still works with the new tools", async () => {
		const helm = await startTestHelm({ projectDir: "/work/board" });
		const first = child(helm, "agent");
		try {
			await first.start();
			await ask(first, "Call the thread_list tool once. Then answer in one short sentence.");
		} finally {
			await first.stop();
		}
		// Make the session look like one from before the rename: the old tool name in its history.
		const file = first.options.sessionFile;
		writeFileSync(file, readFileSync(file, "utf8").replaceAll("thread_list", "crew_list"));
		const oldLines = readFileSync(file, "utf8").split("\n").length - 1;
		const before = helm.calls.length;
		// What an older helmd gave its children: HELM_ROLE=captain and HELM_CAPTAIN_ID only.
		const { HELM_AGENT_ID: _, ...env } = first.options.env ?? {};
		const c = new RpcPiChild({ ...first.options, env: { ...env, HELM_ROLE: "captain", HELM_CAPTAIN_ID: "board" } });
		try {
			await c.start();
			const run = await ask(
				c,
				"List your threads again, like before, and list all agents in Helm. Then answer in one short sentence.",
			);
			console.log("resumed reply:", run.text);
			assert.equal(run.errorMessage, undefined);
			const calls = helm.calls.slice(before).map((x) => x.method);
			assert.ok(calls.includes("thread.list"), `the thread list reached helmd: ${calls.join(", ")}`);
			assert.ok(calls.includes("agent.list"), `agent_list reached helmd: ${calls.join(", ")}`);
			const resumed = readFileSync(c.options.sessionFile, "utf8").split("\n").slice(oldLines).join("\n");
			console.log(
				"resumed tool calls:",
				[...resumed.matchAll(/"type":"toolCall"[^}]*?"name":"([a-z_]+)"/gu)].map((m) => m[1]),
			);
			assert.doesNotMatch(
				resumed,
				/"type":"toolCall"[^}]*?"name":"(crew_list|captain_list|ask_captain)"/u,
				"the model used the new names",
			);
		} finally {
			await c.stop();
			await helm.stop();
		}
	});

	it("thread: THREADS.md is injected and ask_agent reaches helmd", async () => {
		const helm = await startTestHelm();
		writeFileSync(
			join(helm.home, "agents", "board", "drive", "THREADS.md"),
			"# Thread rules\n\n- The secret word for this agent is HERON. Put it in every report.\n",
		);
		const c = child(helm, "thread");
		try {
			await c.start();
			const run = await ask(
				c,
				"Do not use any tool except ask_agent. Call ask_agent once with the question 'Which branch should I use?'. Then end your turn with one short sentence.",
			);
			console.log("thread reply:", run.text);
			const call = helm.calls.find((x) => x.method === "thread.ask");
			assert.ok(call, "ask_agent reached helmd as thread.ask");
			assert.equal(call.threadId, "board-1");
			const session = readFileSync(c.options.sessionFile, "utf8");
			assert.match(session, /<helm_thread>/);
			assert.match(session, /HERON/);
			assert.match(session, /Find why the e2e login test flakes/);
		} finally {
			await c.stop();
			await helm.stop();
		}
	});

	it("launcher: starts helmd and continues one Dispatch session", async () => {
		const { home, cleanup } = tempHome("helm-dispatch-");
		const env = { ...testEnv(home), HELM_PI_BIN: PI };
		const paths = helmPaths(home, env);
		writeFileSync(
			paths.config,
			JSON.stringify({
				models: { dispatch: LIVE_MODEL },
				pi: {
					extraArgs: [
						...HERMETIC,
						"--no-extensions",
						...LIVE_PROVIDER_ARGS,
						...LIVE_PROVIDER_ARGS,
						"--thinking",
						"off",
					],
				},
			}),
		);
		const helm = (args: string[]) =>
			new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
				const proc = execFile(process.execPath, [BIN, ...args], { env, timeout: 120_000 }, (error, stdout, stderr) =>
					resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
				);
				// pi in print mode reads piped stdin until EOF before it starts
				proc.stdin?.end();
			});
		try {
			const one = await helm(["--", "-p", "Remember the code word PELICAN-7. Reply with exactly: Noted."]);
			console.log("dispatch 1:", one.code, one.stdout.trim(), one.stderr.trim());
			assert.equal(one.code, 0);
			const two = await helm(["--", "-p", "What was the code word? Reply with just the code word."]);
			console.log("dispatch 2:", two.code, two.stdout.trim(), two.stderr.trim());
			assert.match(two.stdout, /PELICAN-7/);
			const sessions = readdirSync(paths.dispatchSessions, { recursive: true }).filter((f) =>
				String(f).endsWith(".jsonl"),
			);
			assert.equal(sessions.length, 1, `one Dispatch session (${sessions.join(", ")})`);
			const status = await helm(["daemon", "status"]);
			assert.equal(status.code, 0, "the launcher started helmd");
		} finally {
			const stop = await helm(["daemon", "stop"]);
			console.log("stop:", stop.stdout.trim());
			cleanup();
		}
	});
});
