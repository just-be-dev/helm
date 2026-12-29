/**
 * `handover.acquire` (portable agents P0-14), the round trip: helmd on machine alpha releases an
 * agent (`handover.release`), helmd on machine beta (a different Helm home, a different checkout
 * path of the project) acquires it. The thread is back with its worktree recreated from the pushed
 * branch, its paths and its session header's cwd rewritten, resumed with a `[helm]` note; the
 * waiting messages are restored; history is searchable; an overdue schedule fires once. Refusals
 * (profile policy, a machine not ready for the profile) leave the lease alone; a project with no
 * checkout here is reported and its thread stays paused.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { historyPlugin } from "../../src/daemon/history/index.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { readSessionCwd } from "../../src/pi-child/session-cwd.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { profileAgentDir, readProfiles, writeProfiles } from "../../src/store/profiles.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "../supervisor/harness.ts";

const REMOTE_URL = "https://example.test/acme/proj.git";
const REMOTE_ID = "example.test/acme/proj";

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

/** A checkout whose `origin` reads as a real remote (`example.test/acme/proj`) but is the bare repo `bare`. */
function useRemote(checkout: string, bare: string): void {
	git(checkout, "config", `url.${bare}.insteadOf`, REMOTE_URL);
	git(checkout, "remote", "add", "origin", REMOTE_URL);
}

/** Set the machine policy (and `extra` fields) of profile `id` (the default one when omitted), creating it when missing. */
function setPolicy(home: string, machines: string[], extra: Record<string, unknown> = {}, id?: string): void {
	const paths = helmPaths(home);
	const registry = readProfiles(paths);
	const target = id ?? registry.defaultId;
	const at = "2026-01-01T00:00:00.000Z";
	const profiles = registry.profiles.some((p) => p.id === target)
		? registry.profiles
		: [...registry.profiles, { id: target, name: target, createdAt: at, updatedAt: at }];
	writeProfiles(paths, {
		...registry,
		profiles: profiles.map((p) =>
			p.id === target
				? {
						id: p.id,
						name: p.name,
						createdAt: p.createdAt,
						updatedAt: p.updatedAt,
						machinePolicy: { mode: "allow", machines },
						...extra,
					}
				: p,
		),
	});
}

/** A login for `provider` in profile `id` on this machine (logins never travel). */
function login(ctx: StateContext, id: string, provider: string): void {
	const dir = profileAgentDir(helmPaths(ctx.home), id, ctx.env);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ [provider]: { type: "api_key", key: "k" } }));
}

