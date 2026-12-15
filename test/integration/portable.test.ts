/**
 * Portable agents end to end (P0-17): three machines (temp Helm homes sharing one state repo), real
 * helmd plugins (lease, secrets, handover, history), Pi played by a `FakePiWorld`, 1Password by the
 * fake `op` (test/fixtures/fake-op.ts), one per machine with its own vault values and lock state.
 *
 * The run: an agent is created on alpha under a restricted profile (`work`: alpha and beta only,
 * its secrets in 1Password). gamma never gets it (the sparse set leaves it out; release and acquire
 * refuse). beta refuses to take it while its 1Password is locked, takes it once unlocked, and runs
 * the thread on its own checkout with its own secret values; then the agent goes back to alpha.
 * Each move rewrites the thread's worktree and session cwd and resumes it with a `[helm]` note.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { historyPlugin } from "../../src/daemon/history/index.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { mailPlugin } from "../../src/daemon/mail/index.ts";
import { secretsPlugin } from "../../src/daemon/secrets/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { readSessionCwd } from "../../src/pi-child/session-cwd.ts";
import type { HelmError } from "../../src/protocol/errors.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { profileAgentDir, readProfiles, writeProfiles } from "../../src/store/profiles.ts";
import { installFakeOp } from "../fixtures/fake-op.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "../supervisor/harness.ts";

const REMOTE_URL = "https://example.test/acme/proj.git";
const REMOTE_ID = "example.test/acme/proj";
const LINEAR = "op://Work/Linear/token";
const ANTHROPIC = "op://Work/Anthropic/key";

interface Box {
	ctx: StateContext;
	/** The fake op's state file (vault values, lock state) for this machine. */
	opState: string;
	/** This machine's checkout of the project. */
	project: string;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	}).trim();
}

function setOp(box: Box, mode: "ok" | "locked", tag: string): void {
	writeFileSync(
		box.opState,
		JSON.stringify({ mode, secrets: { [LINEAR]: `linear-${tag}`, [ANTHROPIC]: `sk-ant-${tag}` } }),
	);
}

async function refused(promise: Promise<unknown>, pattern: RegExp): Promise<HelmError> {
	try {
		await promise;
	} catch (error) {
		const e = error as HelmError;
		assert.match(e.message, pattern);
		return e;
	}
	assert.fail("expected a refusal");
}

/** Threads whose task or message says "steps" run long tool steps; everything else answers at once. */
function stepWorld(): FakePiWorld {
	return new FakePiWorld({
		respond: ({ text, child }) =>
			roleOf(child) === "thread" && text.includes("steps")
				? { text: "all steps done", toolSteps: 400, delayMs: 50 }
				: `ok: ${text.slice(0, 24)}`,
	});
}

