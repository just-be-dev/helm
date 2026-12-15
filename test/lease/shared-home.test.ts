/**
 * A Helm home shared by two machines (the first real rehearsal's bug): `helm state init` claims
 * the leases of the first machine's agents, `helm state clone` fetches them, and a helmd that does
 * not hold an agent (another machine holds it, or nobody does) leaves it alone: no thread is
 * interrupted, no waiting message goes out, no schedule fires, its digest and work log are not
 * rewritten. `helm lease claim` takes the free leases on a home initialized before that, and an
 * agent created on a machine takes its lease there.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { LeaseService } from "../../src/daemon/lease/service.ts";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { savePending } from "../../src/daemon/supervisor/pending.ts";
import { workPlugin } from "../../src/daemon/work/index.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { helmPaths } from "../../src/store/paths.ts";
import { HelmStore } from "../../src/store/store.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

function gitEnv(home: string): NodeJS.ProcessEnv {
	return { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function context(home: string, id: string): StateContext {
	mkdirSync(home, { recursive: true });
	const m: Machine = { id, name: id, platform: "linux", createdAt: "2026-01-01T00:00:00.000Z" };
	writeFileSync(join(home, "machine.json"), JSON.stringify(m));
	return { home, env: gitEnv(home), machine: m };
}

function captureIO(env: NodeJS.ProcessEnv): CliIO & { out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	return { env, out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), readStdin: async () => "" };
}

async function cli(env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number; out: string; err: string }> {
	const io = captureIO(env);
	const code = await runCli(args, io);
	return { code, out: io.out.join(""), err: io.err.join("") };
}

const plugins = (env: NodeJS.ProcessEnv) => [leasePlugin({ env }), handoverPlugin({ env }), workPlugin()];

/** What another machine must not rewrite: the agent's digest, needs-you history, work log, threads, schedules. */
function agentFiles(home: string, agentId: string): Record<string, string | undefined> {
	const dir = join(home, "agents", agentId);
	const out: Record<string, string | undefined> = {};
	for (const f of [
		"drive/digest.json",
		"drive/DIGEST.md",
		"drive/RECENT.md",
		"work/summary.json",
		"needs-you-history.json",
		"work/log.jsonl",
		"threads.json",
		"schedules.json",
	]) {
		const path = join(dir, f);
		out[f] = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	}
	return out;
}

/**
 * Machine alpha's home: agents `ops` (a schedule, its agent thread left `running` as if helmd
 * stopped mid-turn) and `docs`. Returns the time the schedule is overdue at.
 */
