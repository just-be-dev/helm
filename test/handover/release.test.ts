/**
 * `handover.release` (portable agents P0-11): a running thread is stopped and paused, its worktree
 * branch `wip:` committed and pushed to the project's (bare) remote, the waiting messages written
 * into `handover.json`, the state repo synced, the lease released with `handoverTo`; afterwards the
 * lease gate keeps thread sends, agent sends and the scheduler off this machine. A target outside
 * the profile's machine policy is refused before anything changes.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { LeaseService } from "../../src/daemon/lease/service.ts";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import type { HandoverFile } from "../../src/daemon/handover/release.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { readProfiles, writeProfiles } from "../../src/store/profiles.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "../supervisor/harness.ts";

function gitEnv(home: string): NodeJS.ProcessEnv {
	return { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function context(home: string, id: string): StateContext {
	mkdirSync(home, { recursive: true });
	const m: Machine = { id, name: id, platform: "linux", createdAt: "2026-01-01T00:00:00.000Z" };
	writeFileSync(join(home, "machine.json"), JSON.stringify(m));
	return { home, env: gitEnv(home), machine: m };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	}).trim();
}

async function rejects(promise: Promise<unknown>, pattern: RegExp): Promise<HelmError> {
	try {
		await promise;
	} catch (error) {
		const e = error as HelmError;
		assert.equal(e.code, ErrorCode.InvalidState, e.message);
		assert.match(e.message, pattern);
		return e;
	}
	assert.fail("expected a rejection");
}

/** Threads whose task says "steps" run long tool steps; everything else answers at once. */
function stepWorld(): FakePiWorld {
	return new FakePiWorld({
		respond: ({ text, child }) =>
			roleOf(child) === "thread" && text.includes("steps")
				? { text: "all steps done", toolSteps: 50, delayMs: 80 }
				: `ok: ${text.slice(0, 24)}`,
	});
}

