/**
 * Agent leases over a temp bare remote (portable agents P0-10): the push compare-and-swap, epoch
 * fencing, expiry and forced takeover, the heartbeat timer on a manual clock, and the viewer check
 * that refuses `agent.send` on a machine that does not hold the agent.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { ManualClock } from "../../src/daemon/clock.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { readLeases, writeLease } from "../../src/daemon/lease/refs.ts";
import { LeaseService } from "../../src/daemon/lease/service.ts";
import { createMemoryLogger } from "../../src/daemon/log.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const HEARTBEAT = 60_000;
const TTL = 180_000;

function gitEnv(home: string): NodeJS.ProcessEnv {
	return { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function machine(id: string): Machine {
	return { id, name: id, platform: "linux", createdAt: "2026-01-01T00:00:00.000Z" };
}

function context(home: string, id: string): StateContext {
	mkdirSync(home, { recursive: true });
	const m = machine(id);
	writeFileSync(join(home, "machine.json"), JSON.stringify(m));
	return { home, env: gitEnv(home), machine: m };
}

function service(state: StateContext, clock: ManualClock): LeaseService {
	return new LeaseService({
		home: state.home,
		env: state.env,
		machine: state.machine,
		clock,
		log: createMemoryLogger(),
		heartbeatMs: HEARTBEAT,
		ttlMs: TTL,
	});
}

async function rejects(promise: Promise<unknown>, code: number, pattern: RegExp): Promise<HelmError> {
	try {
		await promise;
	} catch (error) {
		const e = error as HelmError;
		assert.equal(e.code, code, e.message);
		assert.match(e.message, pattern);
		return e;
	}
	assert.fail("expected a rejection");
}

describe("leases over a bare remote, two machines", () => {
	const dirs = tempHome("helm-lease-");
	const remote = join(dirs.home, "remote.git");
	let a: StateContext;
	let b: StateContext;

	before(async () => {
		a = context(join(dirs.home, "a"), "alpha");
		b = context(join(dirs.home, "b"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		await stateInit(a, { remote });
		await stateSync(a);
		await stateClone(b, remote);
	});
	after(() => dirs.cleanup());

	it("no lease yet: both machines see the agent as free, nobody is fenced", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		assert.equal((await sa.refresh()).mode, "shared");
		assert.deepEqual(sa.view("nobody"), { agentId: "nobody", role: "free" });
		sa.assertNotViewer("nobody");
	});

	it("two machines racing for one agent: exactly one wins, the other becomes a viewer", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const sb = service(b, clock);
		const results = await Promise.allSettled([sa.acquire("race"), sb.acquire("race")]);
		const won = results.filter((r) => r.status === "fulfilled");
		const lost = results.filter((r) => r.status === "rejected");
		assert.equal(won.length, 1);
		assert.equal(lost.length, 1);
		assert.equal(((lost[0] as PromiseRejectedResult).reason as HelmError).code, ErrorCode.InvalidState);

		await Promise.all([sa.refresh(), sb.refresh()]);
		const va = sa.view("race");
		const vb = sb.view("race");
		assert.deepEqual([va.role, vb.role].sort(), ["holder", "viewer"]);
		assert.equal(va.lease?.epoch, 1);
		assert.deepEqual(va.lease, vb.lease);
		const viewer = va.role === "viewer" ? sa : sb;
		assert.throws(
			() => viewer.assertNotViewer("race"),
			(e: HelmError) => e.code === ErrorCode.InvalidState,
		);
	});

	it("a push from a stale tip is rejected (the compare-and-swap itself)", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		await sa.acquire("cas");
		const before = (await readLeases(a)).get("cas");
		assert.ok(before);
		await sa.heartbeat("cas"); // moves the branch on
		await service(b, clock).refresh();
		const stale = { ...before.lease, holder: "beta", epoch: before.lease.epoch + 1 };
		assert.equal((await writeLease(b, stale, before.tip, "stale")).pushed, false);
		assert.equal((await writeLease(b, stale, undefined, "no parent")).pushed, false);
	});

	/**
	 * Run `slow` and hold its push inside the remote (after it read the branch's old value, before the
	 * ref update) until `fast` is done: the overlap two machines hit by chance, on every run.
	 */
	async function overtake<T>(slow: () => Promise<T>, fast: () => Promise<unknown>): Promise<PromiseSettledResult<T>> {
		const hook = join(remote, "hooks", "pre-receive");
		const [armed, held, go] = ["armed", "held", "go"].map((f) => join(dirs.home, f)) as [string, string, string];
		mkdirSync(join(remote, "hooks"), { recursive: true });
		writeFileSync(armed, "");
		// `mv` arms it for one push only: the overtaking push passes straight through.
		writeFileSync(
			hook,
			`#!/bin/sh\nmv '${armed}' '${held}' 2>/dev/null || exit 0\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\n`,
			{ mode: 0o755 },
		);
		const pending = Promise.allSettled([slow()]);
		try {
			await waitFor(() => existsSync(held));
			await fast();
		} finally {
			writeFileSync(go, "");
			await pending;
			for (const f of [hook, armed, held, go]) rmSync(f, { force: true });
		}
		return (await pending)[0];
	}

	function lostTo(result: PromiseSettledResult<unknown>, pattern: RegExp): void {
		assert.equal(result.status, "rejected");
		const reason = (result as PromiseRejectedResult).reason as HelmError;
		assert.match(reason.message, pattern);
		assert.equal(reason.code, ErrorCode.InvalidState);
	}

	it("an acquire overtaken inside the remote is refused as held elsewhere, on a new and on a released branch", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const sb = service(b, clock);
		for (const epoch of [1, 2]) {
			const slow = await overtake(
				() => sa.acquire("overtaken"),
				() => sb.acquire("overtaken"),
			);
			lostTo(slow, new RegExp(`held by machine beta \\(epoch ${epoch}`));
			assert.equal(sa.view("overtaken").role, "viewer");
			assert.equal(sb.view("overtaken").role, "holder");
			await sb.release("overtaken");
		}
	});

	it("a heartbeat overtaken by a forced takeover makes the old holder a viewer at once", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const sb = service(b, clock);
		await sa.acquire("late");
		clock.set(clock.now() + TTL + 1);
		const slow = await overtake(
			() => sa.heartbeat("late"),
			() => sb.acquire("late", { force: true }),
		);
		assert.equal(sb.view("late").role, "holder");
		assert.equal(sa.view("late").role, "viewer");
		lostTo(slow, /does not hold the lease of late.*beta at epoch 2/);
	});

	it("a push the remote refuses for another reason is an error, not a lost race", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const hook = join(remote, "hooks", "pre-receive");
		mkdirSync(join(remote, "hooks"), { recursive: true });
		writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		try {
			await assert.rejects(sa.acquire("declined"), /pushing the lease of declined failed/);
		} finally {
			rmSync(hook, { force: true });
		}
	});

	it("publishes a change on acquire, on release and when a fetch shows a takeover", async () => {
		const clock = new ManualClock();
		const seen: string[] = [];
		const sa = new LeaseService({
			home: a.home,
			env: a.env,
			machine: a.machine,
			clock,
			log: createMemoryLogger(),
			ttlMs: TTL,
			onChange: (v) => seen.push(`${v.agentId}:${v.role}`),
		});
		await sa.acquire("evt");
		await sa.acquire("evt"); // already held: no change
		await sa.release("evt");
		assert.deepEqual(seen, ["evt:holder", "evt:free"]);
		await service(b, clock).acquire("evt");
		await sa.refresh();
		assert.deepEqual(seen, ["evt:holder", "evt:free", "evt:viewer"]);
	});

	it("expiry and forced takeover; the stale holder is rejected", async () => {
		const clockA = new ManualClock();
		const clockB = new ManualClock();
		const sa = service(a, clockA);
		const sb = service(b, clockB);
		const took = await sa.acquire("warp");
		assert.equal(took.view.role, "holder");
		assert.equal(took.view.lease?.epoch, 1);

		// Held and fresh: refused, with or without force.
		await rejects(sb.acquire("warp"), ErrorCode.InvalidState, /held by machine alpha/);
		await rejects(sb.acquire("warp", { force: true }), ErrorCode.InvalidState, /held by machine alpha/);

		// A heartbeat keeps it alive past the first TTL.
		clockA.set(clockA.now() + TTL - 1000);
		await sa.heartbeat("warp");
		clockB.set(clockB.now() + TTL + 1000);
		await rejects(sb.acquire("warp", { force: true }), ErrorCode.InvalidState, /held by machine alpha/);

		// alpha goes quiet: after the TTL the lease is expired; only force takes it.
		clockB.set(clockB.now() + TTL);
		await sb.refresh();
		assert.equal(sb.view("warp").expired, true);
		assert.equal(sb.view("warp").role, "viewer");
		await rejects(sb.acquire("warp"), ErrorCode.InvalidState, /expired.*force/);
		const over = await sb.acquire("warp", { force: true });
		assert.equal(over.tookOverFrom, "alpha");
		assert.equal(over.view.role, "holder");
		assert.equal(over.view.lease?.holder, "beta");
		assert.equal(over.view.lease?.epoch, 2);

		// alpha comes back: its heartbeat and release are fenced off, and it is a viewer now.
		await rejects(
			sa.heartbeat("warp"),
			ErrorCode.InvalidState,
			/does not hold the lease of warp.*had epoch 1.*beta at epoch 2/,
		);
		assert.equal(sa.view("warp").role, "viewer");
		assert.throws(() => sa.assertNotViewer("warp"), /held by machine beta/);
		await rejects(sa.release("warp"), ErrorCode.InvalidState, /does not hold the lease of warp/);
		assert.equal((await readLeases(b)).get("warp")?.lease.holder, "beta");
	});

	it("heartbeatAll reports a lease lost to a takeover", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const sb = service(b, clock);
		await sa.acquire("lost");
		clock.set(clock.now() + TTL + 1);
		await sb.acquire("lost", { force: true });
		const beat = await sa.heartbeatAll();
		assert.ok(beat.lost.includes("lost"));
		assert.ok(!sa.heldAgents().includes("lost"));
	});

	it("release frees the lease; the next acquire bumps the epoch", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const sb = service(b, clock);
		await sa.acquire("move");
		await rejects(sb.release("move"), ErrorCode.InvalidState, /does not hold/);
		const released = await sa.release("move");
		assert.equal(released.role, "free");
		assert.ok(released.lease?.released);
		const taken = await sb.acquire("move");
		assert.equal(taken.view.lease?.holder, "beta");
		assert.equal(taken.view.lease?.epoch, 2);
		// Acquiring what this machine holds is a no-op.
		const again = await sb.acquire("move");
		assert.equal(again.view.lease?.epoch, 2);
	});

	it("a restarted helmd adopts the leases it holds from the last fetch", async () => {
		const clock = new ManualClock();
		await service(a, clock).acquire("restart");
		const fresh = service(a, clock);
		assert.equal(await fresh.load(), "shared");
		assert.ok(fresh.heldAgents().includes("restart"));
		assert.equal(fresh.view("restart").role, "holder");
	});

	it("the heartbeat timer renews held leases on the clock", async () => {
		const clock = new ManualClock();
		const sa = service(a, clock);
		const first = await sa.acquire("timer");
		sa.start();
		await clock.advance(HEARTBEAT);
		await sa.refresh(); // queued behind the tick's heartbeat
		const after = (await readLeases(a)).get("timer")?.lease;
		assert.ok(after);
		assert.equal(after.epoch, first.view.lease?.epoch);
		assert.equal(Date.parse(after.heartbeat), Date.parse(first.view.lease?.heartbeat ?? "") + HEARTBEAT);
		await sa.stop();
		assert.equal(clock.pending, 0);
	});

	it("no state remote: local mode, every agent is held here", async () => {
		const plain = context(join(dirs.home, "plain"), "solo");
		const s = service(plain, new ManualClock());
		assert.equal(await s.load(), "local");
		assert.equal(s.view("x").role, "holder");
		assert.equal((await s.acquire("x")).view.role, "holder");
		assert.equal((await s.release("x")).role, "holder");
	});
});

