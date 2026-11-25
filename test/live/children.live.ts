/**
 * Live checks of what the review fixed but only tested with fakes (not part of `mise run check`;
 * run with `mise run test:live`). helmd runs as its own process, started by `bin/helm daemon start`
 * like a user's would be; two or three short anthropic/claude-haiku-4-5 calls, lean children.
 *
 * 1. Git variables: helmd is started with GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE pointing at a
 *    decoy repository (as when `helm` runs from a git hook or an editor's terminal). The crew
 *    worktree is still made in the captain's project, and a crew thread's own `git` commands see
 *    its worktree, not the decoy, which stays untouched.
 * 2. `helm open` under a terminal: SIGTERM and then SIGHUP sent to `helm open` reach the
 *    interactive Pi, which exits, and the thread goes back to helmd (no hold left, no Pi left).
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findPi } from "../../src/cli/pi.ts";
import { HelmClient } from "../../src/client/index.ts";
import type { HelmConfigFile, Thread } from "../../src/protocol/index.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { sleep, tempHome, testEnv } from "../helpers.ts";

/** Poll an async check until it returns a truthy value. */
async function waitFor<T>(
	check: () => Promise<T | undefined | false> | T | undefined | false,
	timeoutMs: number,
	stepMs = 200,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await sleep(stepMs);
	}
	throw new Error("waitFor timed out");
}

const BIN = fileURLToPath(new URL("../../bin/helm", import.meta.url));
const HAIKU = "anthropic/claude-haiku-4-5";
const LEAN = ["--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--no-prompt-templates"];

const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } }).trim();

