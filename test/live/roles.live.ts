/**
 * Live checks of WP5 against the real `pi` (not part of `mise run check`; run with
 * `mise run test:live`). About five short anthropic/claude-haiku-4-5 calls:
 *
 * 1. A captain child (HELM_ROLE=captain, the environment helmd gives children) against a helmd
 *    with test handlers: the captain prompt is in the session's system prompt and a tool call
 *    reaches helmd.
 * 2. A crew child: CREW.md is injected and ask_captain reaches helmd.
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
import { startTestHelm, type TestHelm } from "../captain/harness.ts";
import { tempHome, testEnv } from "../helpers.ts";

const PI = findPi(process.env).path;
const MODEL = { provider: "anthropic", id: "claude-haiku-4-5" };
const HERMETIC = ["--no-skills", "--no-context-files", "--no-mcp", "--no-prompt-templates"];
const BIN = fileURLToPath(new URL("../../bin/helm", import.meta.url));

function child(helm: TestHelm, role: "captain" | "crew"): RpcPiChild {
	const thread = role === "captain" ? helm.captain.threadId : helm.crewThread.id;
	const sessionFile = join(helm.home, "captains", "board", "sessions", `${thread}.jsonl`);
	return new RpcPiChild({
		command: PI,
		sessionFile,
		cwd: join(helm.home, "captains", "board", "drive"),
		model: MODEL,
		thinking: "off",
		// What helmd passes a child: the Helm extension with -e, and the child environment.
		extensions: [extensionEntryPath()],
		extraArgs: ["--no-extensions", ...HERMETIC],
		env: {
			HELM_ROLE: role,
			HELM_HOME: helm.home,
			HELM_SOCKET: "",
			HELM_THREAD_ID: thread,
			HELM_CAPTAIN_ID: "board",
			HELM_TOKEN: role === "captain" ? helm.captainToken : helm.crewToken,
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
	it("captain: the prompt is injected and a tool call reaches helmd", async () => {
		const helm = await startTestHelm({ projectDir: "/work/board" });
		const c = child(helm, "captain");
		try {
			await c.start();
			const run = await ask(
				c,
				"Call the crew_list tool once. Then answer in one sentence: what is your purpose, and what is the path of your Drive?",
			);
			console.log("captain reply:", run.text);
			assert.equal(run.errorMessage, undefined);
			const call = helm.calls.find((x) => x.method === "thread.list");
			assert.ok(call, "crew_list reached helmd as thread.list");
			assert.equal(call.role, "captain");
			assert.match(run.text, /inspector/i);
			const session = readFileSync(c.options.sessionFile, "utf8");
			assert.match(session, /<helm_captain>/);
			assert.match(session, /<captain_rules>/);
		} finally {
			await c.stop();
			await helm.stop();
		}
	});

	it("crew: CREW.md is injected and ask_captain reaches helmd", async () => {
		const helm = await startTestHelm();
		writeFileSync(
			join(helm.home, "captains", "board", "drive", "CREW.md"),
			"# Crew rules\n\n- The secret word for this captain is HERON. Put it in every report.\n",
		);
		const c = child(helm, "crew");
		try {
			await c.start();
			const run = await ask(
				c,
				"Do not use any tool except ask_captain. Call ask_captain once with the question 'Which branch should I use?'. Then end your turn with one short sentence.",
			);
			console.log("crew reply:", run.text);
			const call = helm.calls.find((x) => x.method === "crew.ask");
			assert.ok(call, "ask_captain reached helmd as crew.ask");
			assert.equal(call.threadId, "board-1");
			const session = readFileSync(c.options.sessionFile, "utf8");
			assert.match(session, /<helm_crew>/);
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
				models: { dispatch: "anthropic/claude-haiku-4-5" },
				pi: { extraArgs: [...HERMETIC, "--no-extensions", "--thinking", "off"] },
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