describe("handover.release", () => {
	const dirs = tempHome("helm-handover-");
	let h: Harness | undefined;
	let n = 0;
	afterEach(async () => {
		await h?.close();
		h = undefined;
	});
	after(() => dirs.cleanup());

	/** A state remote shared by alpha (the target) and beta (helmd under test), and a project with a bare remote. */
	async function setup(): Promise<{ a: StateContext; b: StateContext; project: string; projectRemote: string }> {
		const root = join(dirs.home, `case-${++n}`);
		const remote = join(root, "state.git");
		const a = context(join(root, "a"), "alpha");
		const b = context(join(root, "b"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		await stateInit(a, { remote });
		await stateSync(a);
		await stateClone(b, remote);

		const projectRemote = join(root, "proj.git");
		const project = join(root, "proj");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", projectRemote]);
		mkdirSync(project);
		git(project, "init", "-q", "--initial-branch=main");
		writeFileSync(join(project, "README.md"), "hi\n");
		git(project, "add", ".");
		git(project, "commit", "-q", "-m", "init");
		git(project, "remote", "add", "origin", projectRemote);
		git(project, "push", "-q", "origin", "main");

		// The agent's profile (main) may run on beta and alpha only.
		const paths = helmPaths(b.home);
		const registry = readProfiles(paths);
		writeProfiles(paths, {
			...registry,
			profiles: registry.profiles.map((p) =>
				p.id === registry.defaultId ? { ...p, machinePolicy: { mode: "allow", machines: ["beta", "alpha"] } } : p,
			),
		});
		return { a, b, project, projectRemote };
	}

	async function start(b: StateContext, project: string, now: () => Date): Promise<{ h: Harness; thread: string }> {
		const harness = await boot(b.home, {
			world: stepWorld(),
			plugin: { now, schedulerTickMs: 60_000 },
			plugins: [leasePlugin({ env: b.env }), handoverPlugin({ env: b.env })],
		});
		await harness.client.request("agent.create", { name: "Board", purpose: "p", projectDir: project });
		await waitFor(() => harness.supervisor.thread("board-agent").state === "idle");
		const { thread } = await harness.client.request("thread.start", {
			agentId: "board",
			name: "Work",
			task: "do the steps",
		});
		assert.equal(thread.worktree?.branch, "helm/board/work");
		await waitFor(() => harness.ctx.store.getThread(thread.id)?.state === "running");
		return { h: harness, thread: thread.id };
	}

	it("stops the running turn, pushes the branch, syncs state, releases the lease; then the gate holds", async () => {
		const { a, b, project, projectRemote } = await setup();
		let now = new Date("2026-03-02T08:00:00Z");
		const started = await start(b, project, () => now);
		h = started.h;
		const id = started.thread;
		const worktree = h.ctx.store.getThread(id)?.worktree?.path ?? "";
		writeFileSync(join(worktree, "work.txt"), "half done\n");

		const agent = await h.child("agent", "board-agent");
		await agent.request("schedule.set", { task: "Check CI", spec: { kind: "interval", everyMinutes: 30 } });
		const queued = await h.client.request("thread.send", { threadId: id, text: "also this" });
		assert.ok(queued.delivery);

		const result = await h.client.request("handover.release", { agentId: "board", to: "alpha", interrupt: true });
		assert.equal(result.from, "beta");
		assert.equal(result.to, "alpha");
		assert.deepEqual(result.paused, [id]);
		assert.deepEqual(result.warnings, []);

		// The running thread: stopped and paused for the target to resume; no Pi process left.
		const thread = h.ctx.store.getThread(id);
		assert.equal(thread?.state, "paused");
		assert.equal(thread?.pause?.reason, "restart");
		assert.deepEqual(h.supervisor.busyThreads(), []);
		assert.deepEqual(h.world.live(), [], "every Pi process of the agent stopped");

		// The branch: a wip commit of the uncommitted file, pushed to the project's remote.
		const branch = result.branches.find((x) => x.threadId === id);
		assert.ok(branch);
		assert.equal(branch.branch, "helm/board/work");
		assert.equal(branch.wip, true);
		assert.equal(branch.pushed, true);
		assert.equal(git(projectRemote, "rev-parse", "refs/heads/helm/board/work"), branch.commit);
		assert.match(git(projectRemote, "log", "-1", "--format=%s", "helm/board/work"), /^wip: handover of /);
		assert.equal(git(projectRemote, "show", "helm/board/work:work.txt"), "half done");
		assert.equal(git(worktree, "status", "--porcelain"), "");

		// The lease: released, handed to alpha; the state (handover.json, the paused thread) reached alpha.
		assert.equal(result.lease.role, "free");
		assert.equal(result.lease.lease?.holder, "beta");
		assert.equal(result.lease.lease?.handoverTo, "alpha");
		assert.ok(result.state.pushed >= 1);
		await stateSync(a);
		const handover = JSON.parse(readFileSync(join(a.home, "agents", "board", "handover.json"), "utf8")) as HandoverFile;
		assert.equal(handover.from, "beta");
		assert.equal(handover.to, "alpha");
		assert.deepEqual(handover.paused, [id]);
		assert.equal(result.pendingMessages, 1);
		// The agent's note about the user's message to its thread was waiting (deferred): it travels.
		assert.match(handover.pending["board-agent"]?.deferred[0]?.text ?? "", /wrote to .* directly: also this/);
		assert.equal(
			existsSync(join(b.home, "agents", "board", "pending", "board-agent.json")),
			false,
			"taken out of this machine's pending",
		);
		const sa = new LeaseService({
			home: a.home,
			env: a.env,
			machine: a.machine,
			clock: new ManualClock(Date.now()),
			log: createMemoryLogger(),
		});
		await sa.refresh();
		assert.equal(sa.view("board").lease?.handoverTo, "alpha");

		// The gate: thread sends, agent sends and the scheduler stay off this machine.
		const refused = await rejects(
			h.client.request("thread.send", { threadId: id, text: "more" }),
			/handed over to machine alpha/,
		);
		assert.equal((refused.data as { reason: string }).reason, "lease");
		await rejects(h.client.request("agent.send", { agentId: "board", text: "hi" }), /handed over to machine alpha/);
		now = new Date("2026-03-02T09:31:00Z");
		await h.scheduler.tick();
		assert.equal(h.eventsOf("schedule.fired").length, 0, "no schedule fires on a machine that handed the agent over");
		await rejects(
			h.client.request("handover.release", { agentId: "board", to: "alpha" }),
			/handed over to machine alpha/,
		);
	});

	it("refuses a target the profile policy does not allow, before anything changes", async () => {
		const { b, project, projectRemote } = await setup();
		const started = await start(b, project, () => new Date());
		h = started.h;
		const refused = await rejects(
			h.client.request("handover.release", { agentId: "board", to: "gamma", interrupt: true }),
			/may run only on beta, alpha, not on gamma/,
		);
		assert.deepEqual(refused.data, { reason: "policy", agentId: "board", profile: "main", machine: "gamma" });
		assert.equal(h.ctx.store.getThread(started.thread)?.state, "running");
		assert.equal(h.ctx.store.getThread(started.thread)?.pause, undefined);
		assert.equal(git(projectRemote, "branch", "--list", "helm/board/work"), "");
		const sent = await h.client.request("thread.send", { threadId: started.thread, text: "still here" });
		assert.ok(sent.delivery);
	});

	it("a failed push cancels the handover: the thread resumes here and the lease stays", async () => {
		const { b, project, projectRemote } = await setup();
		const started = await start(b, project, () => new Date());
		h = started.h;
		rmSync(projectRemote, { recursive: true, force: true });
		await assert.rejects(
			h.client.request("handover.release", { agentId: "board", to: "alpha", interrupt: true }),
			(e: HelmError) => e.code === ErrorCode.Unavailable && /cannot push helm\/board\/work/.test(e.message),
		);
		assert.equal(h.supervisor.isHandingOver("board"), false);
		// Resumed here: the resume note gets a quick answer, so the run may be over by the next poll.
		await waitFor(() => {
			const t = h?.ctx.store.getThread(started.thread);
			return t && t.pause === undefined && (t.state === "running" || t.state === "idle");
		});
		const status = await h.client.request("lease.status", { agentId: "board", fetch: false });
		assert.equal(status.leases[0]?.role, "holder");
		assert.equal(existsSync(join(b.home, "agents", "board", "handover.json")), false);
		const sent = await h.client.request("thread.send", { threadId: started.thread, text: "still here" });
		assert.ok(sent.delivery);
	});
});
