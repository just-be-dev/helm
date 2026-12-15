/**
 * Live handover (portable agents P0-17): a thread runs on the real Pi on machine alpha, is released
 * mid-run (`handover.release`, interrupt) and acquired on machine beta (another Helm home, another
 * checkout of the project). Checks what the fake world cannot: the real Pi resumes the session from
 * its rewritten header, gets the `[helm]` "moved machines" note, and runs its tools in beta's
 * worktree. Not part of `mise run check`; a few `HELM_LIVE_MODEL` (haiku) calls.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { findPi } from "../../src/cli/pi.ts";
import { HelmClient } from "../../src/client/index.ts";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { createMemoryLogger, type RunningDaemon, startDaemon } from "../../src/daemon/index.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { secretsPlugin } from "../../src/daemon/secrets/index.ts";
import { supervisorPlugin } from "../../src/daemon/supervisor/index.ts";
import { readSessionCwd } from "../../src/pi-child/session-cwd.ts";
import type { HelmConfigFile, HelmEvent } from "../../src/protocol/index.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { LIVE_MODEL, LIVE_PROVIDER_ARGS } from "./model.ts";

const REMOTE_URL = "https://example.test/acme/proj.git";
const REMOTE_ID = "example.test/acme/proj";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	}).trim();
}

interface Node {
	ctx: StateContext;
	daemon: RunningDaemon;
	client: HelmClient;
	events: HelmEvent[];
	logs: string[];
}

describe("handover on the real pi", () => {
	const dirs = tempHome("helm-live-handover-");
	const nodes: Node[] = [];
	after(async () => {
		for (const n of nodes) {
			await n.client.close().catch(() => undefined);
			await n.daemon.shutdown("test end").catch(() => undefined);
			if (process.env.HELM_LIVE_DEBUG) console.log(n.logs.join("\n"));
		}
		dirs.cleanup();
	});

	function context(id: string): StateContext {
		const home = join(dirs.home, id);
		mkdirSync(home, { recursive: true });
		const machine: Machine = { id, name: id, platform: process.platform, createdAt: "2026-01-01T00:00:00.000Z" };
		writeFileSync(join(home, "machine.json"), JSON.stringify(machine));
		const config: HelmConfigFile = {
			models: { agent: LIVE_MODEL, thread: { coding: LIVE_MODEL, simple: LIVE_MODEL, trivial: LIVE_MODEL } },
			pi: {
				command: findPi(process.env).path,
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
		return { home, env: { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, machine };
	}

	async function start(ctx: StateContext): Promise<Node> {
		const logger = createMemoryLogger();
		const daemon = await startDaemon({
			home: ctx.home,
			env: ctx.env,
			logger,
			plugins: [
				leasePlugin({ env: ctx.env }),
				supervisorPlugin({ htmlPreview: null }),
				secretsPlugin({ env: ctx.env }),
				handoverPlugin({ env: ctx.env }),
			],
		});
		const client = await HelmClient.connect({ socketPath: daemon.paths.socket, hello: { role: "dispatch" } });
		const events: HelmEvent[] = [];
		await client.subscribe({ sinceSeq: 0 }, (e) => events.push(e));
		const node = { ctx, daemon, client, events, logs: logger.lines };
		nodes.push(node);
		return node;
	}

	/** A checkout of `bare` at `dir` whose origin reads as the real-looking remote. */
	function checkout(bare: string, dir: string): string {
		mkdirSync(dirname(dir), { recursive: true });
		execFileSync("git", ["clone", "--quiet", bare, dir]);
		git(dir, "remote", "remove", "origin");
		git(dir, "config", `url.${bare}.insteadOf`, REMOTE_URL);
		git(dir, "remote", "add", "origin", REMOTE_URL);
		git(dir, "fetch", "-q", "origin");
		return dir;
	}

	it("a thread released mid-run on alpha resumes on beta in beta's worktree", async () => {
		const bare = join(dirs.home, "proj.git");
		const seed = join(dirs.home, "seed");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
		mkdirSync(seed, { recursive: true });
		git(seed, "init", "-q", "--initial-branch=main");
		writeFileSync(join(seed, "README.md"), "hi\n");
		git(seed, "add", ".");
		git(seed, "commit", "-q", "-m", "init");
		git(seed, "push", "-q", bare, "main");
		const a = context("alpha");
		const b = context("beta");
		const projA = checkout(bare, join(dirs.home, "alpha-code", "proj"));
		const projB = checkout(bare, join(dirs.home, "beta-src", "project-b"));
		writeFileSync(join(b.home, "config.local.json"), JSON.stringify({ projects: { [REMOTE_ID]: projB } }));
		const state = join(dirs.home, "state.git");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", state]);
		await stateInit(a, { remote: state });
		await stateSync(a);
		await stateClone(b, state);

		const A = await start(a);
		const B = await start(b);
		await A.client.request("agent.create", {
			name: "Board",
			purpose:
				"A test agent. Never start, stop, archive or message threads. Reply to reports with one word and no tools.",
			projectDir: projA,
			thinking: "off",
		});
		const { thread } = await A.client.request("thread.start", {
			agentId: "board",
			name: "Work",
			task: "Run this one bash command: `sleep 25; pwd`. Then reply with only the directory it printed.",
			kind: "trivial",
			thinking: "off",
		});
		const worktreeA = thread.worktree?.path ?? "";
		// Wait until the bash call runs, then hand the agent over mid-run.
		await waitFor(
			() => {
				try {
					return readFileSync(thread.sessionFile, "utf8").includes('"toolCall"');
				} catch {
					return false;
				}
			},
			90_000,
			200,
		);
		const released = await A.client.request("handover.release", { agentId: "board", to: "beta", interrupt: true });
		console.log("released:", JSON.stringify({ paused: released.paused, branches: released.branches }));
		assert.ok(released.paused.includes(thread.id));

		const acquired = await B.client.request("handover.acquire", { agentId: "board" });
		console.log(
			"acquired:",
			JSON.stringify({ project: acquired.project, threads: acquired.threads, warnings: acquired.warnings }),
		);
		assert.ok(acquired.resumed.includes(thread.id));
		const onB = await B.client.request("thread.read", { threadId: thread.id });
		const worktreeB = join(b.home, "worktrees", "board", "work");
		assert.equal(onB.thread.cwd, worktreeB);
		assert.equal(readSessionCwd(onB.thread.sessionFile), worktreeB);

		const reply = (await waitFor(
			() =>
				B.events.find((e) => e.type === "thread.reply" && e.threadId === thread.id && !e.aborted) as
					| Extract<HelmEvent, { type: "thread.reply" }>
					| undefined,
			150_000,
			200,
		)) as Extract<HelmEvent, { type: "thread.reply" }>;
		console.log("reply on beta:", JSON.stringify(reply.text));
		const read = await B.client.request("thread.read", { threadId: thread.id, transcript: true });
		const users = read.transcript?.items.filter((i) => i.role === "user").map((i) => i.text) ?? [];
		assert.ok(
			users.some((t) => /moved from machine alpha to machine beta/.test(t)),
			`the [helm] note arrived: ${JSON.stringify(users)}`,
		);
		// Tools ran on beta: a pwd after the move prints beta's worktree, never alpha's.
		const tools = (read.transcript?.items ?? []).filter((i) => i.role === "tool").map((i) => i.text);
		console.log("tool results:", JSON.stringify(tools));
		const afterNote = read.transcript?.items ?? [];
		const noteAt = afterNote.findIndex((i) => i.role === "user" && /moved from machine/.test(i.text));
		const later = afterNote
			.slice(noteAt + 1)
			.filter((i) => i.role === "tool")
			.map((i) => i.text);
		if (later.length > 0) {
			assert.ok(
				later.some((t) => t.includes(worktreeB)),
				`pwd on beta: ${JSON.stringify(later)}`,
			);
			assert.ok(later.every((t) => !t.includes(worktreeA)));
		} else {
			// It answered from history: ask for a fresh pwd.
			await B.client.request("thread.send", {
				threadId: thread.id,
				text: "Run `pwd` with bash now and reply with its output only.",
			});
			const second = await waitFor(
				() =>
					B.events.filter((e) => e.type === "thread.reply" && e.threadId === thread.id && !e.aborted)[1] as
						| Extract<HelmEvent, { type: "thread.reply" }>
						| undefined,
				120_000,
				200,
			);
			console.log("pwd on beta:", JSON.stringify(second?.text));
			assert.ok(second?.text.includes(worktreeB));
		}
	});
});