async function refused(promise: Promise<unknown>, pattern: RegExp): Promise<HelmError> {
	try {
		await promise;
	} catch (error) {
		const e = error as HelmError;
		assert.equal(e.code, ErrorCode.InvalidState, e.message);
		assert.match(e.message, pattern);
		return e;
	}
	assert.fail("expected a refusal");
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

/**
 * Each case runs dozens of real git processes (state init, clones, pushes, a release and an acquire
 * that sync the state repo): under a loaded full run that alone can pass the default 30 s.
 */
const GIT_HEAVY = { timeout: 120_000 };
/** The same for a call: helmd syncs the state repo before it answers. */
const SLOW = { timeoutMs: 90_000 };

describe("handover.acquire", () => {
	const dirs = tempHome("helm-acquire-");
	const open: Harness[] = [];
	let n = 0;
	afterEach(async () => {
		for (const h of open.splice(0)) await h.close();
	});
	after(() => dirs.cleanup());

	interface Machines {
		a: StateContext;
		b: StateContext;
		/** alpha's checkout of the project, and its bare remote. */
		projA: string;
		bare: string;
		root: string;
	}

	async function setup(profile?: string): Promise<Machines> {
		const root = join(dirs.home, `case-${++n}`);
		const remote = join(root, "state.git");
		const a = context(join(root, "a"), "alpha");
		const b = context(join(root, "b"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		setPolicy(a.home, ["alpha", "beta"]);
		if (profile) setPolicy(a.home, ["alpha", "beta"], {}, profile);
		await stateInit(a, { remote });
		await stateSync(a);
		await stateClone(b, remote);

		const bare = join(root, "proj.git");
		const projA = join(root, "alpha-code", "proj");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
		mkdirSync(projA, { recursive: true });
		git(projA, "init", "-q", "--initial-branch=main");
		writeFileSync(join(projA, "README.md"), "hi\n");
		git(projA, "add", ".");
		git(projA, "commit", "-q", "-m", "init");
		useRemote(projA, bare);
		git(projA, "push", "-q", "origin", "main");
		return { a, b, projA, bare, root };
	}

	/** beta's own checkout of the project, mapped in its config.local.json. */
	function cloneOnBeta(m: Machines): string {
		const projB = join(m.root, "beta-src", "project-b");
		mkdirSync(dirname(projB), { recursive: true });
		execFileSync("git", ["clone", "--quiet", m.bare, projB]);
		git(projB, "remote", "remove", "origin");
		useRemote(projB, m.bare);
		git(projB, "fetch", "-q", "origin");
		writeFileSync(join(m.b.home, "config.local.json"), JSON.stringify({ projects: { [REMOTE_ID]: projB } }));
		return projB;
	}

	async function machine(ctx: StateContext, now: () => Date, world = new FakePiWorld()): Promise<Harness> {
		const h = await boot(ctx.home, {
			world,
			plugin: { now, schedulerTickMs: 60_000 },
			plugins: [
				leasePlugin({ env: ctx.env }),
				handoverPlugin({ env: ctx.env }),
				historyPlugin({ intervalMs: 0, settleDelayMs: 20 }),
			],
		});
		open.push(h);
		return h;
	}

	/** On alpha: the agent, a fired schedule, a running thread with a session file and a waiting message; then release to beta. */
	async function releasedFromAlpha(
		m: Machines,
		profile?: string,
	): Promise<{ A: Harness; thread: string; oldWorktree: string }> {
		if (profile) login(m.a, profile, "anthropic");
		let now = new Date("2026-03-02T08:00:00Z");
		const A = await machine(m.a, () => now, stepWorld());
		await A.client.request("agent.create", {
			name: "Board",
			purpose: "p",
			projectDir: m.projA,
			...(profile ? { profile } : {}),
		});
		await waitFor(() => A.supervisor.thread("board-agent").state === "idle");
		const agent = await A.child("agent", "board-agent");
		await agent.request("schedule.set", { task: "Check CI", spec: { kind: "interval", everyMinutes: 30 } });
		now = new Date("2026-03-02T08:31:00Z");
		await A.scheduler.tick();
		await A.event("schedule.fired");
		await waitFor(() => A.supervisor.thread("board-agent").state === "idle");

		const { thread } = await A.client.request("thread.start", { agentId: "board", name: "Work", task: "do the steps" });
		const oldWorktree = thread.worktree?.path ?? "";
		await waitFor(() => A.ctx.store.getThread(thread.id)?.state === "running");
		// The fake Pi keeps no session file: write one as Pi would (header with the cwd, one message).
		mkdirSync(dirname(thread.sessionFile), { recursive: true });
		writeFileSync(
			thread.sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-03-02T08:32:00.000Z", cwd: oldWorktree })}\n${JSON.stringify(
				{
					type: "message",
					id: "e1",
					timestamp: "2026-03-02T08:32:01.000Z",
					message: { role: "user", content: [{ type: "text", text: "plan the zebracorn migration" }] },
				},
			)}\n`,
		);
		writeFileSync(join(oldWorktree, "work.txt"), "half done\n");
		await A.client.request("thread.send", { threadId: thread.id, text: "also this" });
		const released = await A.client.request(
			"handover.release",
			{ agentId: "board", to: "beta", interrupt: true },
			SLOW,
		);
		assert.deepEqual(released.paused, [thread.id]);
		assert.equal(released.pendingMessages, 1);
		return { A, thread: thread.id, oldWorktree };
	}

	it("round trip: release on alpha, acquire on beta", GIT_HEAVY, async () => {
		const m = await setup();
		const projB = cloneOnBeta(m);
		let nowB = new Date("2026-03-02T10:30:00Z");
		const B = await machine(m.b, () => nowB);
		const { A, thread: id, oldWorktree } = await releasedFromAlpha(m);
		assert.equal(B.ctx.store.getAgent("board"), undefined, "beta has not pulled the agent yet");

		const result = await B.client.request("handover.acquire", { agentId: "board" }, SLOW);
		assert.equal(result.from, "alpha");
		assert.equal(result.to, "beta");
		assert.equal(result.lease.role, "holder");
		assert.equal(result.lease.lease?.holder, "beta");
		assert.equal(result.lease.lease?.handoverTo, undefined);
		assert.deepEqual(result.project, { status: "ok", dir: projB, remote: REMOTE_ID });
		assert.deepEqual(result.warnings, []);
		assert.equal(result.pendingMessages, 1);
		assert.deepEqual(result.resumed, [id]);

		// The agent and thread records point at beta's paths.
		assert.equal(B.ctx.store.getAgent("board")?.projectDir, projB);
		const thread = B.ctx.store.getThread(id);
		const worktree = join(m.b.home, "worktrees", "board", "work");
		assert.notEqual(worktree, oldWorktree);
		assert.equal(thread?.cwd, worktree);
		assert.deepEqual(thread?.worktree && { path: thread.worktree.path, repo: thread.worktree.repo }, {
			path: worktree,
			repo: projB,
		});
		assert.equal(thread?.sessionFile, join(m.b.home, "agents", "board", "sessions", `${id}.jsonl`));
		const entry = result.threads.find((t) => t.threadId === id);
		assert.equal(entry?.status, "resumed");
		assert.equal(entry?.worktreeCreated, true);

		// The worktree is recreated from the pushed branch (with the wip commit), the session's cwd rewritten.
		assert.equal(readFileSync(join(worktree, "work.txt"), "utf8"), "half done\n");
		assert.equal(git(worktree, "rev-parse", "--abbrev-ref", "HEAD"), "helm/board/work");
		assert.equal(readSessionCwd(thread?.sessionFile ?? ""), worktree);
		assert.equal(existsSync(join(m.b.home, "agents", "board", "handover.json")), false);

		// Resumed: its run continues on beta with the [helm] note, in beta's session path.
		await waitFor(() =>
			B.world
				.history(thread?.sessionFile ?? "")
				.some((x) => x.role === "user" && /moved from machine alpha to machine beta/.test(x.text)),
		);
		await waitFor(() => B.ctx.store.getThread(id)?.state === "idle");
		assert.equal(B.ctx.store.getThread(id)?.pause, undefined);
		assert.ok(
			B.world.children.every((c) => c.options.cwd !== oldWorktree),
			"no Pi runs in alpha's path",
		);

		// The overdue schedule (due 09:01, 09:31, 10:01 while handed over) fired once, not per missed run.
		await waitFor(() => B.eventsOf("schedule.fired").length === 1);
		nowB = new Date("2026-03-02T10:31:00Z");
		await B.scheduler.tick();
		assert.equal(B.eventsOf("schedule.fired").length, 1, "not fired again");
		assert.equal(A.eventsOf("schedule.fired").length, 1, "alpha did not fire it while beta held it");

		// History rebuilt for the agent: the session that came from alpha is searchable on beta.
		await waitFor(async () => {
			const found = await B.client.request("history.search", { query: "zebracorn" });
			return found.hits.some((hit) => hit.threadId === id);
		});

		// beta holds it now: sends work here; alpha is a viewer.
		const sent = await B.client.request("thread.send", { threadId: id, text: "next" });
		assert.ok(sent.delivery);
		await refused(B.client.request("handover.acquire", { agentId: "board" }, SLOW), /already runs on this machine/);
	});

	it(
		"background commands end on alpha and start again on beta; a once command is reported lost",
		GIT_HEAVY,
		async () => {
			const m = await setup();
			cloneOnBeta(m);
			const now = () => new Date("2026-03-02T10:30:00Z");
			const B = await machine(m.b, now);
			const A = await machine(m.a, now);
			await A.client.request("agent.create", { name: "Board", purpose: "p", projectDir: m.projA });
			await waitFor(() => A.supervisor.thread("board-agent").state === "idle");
			const { thread } = await A.client.request("thread.start", { agentId: "board", name: "Work", task: "go" });
			await waitFor(() => A.supervisor.thread(thread.id).state === "idle");
			await waitFor(() => existsSync(thread.worktree?.path ?? "") && A.supervisor.busyThreads().length === 0);
			const ran = join(m.root, "ran");
			const child = await A.child("thread", thread.id);
			const start = async (command: string, once?: boolean) =>
				(
					await child.request("background.start", {
						command,
						waitingOn: once ? "the deploy" : "the watch",
						...(once ? { once } : {}),
					})
				).background;
			const watch = await start(`echo "watch $$" >> ${ran}; sleep 60`);
			await start(`echo "deploy $$" >> ${ran}; sleep 61`, true);
			const lines = () => (existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []);
			await waitFor(() => lines().length === 2);
			await A.client.request("handover.release", { agentId: "board", to: "beta" }, SLOW);
			for (const line of lines()) assert.throws(() => process.kill(Number(line.split(" ")[1]), 0), `${line} is gone`);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			assert.equal(lines().length, 2, "alpha does not start them again");

			await B.client.request("handover.acquire", { agentId: "board" }, SLOW);
			await waitFor(() => lines().length === 3);
			assert.match(lines()[2] ?? "", /^watch/);
			const here = B.supervisor.thread(thread.id);
			assert.deepEqual(
				here.background?.map((b) => [b.id, b.restarts]),
				[[watch.id, undefined]],
			);
			const told = () => B.world.history(here.sessionFile).filter((x) => /was lost/.test(x.text) && x.role === "user");
			await waitFor(() => told().length === 1);
			assert.match(told()[0]?.text ?? "", /the deploy.*moves to another machine/s);
			assert.equal((await B.client.request("background.stop", { threadId: thread.id, id: watch.id })).stopped, true);
		},
	);

	async function releasedToBeta(): Promise<{ m: Machines; B: Harness; id: string }> {
		const m = await setup("work");
		const B = await machine(m.b, () => new Date("2026-03-02T09:00:00Z"));
		const { thread: id } = await releasedFromAlpha(m, "work");
		return { m, B, id };
	}

	it("refuses when the profile's policy does not allow this machine (lease untouched)", GIT_HEAVY, async () => {
		const { m, B } = await releasedToBeta();
		// Policy: the profile now allows alpha only. beta's checkout leaves the agent out; acquire refuses.
		setPolicy(m.a.home, ["alpha"], {}, "work");
		await stateSync(m.a);
		const policy = await refused(
			B.client.request("handover.acquire", { agentId: "board" }, SLOW),
			/cannot run on this machine \(beta\)/,
		);
		assert.equal((policy.data as { reason: string }).reason, "policy");
		const status = await B.client.request("lease.status", { agentId: "board", fetch: true });
		assert.equal(status.leases[0]?.role, "free");
		assert.equal(status.leases[0]?.lease?.holder, "alpha");
		assert.equal(B.ctx.store.getThread("board-agent"), undefined, "nothing of the agent runs on beta");
	});

	it("refuses when this machine is not ready for the profile (lease untouched)", GIT_HEAVY, async () => {
		const { m, B } = await releasedToBeta();
		// Readiness: allowed again, but the profile needs a secret provider and a login beta lacks.
		setPolicy(
			m.a.home,
			["alpha", "beta"],
			{
				secrets: { LINEAR_API_KEY: "op://Work/Linear/token" },
				logins: ["nope-provider"],
			},
			"work",
		);
		await stateSync(m.a);
		const notReady = await refused(
			B.client.request("handover.acquire", { agentId: "board" }, SLOW),
			/not ready for the profile/,
		);
		const data = notReady.data as { reason: string; problems: string[] };
		assert.equal(data.reason, "not-ready");
		assert.ok(
			data.problems.some((p) => /secret provider op is not enabled/.test(p)),
			data.problems.join("; "),
		);
		assert.ok(
			data.problems.some((p) => /nope-provider/.test(p)),
			data.problems.join("; "),
		);
		const status = await B.client.request("lease.status", { agentId: "board", fetch: true });
		assert.equal(status.leases[0]?.role, "free");
		assert.equal(B.supervisor.isHandingOver("board"), false);
	});

	it("reports a project with no checkout here; its thread stays paused", GIT_HEAVY, async () => {
		const { m, B, id } = await releasedToBeta();
		// Ready, but no checkout of the project on beta (nothing mapped): taken, project reported, thread stays paused.
		login(m.b, "work", "anthropic");
		renameSync(m.projA, `${m.projA}-elsewhere`); // alpha's path is not on beta (one disk in this test)
		const result = await B.client.request("handover.acquire", { agentId: "board" }, SLOW);
		assert.equal(result.lease.role, "holder");
		assert.equal(result.project.status, "missing");
		assert.equal(result.project.remote, REMOTE_ID);
		assert.match(result.project.message ?? "", /config\.local\.json/);
		const entry = result.threads.find((t) => t.threadId === id);
		assert.equal(entry?.status, "blocked");
		assert.match(entry?.error ?? "", /is not on this machine/);
		assert.deepEqual(result.resumed, []);
		assert.equal(B.ctx.store.getThread(id)?.state, "paused");
		assert.equal(B.ctx.store.getThread(id)?.pause?.reason, "restart");
		assert.ok(result.warnings.some((w) => w.includes(id)));
	});
});
