/**
 * "Switch here" on a viewer (portable agents): beta views agent `ops`, which alpha holds. beta's
 * `handover.acquire` does not steal the live lease: it asks alpha (a `handover-request` mail in the
 * agent's inbox), alpha hands the agent over once it is idle, and beta acquires. A holder that does
 * not answer makes the call time out with a plain error; an expired lease is taken over directly.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { mailService } from "../../src/daemon/mail/gate.ts";
import { fetchBox, readBox } from "../../src/daemon/mail/refs.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/errors.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";
import { alphaHoldsOps, plugins, world } from "./helpers.ts";

async function waitError(promise: Promise<unknown>): Promise<HelmError> {
	try {
		await promise;
	} catch (error) {
		return error as HelmError;
	}
	assert.fail("expected the wait to end in an error");
}

/**
 * Calls that wait on the other machine: each step is a git round trip to the state remote, which a
 * loaded test run slows past the client's default 30 s; helmd bounds the wait itself (`waitMs`).
 */
const SLOW = { timeoutMs: 120_000 };
/** Two helmds trading an agent through a git remote: real git processes, many of them. */
const TEST = { timeout: 180_000 };

describe("handover requests: Switch here on a viewer", () => {
	const dirs = tempHome("helm-hreq-");
	const open: Harness[] = [];
	let n = 0;
	afterEach(async () => {
		for (const h of open.splice(0)) await h.close();
	});
	after(() => dirs.cleanup());

	async function machines(alphaWorld: FakePiWorld = world(), betaTtlMs?: number) {
		const { a, b } = await alphaHoldsOps(join(dirs.home, `c${++n}`));
		const A = await boot(a.home, { world: alphaWorld, plugins: plugins(a.env) });
		open.push(A);
		const B = await boot(b.home, {
			world: world(),
			plugins: plugins(b.env, betaTtlMs !== undefined ? { ttlMs: betaTtlMs } : {}),
		});
		open.push(B);
		return { a, b, A, B };
	}

	it("the holder releases and the requester acquires", TEST, async () => {
		const { A, B } = await machines();
		assert.equal((await B.client.request("lease.status", { agentId: "ops" })).leases[0]?.role, "viewer");

		const started = Date.now();
		const result = await B.client.request("handover.acquire", { agentId: "ops" }, SLOW);
		const ms = Date.now() - started;
		console.log(`# requested handover acquired in ${ms} ms`);
		assert.equal(result.to, "beta");
		assert.equal(result.from, "alpha");
		assert.equal(result.lease.role, "holder");
		assert.equal(result.tookOverFrom, undefined, "released, not taken over");
		// ~5 s alone at a 100 ms poll; more under a loaded test run.
		assert.ok(ms < 30_000, `took ${ms} ms`);
		assert.equal((await A.client.request("lease.status", { agentId: "ops" })).leases[0]?.role, "viewer");

		// The request left the inbox; a message sent on alpha now goes to beta, which runs it.
		const sent = await A.client.request("agent.send", { agentId: "ops", text: "now on beta" });
		assert.equal(sent.forwardedTo, "beta");
		await B.event("agent.reply", (e) => e.inReplyTo === sent.messageId, 10_000);
	});

	it("a busy holder releases once the agent is idle", TEST, async () => {
		let finish: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const alphaWorld = new FakePiWorld({
			respond: async ({ text }) => {
				if (text.includes("long job")) await gate;
				return `got: ${text.slice(0, 40)}`;
			},
		});
		const { a, A, B } = await machines(alphaWorld);
		const job = await A.client.request("agent.send", { agentId: "ops", text: "long job" });
		await waitFor(() => A.world.children.some((c) => c.received.some((r) => r.text.includes("long job"))), 10_000);

		// A long wait asks alpha; alpha takes the request (its ack lands on beta) but stays busy. Waiting on
		// the ack, not on a fixed short wait, keeps a slow git round trip under load from reading as offline.
		const waiting = B.client.request("handover.acquire", { agentId: "ops", waitMs: 60_000 }, SLOW);
		await waitFor(() => mailService(B.ctx)?.askedOf("ops")?.answered, 10_000, { what: "alpha's ack" });

		// A short wait ends while alpha is busy: it answered, so the error says busy (not offline).
		const busy = await waitError(B.client.request("handover.acquire", { agentId: "ops", waitMs: 1 }, SLOW));
		assert.equal(busy.code, ErrorCode.Unavailable);
		assert.match(busy.message, /alpha is busy/);
		assert.equal((busy.data as { answered?: boolean }).answered, true);
		assert.equal((await A.client.request("lease.status", { agentId: "ops" })).leases[0]?.role, "holder");

		// "Wait": the same open request (no second mail); alpha hands over once the turn ends.
		const again = B.client.request("handover.acquire", { agentId: "ops", waitMs: 60_000 }, SLOW);
		// alpha removed the request from the inbox before it acked.
		const inbox = await readBox(a, { kind: "inbox", owner: "ops" }, await fetchBox(a, { kind: "inbox", owner: "ops" }));
		assert.equal(inbox.length, 0, "one request, taken by alpha");
		finish();
		await A.event("agent.reply", (e) => e.inReplyTo === job.messageId, 10_000);
		const result = await again;
		assert.equal(result.lease.role, "holder");
		assert.equal(result.from, "alpha");
		assert.equal((await waiting).lease.role, "holder", "the first wait ends with the same acquire");
	});

	it("a holder that does not answer: a timeout in plain words", TEST, async () => {
		const { A, B } = await machines();
		await A.close(); // alpha is offline; its lease is still live
		open.splice(open.indexOf(A), 1);
		const silent = await waitError(B.client.request("handover.acquire", { agentId: "ops", waitMs: 1_500 }, SLOW));
		assert.equal(silent.code, ErrorCode.Unavailable);
		assert.equal(silent.message, "alpha has not answered, so it may be offline");
		assert.equal((silent.data as { answered?: boolean }).answered, false);
		const view = (await B.client.request("lease.status", { agentId: "ops" })).leases[0];
		assert.equal(view?.role, "viewer", "a live lease is never taken");
		assert.equal(view?.lease?.holder, "alpha");
	});

	it("an expired lease is acquired directly", TEST, async () => {
		const { a, A, B } = await machines(world(), 1_000);
		await A.close();
		open.splice(open.indexOf(A), 1);
		await waitFor(async () => (await B.client.request("lease.status", { agentId: "ops" })).leases[0]?.expired === true);
		const result = await B.client.request("handover.acquire", { agentId: "ops", force: true }, SLOW);
		assert.equal(result.lease.role, "holder");
		assert.equal(result.tookOverFrom, "alpha");
		const inbox = await readBox(a, { kind: "inbox", owner: "ops" }, await fetchBox(a, { kind: "inbox", owner: "ops" }));
		assert.equal(inbox.length, 0, "no request was sent");
	});
});