async function alphaWithAgents(home: string, env: NodeJS.ProcessEnv): Promise<Date> {
	let now = new Date("2026-03-02T08:00:00Z");
	const h = await boot(home, { plugin: { now: () => now }, plugins: plugins(env) });
	try {
		await h.client.request("agent.create", { name: "Ops", purpose: "p", firstMessage: "hi" });
		await h.client.request("agent.create", { name: "Docs", purpose: "p" });
		await waitFor(() => h.supervisor.thread("ops-agent").state === "idle");
		await waitFor(() => h.supervisor.thread("docs-agent").state === "idle");
		const agent = await h.child("agent", "ops-agent");
		await agent.request("schedule.set", { task: "Check CI", spec: { kind: "interval", everyMinutes: 30 } });
		await h.client.request("digest.set", { agentId: "ops", digest: { headline: "on alpha" } });
		now = new Date("2026-03-02T08:01:00Z");
	} finally {
		await h.close();
	}
	const store = new HelmStore(helmPaths(home, env));
	store.updateThread("ops-agent", { state: "running" });
	return new Date("2026-03-03T09:00:00Z");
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

describe("a Helm home shared by two machines", () => {
	const dirs = tempHome("helm-shared-");
	let h: Harness | undefined;
	afterEach(async () => {
		await h?.close();
		h = undefined;
	});
	after(() => dirs.cleanup());

	it("init on alpha claims its agents; beta's helmd leaves them alone and creates its own", async () => {
		const remote = join(dirs.home, "remote1.git");
		const a = context(join(dirs.home, "a1"), "alpha");
		const b = context(join(dirs.home, "b1"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		const overdue = await alphaWithAgents(a.home, a.env);

		// `helm state init --remote` on alpha (helmd not running): every agent's lease, taken directly.
		const init = await cli(a.env, ["state", "init", "--remote", remote]);
		assert.equal(init.code, 0, init.err);
		assert.match(init.out, /docs: claimed \(epoch 1\)/);
		assert.match(init.out, /ops: claimed \(epoch 1\)/);
		// Again: idempotent.
		const again = await cli(a.env, ["state", "init", "--remote", remote]);
		assert.equal(again.code, 0, again.err);
		assert.match(again.out, /docs: already held here/);
		assert.match(again.out, /ops: already held here/);
		await stateSync(a);

		// `helm state clone` on beta fetches the leases before helmd starts.
		const clone = await cli(b.env, ["state", "clone", remote]);
		assert.equal(clone.code, 0, clone.err);
		const refs = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/helm/leases/"], {
			cwd: b.home,
			env: b.env,
			encoding: "utf8",
		});
		assert.deepEqual(refs.trim().split("\n").sort(), ["refs/helm/leases/docs", "refs/helm/leases/ops"]);

		// A message waiting on beta for ops (as after an earlier helmd there).
		savePending(new HelmStore(helmPaths(b.home, b.env)), "ops", "ops-agent", {
			inbox: [{ text: "stale", mode: "queue", source: "user", time: "2026-03-02T08:00:00.000Z" }],
			deferred: [],
			reports: [],
			inflight: [],
		});
		const before = { ops: agentFiles(b.home, "ops"), docs: agentFiles(b.home, "docs") };
		assert.ok(before.ops["drive/digest.json"]);
		assert.ok(before.ops["schedules.json"]);

		// beta's helmd, a day later (the schedule is overdue), with a fast scheduler tick.
		const world = new FakePiWorld();
		h = await boot(b.home, { world, plugin: { now: () => overdue, schedulerTickMs: 20 }, plugins: plugins(b.env) });
		await h.scheduler.tick();
		await new Promise((r) => setTimeout(r, 300));

		assert.equal(h.supervisor.thread("ops-agent").state, "running", "alpha's running thread is not interrupted");
		assert.deepEqual(h.eventsOf("daemon.started")[0]?.interrupted, []);
		assert.equal(h.eventsOf("schedule.fired").length, 0, "no schedule fires");
		assert.equal(world.children.length, 0, "no Pi starts for alpha's agents");
		assert.deepEqual({ ops: agentFiles(b.home, "ops"), docs: agentFiles(b.home, "docs") }, before);
		assert.ok(existsSync(join(b.home, "agents", "ops", "pending", "ops-agent.json")), "the waiting message stays");

		const status = await h.client.request("lease.status", {});
		assert.equal(status.mode, "shared");
		for (const id of ["docs", "ops"]) {
			const v = status.leases.find((l) => l.agentId === id);
			assert.equal(v?.role, "viewer", id);
			assert.equal(v?.lease?.holder, "alpha", id);
		}
		await rejects(h.client.request("agent.send", { agentId: "ops", text: "hi" }), /held by machine alpha/);

		// An agent created on beta takes its lease on beta and runs there.
		await h.client.request("agent.create", { name: "Local", purpose: "p", firstMessage: "hello" });
		await waitFor(() => world.children.length > 0);
		await waitFor(() => h?.supervisor.thread("local-agent").state === "idle");
		const local = await h.client.request("lease.status", { agentId: "local" });
		assert.equal(local.leases[0]?.role, "holder");
		assert.equal(local.leases[0]?.lease?.holder, "beta");
		const fromAlpha = new LeaseService({
			home: a.home,
			env: a.env,
			machine: a.machine,
			clock: new ManualClock(Date.now()),
			log: createMemoryLogger(),
		});
		await fromAlpha.refresh();
		assert.equal(fromAlpha.view("local").role, "viewer");
		assert.equal(fromAlpha.view("ops").role, "holder");
	});

	it("lease claim on a home shared before init claimed: free agents wait for it", async () => {
		const remote = join(dirs.home, "remote2.git");
		const a = context(join(dirs.home, "a2"), "alpha");
		const b = context(join(dirs.home, "b2"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		await alphaWithAgents(a.home, a.env);
		// The old init: no leases taken.
		await stateInit(a, { remote });
		await stateSync(a);
		await stateClone(b, remote);
		await stateSync(b); // beta's machine record
		await stateSync(a); // ... reaches alpha: alpha now knows another machine
		// beta claims docs first.
		const fromBeta = new LeaseService({
			home: b.home,
			env: b.env,
			machine: b.machine,
			clock: new ManualClock(Date.now()),
			log: createMemoryLogger(),
		});
		await fromBeta.claim("docs");

		const world = new FakePiWorld();
		h = await boot(a.home, { world, plugins: plugins(a.env) });
		await new Promise((r) => setTimeout(r, 200));
		// Free on a shared home: alpha leaves ops alone too, until it claims it.
		assert.equal(h.supervisor.thread("ops-agent").state, "running");
		assert.equal(world.children.length, 0);
		const free = await h.client.request("lease.status", { agentId: "ops" });
		assert.equal(free.leases[0]?.role, "free");
		const refused = await rejects(
			h.client.request("agent.send", { agentId: "ops", text: "hi" }),
			/ops is free .*helm lease claim ops/,
		);
		assert.equal((refused.data as { free?: boolean }).free, true);

		const claim = await h.client.request("lease.claim", { all: true });
		assert.deepEqual(
			claim.claims.map((c) => [c.agentId, c.outcome]),
			[
				["docs", "refused"],
				["ops", "claimed"],
			],
		);
		assert.match(claim.claims[0]?.error ?? "", /held by machine beta/);
		assert.equal(claim.claims[1]?.lease?.role, "holder");
		// What the start skipped happens now: the thread is interrupted, its agent woken.
		await waitFor(() => world.children.length === 1);
		await waitFor(() => h?.supervisor.thread("ops-agent").state === "idle");
		assert.ok(h.eventsOf("thread.state").some((e) => e.threadId === "ops-agent" && e.state === "interrupted"));
		const sent = await h.client.request("agent.send", { agentId: "ops", text: "hi" });
		assert.ok(sent.delivery);

		const twice = await h.client.request("lease.claim", { agentIds: ["ops"] });
		assert.equal(twice.claims[0]?.outcome, "held");
	});
});