describe("viewer state in helmd: agent.send refused without the lease", () => {
	const dirs = tempHome("helm-lease-d-");
	const remote = join(dirs.home, "remote.git");
	let h: Harness | undefined;
	afterEach(async () => {
		await h?.close();
		h = undefined;
	});
	after(() => dirs.cleanup());

	it("refuses agent.send while another machine holds the agent, accepts it after the release", async () => {
		const a = context(join(dirs.home, "a"), "alpha");
		const home = join(dirs.home, "b");
		const b = context(home, "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		await stateInit(a, { remote });
		await stateSync(a);
		await stateClone(b, remote);

		h = await boot(home, { plugins: [leasePlugin({ env: b.env, heartbeatMs: HEARTBEAT, ttlMs: TTL })] });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		// Created on beta: beta claimed its lease (lease.status runs after the claim).
		const created = await h.client.request("lease.status", { agentId: "board" });
		assert.equal(created.leases[0]?.role, "holder");
		assert.equal(created.leases[0]?.lease?.holder, "beta");
		await h.client.request("lease.release", { agentId: "board" });

		const sa = service(a, new ManualClock(Date.now()));
		await sa.acquire("board");

		const status = await h.client.request("lease.status", { agentId: "board" });
		assert.equal(status.machine, "beta");
		assert.equal(status.mode, "shared");
		assert.equal(status.leases[0]?.role, "viewer");
		assert.equal(status.leases[0]?.lease?.holder, "alpha");

		const refused = await rejects(
			h.client.request("agent.send", { agentId: "board", text: "hi" }),
			ErrorCode.InvalidState,
			/held by machine alpha.*viewer/,
		);
		assert.deepEqual(refused.data, { reason: "lease", agentId: "board", holder: "alpha", epoch: 2 });
		await rejects(
			h.client.request("lease.acquire", { agentId: "board" }),
			ErrorCode.InvalidState,
			/held by machine alpha/,
		);

		await sa.release("board");
		const taken = await h.client.request("lease.acquire", { agentId: "board" });
		assert.equal(taken.lease.role, "holder");
		assert.equal(taken.lease.lease?.epoch, 3);
		const sent = await h.client.request("agent.send", { agentId: "board", text: "hi" });
		assert.ok(sent.delivery);
		const all = await h.client.request("lease.status", { fetch: false });
		assert.deepEqual(all.leases.find((l) => l.agentId === "board")?.role, "holder");
		const beat = await h.client.request("lease.heartbeat", {});
		assert.deepEqual(beat.lost, []);
		assert.deepEqual(
			beat.leases.map((l) => l.agentId),
			["board"],
		);
	});
});