function makeRepo(dir: string, file: string): void {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	writeFileSync(join(dir, file), "hi\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
}

function helm(env: NodeJS.ProcessEnv, ...args: string[]): string {
	return execFileSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Pids of processes whose command line contains `needle`. */
function processesWith(needle: string): number[] {
	const out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
	return out
		.split("\n")
		.filter((l) => l.includes(needle) && !l.includes("ps -axo"))
		.map((l) => Number.parseInt(l.trim(), 10))
		.filter(Number.isFinite);
}

describe("children against the real pi, helmd as its own process", () => {
	let home: string;
	let cleanup: () => void;
	let env: NodeJS.ProcessEnv;
	let client: HelmClient | undefined;
	let crew: Thread;

	before(() => {
		({ home, cleanup } = tempHome("helm-live-ch-"));
	});
	after(async () => {
		await client?.close();
		try {
			helm(env, "daemon", "stop", "--force");
		} catch {
			// not running
		}
		cleanup();
	});

	it("strips GIT_DIR and friends: the worktree and the crew's git use the project, the decoy is untouched", async () => {
		const project = join(home, "project");
		const decoy = join(home, "decoy");
		makeRepo(project, "app.txt");
		makeRepo(decoy, "decoy.txt");
		const decoyHead = git(decoy, "rev-parse", "HEAD");
		const config: HelmConfigFile = {
			models: { captain: HAIKU, crew: { coding: HAIKU, simple: HAIKU, trivial: HAIKU } },
			pi: { command: findPi(process.env).path, extraArgs: LEAN },
			limits: { idleStopSeconds: 600 },
		};
		writeFileSync(join(home, "config.json"), JSON.stringify(config));
		env = {
			...testEnv(home),
			GIT_DIR: join(decoy, ".git"),
			GIT_WORK_TREE: decoy,
			GIT_INDEX_FILE: join(decoy, ".git", "index"),
		};
		helm(env, "daemon", "start");
		client = await HelmClient.connect({ socketPath: helmPaths(home, env).socket, hello: { role: "cli" } });
		const { captain } = await client.request("captain.create", {
			name: "Probe",
			purpose: "A test captain. Do nothing unless asked.",
			projectDir: project,
			thinking: "off",
		});
		const started = await client.request("thread.start", {
			captainId: captain.id,
			name: "Git probe",
			kind: "trivial",
			thinking: "off",
			task: "Run exactly this one bash command and then reply with its output verbatim, nothing else: git rev-parse --show-toplevel; git branch --show-current; echo GIT_DIR=[$GIT_DIR]",
		});
		crew = started.thread;
		assert.equal(crew.worktree?.repo, realpathSync(project), "helmd's git made the worktree in the project");
		const thread = await waitFor(
			async () => {
				const t = (await client!.request("thread.get", { threadId: crew.id })).thread;
				return t.state !== "running" && t.lastReply ? t : undefined;
			},
			120_000,
			500,
		);
		console.log("crew reply:", JSON.stringify(thread.lastReply));
		assert.ok(
			thread.lastReply?.includes(realpathSync(crew.worktree!.path)) || thread.lastReply?.includes(crew.worktree!.path),
		);
		assert.ok(thread.lastReply?.includes(crew.worktree!.branch));
		assert.match(thread.lastReply ?? "", /GIT_DIR=\[\]/u);
		assert.equal(git(decoy, "rev-parse", "HEAD"), decoyHead);
		assert.equal(git(decoy, "branch", "--list", "helm/*"), "", "no branch in the decoy");
		assert.equal(git(decoy, "status", "--porcelain"), "");
		// Let the captain's report turn finish before the next test holds the thread.
		await waitFor(
			async () => (await client!.request("thread.get", { threadId: captain.threadId })).thread.state !== "running",
			120_000,
			500,
		);
	});

	for (const signal of ["SIGTERM", "SIGHUP"] as const) {
		it(`helm open passes ${signal} to Pi and gives the thread back`, async () => {
			assert.ok(client && crew, "the first test ran");
			// The captain's own thread: idle once its report turn is over (the crew thread may have been
			// archived or messaged by the captain meanwhile).
			const target = (await client.request("thread.get", { threadId: `${crew.captainId}-captain` })).thread;
			await waitFor(
				async () => (await client!.request("thread.get", { threadId: target.id })).thread.state === "idle",
				60_000,
				200,
			);
			// A terminal for the interactive Pi: script(1) gives it a pty.
			// script(1) gives Pi a pty; it needs a real pipe (not Node's socketpair) as its stdin.
			const term = spawn(
				"sh",
				["-c", 'sleep 600 | script -q /dev/null "$0" "$1" open "$2"', process.execPath, BIN, target.id],
				{ env: { ...env, TERM: "xterm-256color" }, stdio: ["ignore", "pipe", "pipe"], detached: true },
			);
			let output = "";
			term.stdout?.on("data", (d: Buffer) => {
				output += d.toString();
			});
			term.stderr?.on("data", (d: Buffer) => {
				output += d.toString();
			});
			try {
				const held = await waitFor(
					async () => (await client!.request("thread.get", { threadId: target.id })).thread.heldBy,
					30_000,
					200,
				);
				const pid = Number(/pid (\d+)/u.exec(held)?.[1]);
				assert.ok(pid > 0, `heldBy names the helm open process: ${held}`);
				await sleep(2000); // Pi is up
				assert.ok(processesWith(target.sessionFile).length > 0, "the interactive Pi has the session file");
				process.kill(pid, signal);
				await waitFor(
					async () => (await client!.request("thread.get", { threadId: target.id })).thread.heldBy === undefined,
					20_000,
					200,
				);
				await waitFor(() => processesWith(target.sessionFile).length === 0, 10_000, 200);
				const thread = (await client.request("thread.get", { threadId: target.id })).thread;
				console.log(`after ${signal}: state ${thread.state}, held ${thread.heldBy ?? "no"}`);
				assert.equal(thread.state, "idle");
			} catch (error) {
				console.log(
					`helm open output:\n${output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "gu"), "").slice(-2000)}`,
				);
				throw error;
			} finally {
				if (term.pid) process.kill(-term.pid, "SIGKILL"); // the whole group: sh, sleep, script
			}
		});
	}
});