describe("portable agents: three machines end to end", () => {
	const dirs = tempHome("helm-portable-");
	const open: Harness[] = [];
	afterEach(async () => {
		for (const h of open.splice(0)) await h.close();
	});
	after(() => dirs.cleanup());

	const root = dirs.home;
	const bare = join(root, "proj.git");

	/** A machine: its Helm home, machine.json, fake op, its own checkout mapped in config.local.json. */
	function box(id: string): Box {
		const home = join(root, id, "helm");
		mkdirSync(home, { recursive: true });
		const machine: Machine = { id, name: id, platform: "linux", createdAt: "2026-01-01T00:00:00.000Z" };
		writeFileSync(join(home, "machine.json"), JSON.stringify(machine));
		const opDir = join(root, id, "bin");
		mkdirSync(opDir, { recursive: true });
		const bin = installFakeOp(opDir);
		const opState = join(root, id, "op.json");
		const project = join(root, id, "code", "proj");
		mkdirSync(dirname(project), { recursive: true });
		execFileSync("git", ["clone", "--quiet", bare, project]);
		git(project, "remote", "remove", "origin");
		git(project, "config", `url.${bare}.insteadOf`, REMOTE_URL);
		git(project, "remote", "add", "origin", REMOTE_URL);
		git(project, "fetch", "-q", "origin");
		writeFileSync(
			join(home, "config.local.json"),
			JSON.stringify({
				projects: { [REMOTE_ID]: project },
				secrets: { providers: { op: { bin, cacheTtlMs: 0 } } },
			}),
		);
		const env = {
			...testEnv(home),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			FAKE_OP_STATE: opState,
		};
		const b: Box = { ctx: { home, env, machine }, opState, project };
		setOp(b, "ok", id);
		return b;
	}

	async function helmd(b: Box, now: () => Date): Promise<Harness> {
		const h = await boot(b.ctx.home, {
			world: stepWorld(),
			plugin: { now, schedulerTickMs: 60_000 },
			plugins: [
				leasePlugin({ env: b.ctx.env }),
				secretsPlugin({ env: b.ctx.env, homeDir: root }),
				handoverPlugin({ env: b.ctx.env }),
				mailPlugin({ env: b.ctx.env, pollMs: 200 }),
				historyPlugin({ intervalMs: 0, settleDelayMs: 20 }),
			],
		});
		open.push(h);
		return h;
	}

	/** The newest thread child of `threadId`, and its environment. */
	function childEnv(h: Harness, threadId: string): Record<string, string> {
		const child = [...h.world.children].reverse().find((c) => c.options.env?.HELM_THREAD_ID === threadId);
		return child?.options.env ?? {};
	}

	function profileAuth(b: Box): Record<string, { key?: string }> {
		const dir = profileAgentDir(helmPaths(b.ctx.home), "work", b.ctx.env);
		return JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
	}

	/** Write the session file the fake Pi does not keep (header cwd + one message), as Pi would. */
	function writeSession(file: string, cwd: string, text: string): void {
		mkdirSync(dirname(file), { recursive: true });
		const header = { type: "session", version: 3, id: "s1", timestamp: "2026-03-02T08:32:00.000Z", cwd };
		const message = {
			type: "message",
			id: "e1",
			timestamp: "2026-03-02T08:32:01.000Z",
			message: { role: "user", content: [{ type: "text", text }] },
		};
		writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
	}

	async function movedNote(h: Harness, sessionFile: string, from: string, to: string): Promise<void> {
		const note = new RegExp(`moved from machine ${from} to machine ${to}`);
		await waitFor(() => h.world.history(sessionFile).some((x) => x.role === "user" && note.test(x.text)), 10_000);
	}

	// One long scenario (three helmds, dozens of git fetches and pushes): about 17 s alone, past the
	// suite's 30 s default when the whole suite runs in parallel.
	it("restricted profile, refusals, secrets from op, handover both ways", { timeout: 120_000 }, async () => {
		// The project, and its bare remote every machine's checkout pushes to.
		const seed = join(root, "seed");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
		mkdirSync(seed, { recursive: true });
		git(seed, "init", "-q", "--initial-branch=main");
		writeFileSync(join(seed, "README.md"), "hi\n");
		git(seed, "add", ".");
		git(seed, "commit", "-q", "-m", "init");
		git(seed, "push", "-q", bare, "main");

		const alpha = box("alpha");
		const beta = box("beta");
		const gamma = box("gamma");

		// The state repo: alpha makes it with the `work` profile (alpha and beta only, secrets in op).
		const paths = helmPaths(alpha.ctx.home);
		const registry = readProfiles(paths);
		const at = "2026-01-01T00:00:00.000Z";
		writeProfiles(paths, {
			...registry,
			profiles: [
				...registry.profiles,
				{
					id: "work",
					name: "Work",
					createdAt: at,
					updatedAt: at,
					machinePolicy: { mode: "allow", machines: ["alpha", "beta"] },
					secrets: { LINEAR_TOKEN: LINEAR, ANTHROPIC_API_KEY: ANTHROPIC },
				},
			],
		});
		const state = join(root, "state.git");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", state], { env: alpha.ctx.env });
		await stateInit(alpha.ctx, { remote: state });
		await stateSync(alpha.ctx);
		await stateClone(beta.ctx, state);
		await stateClone(gamma.ctx, state);

		// ---- alpha: the agent, a thread mid-run with its secrets from alpha's 1Password.
		const now = () => new Date("2026-03-02T08:00:00Z");
		const A = await helmd(alpha, now);
		await A.client.request("agent.create", { name: "Board", purpose: "p", projectDir: alpha.project, profile: "work" });
		await waitFor(() => A.supervisor.thread("board-agent").state === "idle", 10_000);
		const { thread: started } = await A.client.request("thread.start", {
			agentId: "board",
			name: "Work",
			task: "do the steps",
		});
		const id = started.id;
		const worktreeA = started.worktree?.path ?? "";
		await waitFor(() => A.ctx.store.getThread(id)?.state === "running");
		assert.equal(childEnv(A, id).LINEAR_TOKEN, "linear-alpha");
		assert.equal(profileAuth(alpha).anthropic?.key, "sk-ant-alpha", "an _API_KEY secret becomes the profile's login");
		writeSession(started.sessionFile, worktreeA, "plan the zebracorn migration");
		writeFileSync(join(worktreeA, "work.txt"), "from alpha\n");

		// ---- gamma: not in the policy. Its checkout leaves the agent out; release and acquire refuse.
		await refused(
			A.client.request("handover.release", { agentId: "board", to: "gamma", interrupt: true }),
			/may run only on alpha, beta, not on gamma/,
		);
		assert.equal(A.ctx.store.getThread(id)?.state, "running", "a refused release changes nothing");
		await stateSync(alpha.ctx); // the agent is in the state repo now
		const G = await helmd(gamma, now);
		const policy = await refused(
			G.client.request("handover.acquire", { agentId: "board" }),
			/cannot run on this machine \(gamma\)/,
		);
		assert.equal((policy.data as { reason: string }).reason, "policy");
		assert.equal(G.ctx.store.getAgent("board"), undefined);
		assert.equal(existsSync(join(gamma.ctx.home, "agents", "board")), false, "gamma's checkout has no files of it");

		// ---- alpha → beta, beta's 1Password locked first: refused, the lease stays.
		const released = await A.client.request("handover.release", { agentId: "board", to: "beta", interrupt: true });
		assert.deepEqual(released.paused, [id]);
		const B = await helmd(beta, now);
		setOp(beta, "locked", "beta");
		const locked = await refused(B.client.request("handover.acquire", { agentId: "board" }), /not ready/);
		assert.equal((locked.data as { reason: string }).reason, "not-ready");
		assert.match((locked.data as { problems: string[] }).problems.join("; "), /secret provider op is not ready/);
		assert.equal((await B.client.request("lease.status", { agentId: "board", fetch: true })).leases[0]?.role, "free");

		// Unlocked: beta takes it on its own checkout, its own secrets, a rewritten session cwd.
		setOp(beta, "ok", "beta");
		const toBeta = await B.client.request("handover.acquire", { agentId: "board" });
		assert.equal(toBeta.from, "alpha");
		assert.deepEqual(toBeta.project, { status: "ok", dir: beta.project, remote: REMOTE_ID });
		assert.deepEqual(toBeta.resumed, [id]);
		const onB = B.ctx.store.getThread(id);
		const worktreeB = join(beta.ctx.home, "worktrees", "board", "work");
		assert.equal(onB?.cwd, worktreeB);
		assert.equal(onB?.worktree?.repo, beta.project);
		assert.equal(readFileSync(join(worktreeB, "work.txt"), "utf8"), "from alpha\n");
		assert.equal(readSessionCwd(onB?.sessionFile ?? ""), worktreeB);
		await movedNote(B, onB?.sessionFile ?? "", "alpha", "beta");
		assert.equal(childEnv(B, id).LINEAR_TOKEN, "linear-beta", "secrets resolve on the machine that runs it");
		assert.equal(profileAuth(beta).anthropic?.key, "sk-ant-beta");
		assert.ok(
			B.world.children.every((c) => c.options.cwd !== worktreeA),
			"no Pi runs in alpha's path on beta",
		);
		await waitFor(async () => {
			const found = await B.client.request("history.search", { query: "zebracorn" });
			return found.hits.some((hit) => hit.threadId === id);
		});
		await refused(A.client.request("thread.send", { threadId: id, text: "hi" }), /handed over|runs on/);

		// ---- beta → alpha, with the thread busy again.
		await waitFor(() => B.ctx.store.getThread(id)?.state === "idle", 10_000);
		await B.client.request("thread.send", { threadId: id, text: "more steps please" });
		await waitFor(() => B.ctx.store.getThread(id)?.state === "running");
		writeFileSync(join(worktreeB, "work.txt"), "from beta\n");
		const back = await B.client.request("handover.release", { agentId: "board", to: "alpha", interrupt: true });
		assert.ok(back.paused.includes(id), back.paused.join(", "));
		const toAlpha = await A.client.request("handover.acquire", { agentId: "board" });
		assert.equal(toAlpha.from, "beta");
		assert.equal(toAlpha.lease.lease?.holder, "alpha");
		assert.ok(toAlpha.resumed.includes(id), toAlpha.resumed.join(", "));
		const onA = A.ctx.store.getThread(id);
		assert.equal(onA?.cwd, worktreeA);
		assert.equal(onA?.worktree?.repo, alpha.project);
		assert.equal(readFileSync(join(worktreeA, "work.txt"), "utf8"), "from beta\n");
		assert.equal(readSessionCwd(onA?.sessionFile ?? ""), worktreeA);
		await movedNote(A, onA?.sessionFile ?? "", "beta", "alpha");
		assert.equal(childEnv(A, id).LINEAR_TOKEN, "linear-alpha");
		const sent = await A.client.request("thread.send", { threadId: id, text: "welcome back" });
		assert.ok(sent.delivery);
		await refused(B.client.request("thread.send", { threadId: id, text: "hi" }), /handed over|runs on/);
	});
});
