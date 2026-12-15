/**
 * Forwarded messages (portable agents): beta views agent `ops`, which alpha holds. A message sent on
 * beta goes to the agent's inbox branch in the state repo; alpha's helmd delivers it, removes it
 * from the inbox, and relays the agent's reply into beta's replies branch, where beta publishes it
 * as its own `agent.reply`. A mail alpha already delivered is not delivered again, and a free agent
 * nobody was handed is still refused.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { CliIO } from "../../src/cli/io.ts";
import { runCli } from "../../src/cli/main.ts";
import { handoverPlugin } from "../../src/daemon/handover/index.ts";
import { leasePlugin } from "../../src/daemon/lease/index.ts";
import { mailPlugin } from "../../src/daemon/mail/index.ts";
import { changeBox, fetchBox, readBox } from "../../src/daemon/mail/refs.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import type { HelmError } from "../../src/protocol/errors.ts";
import type { Machine } from "../../src/protocol/machine.ts";
import { type StateContext, stateClone, stateInit, stateSync } from "../../src/state/git.ts";
import { tempHome, testEnv, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const POLL_MS = 100;

function io(env: NodeJS.ProcessEnv): CliIO {
	return { env, stdout: () => {}, stderr: () => {}, readStdin: async () => "" };
}

function context(home: string, id: string): StateContext {
	mkdirSync(home, { recursive: true });
	const m: Machine = { id, name: id, platform: "linux", createdAt: "2026-01-01T00:00:00.000Z" };
	writeFileSync(join(home, "machine.json"), JSON.stringify(m));
	return { home, env: { ...testEnv(home), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, machine: m };
}

const plugins = (env: NodeJS.ProcessEnv) => [
	leasePlugin({ env }),
	handoverPlugin({ env }),
	mailPlugin({ env, pollMs: POLL_MS }),
];

function world(): FakePiWorld {
	return new FakePiWorld({ respond: ({ text }) => `got: ${text.slice(0, 40)}` });
}

describe("forwarded messages: a viewer sends to the holder", () => {
	const dirs = tempHome("helm-mail-");
	const open: Harness[] = [];
	afterEach(async () => {
		for (const h of open.splice(0)) await h.close();
	});
	after(() => dirs.cleanup());

	it("forwards, delivers once, relays the reply back", { timeout: 60_000 }, async () => {
		const remote = join(dirs.home, "state.git");
		const a = context(join(dirs.home, "a"), "alpha");
		const b = context(join(dirs.home, "b"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });

		// alpha: agent `ops`, its lease claimed by `state init`.
		const A0 = await boot(a.home, { world: world(), plugins: plugins(a.env) });
		await A0.client.request("agent.create", { name: "Ops", purpose: "p" });
		await A0.close();
		// `helm state init` claims alpha's leases.
		const init = await runCli(["state", "init", "--remote", remote], io(a.env));
		assert.equal(init, 0);
		await stateSync(a);
		await stateClone(b, remote);

		const A = await boot(a.home, { world: world(), plugins: plugins(a.env) });
		open.push(A);
		const B = await boot(b.home, { world: world(), plugins: plugins(b.env) });
		open.push(B);
		assert.equal((await B.client.request("lease.status", { agentId: "ops" })).leases[0]?.role, "viewer");

		// ---- beta sends: forwarded to alpha, not refused.
		const sentAt = Date.now();
		const sent = await B.client.request("agent.send", { agentId: "ops", text: "hello from beta" });
		assert.equal(sent.forwardedTo, "alpha");
		assert.equal(sent.delivery, "queued");
		const announced = await B.event("agent.message", (e) => e.messageId === sent.messageId);
		assert.equal(announced.forwardedTo, "alpha");
		assert.equal(B.world.children.length, 0, "beta runs nothing");

		// alpha delivers it under the same message id; the agent answers.
		await A.event("agent.message", (e) => e.messageId === sent.messageId, 10_000);
		const deliveredMs = Date.now() - sentAt;
		const reply = await A.event("agent.reply", (e) => e.inReplyTo === sent.messageId, 10_000);
		assert.match(reply.text, /got: .*hello from beta/);

		// beta gets the reply as its own event.
		const relayed = await B.event("agent.reply", (e) => e.inReplyTo === sent.messageId, 10_000);
		const repliedMs = Date.now() - sentAt;
		assert.equal(relayed.text, reply.text);
		assert.equal(relayed.inReplyToUser, true);
		console.log(`# forwarded message delivered in ${deliveredMs} ms, reply on the viewer in ${repliedMs} ms`);

		// The inbox and the replies box are emptied.
		await waitFor(
			async () =>
				(await readBox(a, { kind: "inbox", owner: "ops" }, await fetchBox(a, { kind: "inbox", owner: "ops" })))
					.length === 0,
		);
		await waitFor(
			async () =>
				(await readBox(b, { kind: "replies", owner: "beta" }, await fetchBox(b, { kind: "replies", owner: "beta" })))
					.length === 0,
		);

		// ---- a mail alpha already delivered, put back into the inbox (a removal that failed): not again.
		const ledger = JSON.parse(readFileSync(join(a.home, "run", "mail.json"), "utf8"));
		const [mailId] = Object.keys(ledger.delivered.ops);
		assert.ok(mailId);
		const body = {
			version: 1,
			id: mailId,
			from: "beta",
			at: new Date().toISOString(),
			agentId: "ops",
			text: "hello from beta",
			mode: "queue",
			fromUser: true,
			messageId: sent.messageId,
		};
		await changeBox(b, { kind: "inbox", owner: "ops" }, { add: [{ id: mailId, body: JSON.stringify(body) }] }, "again");
		await waitFor(
			async () =>
				(await readBox(a, { kind: "inbox", owner: "ops" }, await fetchBox(a, { kind: "inbox", owner: "ops" })))
					.length === 0,
		);
		assert.equal(A.eventsOf("agent.message").filter((e) => e.messageId === sent.messageId).length, 1, "delivered once");

		// ---- two at once from beta: both delivered, in order.
		const one = await B.client.request("agent.send", { agentId: "ops", text: "first" });
		const two = await B.client.request("agent.send", { agentId: "ops", text: "second" });
		await B.event(
			"agent.reply",
			(e) => e.inReplyTo === two.messageId || (e.inReplyToAll ?? []).includes(two.messageId),
			10_000,
		);
		const order = A.eventsOf("agent.message").map((e) => e.messageId);
		assert.ok(order.indexOf(one.messageId) >= 0 && order.indexOf(one.messageId) < order.indexOf(two.messageId));
	});

	it("still refuses a free agent nobody was handed", { timeout: 60_000 }, async () => {
		const remote = join(dirs.home, "state2.git");
		const a = context(join(dirs.home, "a2"), "alpha");
		const b = context(join(dirs.home, "b2"), "beta");
		execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", remote], { env: a.env });
		const A0 = await boot(a.home, { world: world(), plugins: plugins(a.env) });
		await A0.client.request("agent.create", { name: "Ops", purpose: "p" });
		await A0.close();
		// stateInit alone claims no lease: the agent is free.
		await stateInit(a, { remote });
		await stateSync(a);
		await stateClone(b, remote);
		const B = await boot(b.home, { world: world(), plugins: plugins(b.env) });
		open.push(B);
		try {
			await B.client.request("agent.send", { agentId: "ops", text: "hi" });
			assert.fail("expected a refusal");
		} catch (error) {
			assert.match((error as HelmError).message, /send it messages/);
		}
	});
});
