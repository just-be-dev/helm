/**
 * The screen lease (docs/DESIGN.md "Computer use"): `computer.acquire` opens an approval card only
 * the user answers, one thread holds the screen at a time, and the lease ends on expiry, Stop and
 * the end of the holder's run. cua-driver is a fake: nothing here runs it.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HelmClient } from "../../src/client/index.ts";
import { ManualClock } from "../../src/daemon/clock.ts";
import { computerPlugin } from "../../src/daemon/computer/index.ts";
import type { CuaDriver } from "../../src/daemon/computer/driver.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import {
	COMPUTER_ALLOW,
	COMPUTER_DENY,
	COMPUTER_LEASE_MINUTES,
	type CuaDriverStatus,
	ErrorCode,
	type HelmError,
} from "../../src/protocol/index.ts";
import { boot, type Harness } from "../supervisor/harness.ts";
import { tempHome, waitFor } from "../helpers.ts";

const isCode = (code: number) => (e: HelmError) => e.code === code;

class FakeDriver implements CuaDriver {
	ready: CuaDriverStatus = {
		installed: true,
		path: "/fake/cua-driver",
		ready: true,
		accessibility: true,
		screenRecording: true,
	};
	revokes = 0;
	async status() {
		return { ...this.ready };
	}
	async revokeAll() {
		this.revokes++;
		return { ok: true };
	}
}

describe("computer use: the screen lease", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	let app: HelmClient | undefined;
	const clock = new ManualClock();
	/** Releases the held thread runs. */
	let release: () => void = () => undefined;

	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-computer-"));
	});
	afterEach(async () => {
		release();
		await app?.close();
		app = undefined;
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup(driver = new FakeDriver()) {
		let open: Promise<void> = new Promise((r) => {
			release = r;
		});
		const world = new FakePiWorld({
			respond: ({ text }) => (text.includes("HOLD") ? { text: "done", toolSteps: 1, hold: () => open } : `ok: ${text}`),
		});
		h = await boot(home, { world, clock, plugins: [computerPlugin({ driver })] });
		await h.client.request("agent.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const start = async (name: string) => {
			const { thread } = await h!.client.request("thread.start", { agentId: "board", name, task: "HOLD the run" });
			await waitFor(() => h?.supervisor.thread(thread.id).state === "running");
			return { id: thread.id, client: await h!.child("thread", thread.id) };
		};
		app = await HelmClient.connect({
			socketPath: h.daemon.paths.socket,
			hello: { role: "cli", client: { name: "helm-app" } },
			reconnect: false,
		});
		const reopen = () => {
			open = new Promise((r) => {
				release = r;
			});
		};
		return { h, world, app, start, driver, reopen, done: () => release() };
	}

	it("asks the user once; Allow grants the lease, the card leaves the list, the agent hears nothing", async () => {
		const { h, app, start, world } = await setup();
		const a = await start("Fix");
		const sent = () => world.live().flatMap((c) => c.received.map((r) => r.text));
		const before = sent().length;
		const first = await a.client.request("computer.acquire", { tool: "screenshot" });
		assert.equal(first.status, "pending");
		const item = h.digests.current("board").needsYou.find((i) => i.id === first.itemId);
		assert.ok(item);
		assert.deepEqual(item.computer, { threadId: a.id, tool: "screenshot" });
		assert.deepEqual(
			item.options?.map((o) => o.label),
			[COMPUTER_ALLOW, COMPUTER_DENY],
		);
		assert.equal(item.allowText, false);
		// A second call while the card is open does not open another.
		const again = await a.client.request("computer.acquire", { tool: "click" });
		assert.equal(again.status, "pending");
		assert.equal(again.itemId, first.itemId);

		// Neither the thread nor the agent can answer it.
		await assert.rejects(
			a.client.request("needsYou.answer", { itemId: first.itemId!, option: COMPUTER_ALLOW }),
			isCode(ErrorCode.Forbidden),
		);
		const granted = h.event("computer.changed", (e) => e.change === "granted");
		await app.request("needsYou.answer", { itemId: first.itemId!, option: COMPUTER_ALLOW });
		const event = await granted;
		assert.equal(event.threadId, a.id);
		assert.ok(!h.digests.current("board").needsYou.some((i) => i.id === first.itemId));

		const now = await a.client.request("computer.acquire", { tool: "click" });
		assert.equal(now.status, "granted");
		assert.equal(now.lease?.threadId, a.id);
		assert.equal(Date.parse(now.lease!.expiresAt) - Date.parse(now.lease!.grantedAt), COMPUTER_LEASE_MINUTES * 60_000);
		const status = await app.request("computer.status", {});
		assert.equal(status.lease?.threadId, a.id);
		assert.deepEqual(status.pending, []);
		assert.ok(
			!sent()
				.slice(before)
				.some((t) => /use your computer|Allow for/.test(t)),
			"no message to the agent",
		);
	});

	it("the agent cannot forge a card or change one's options", async () => {
		const { h, app, start } = await setup();
		const a = await start("Fix");
		const agent = await h.child("agent", "board-agent");
		const req = await a.client.request("computer.acquire", {});
		const digest = (await agent.request("digest.get", {})).agents[0]?.digest;
		assert.ok(digest);
		const rewritten = digest.needsYou.map((i) =>
			i.id === req.itemId ? { id: i.id, text: i.text, options: [{ label: "Sure" }] } : i,
		);
		// SAFETY: a forged helmd-owned field, which the input schema does not know.
		const forged = { text: "Use the computer?", computer: { threadId: a.id } } as unknown as { text: string };
		await agent.request("digest.set", { digest: { headline: "h", needsYou: [...rewritten, forged] } });
		const items = h.digests.current("board").needsYou;
		assert.deepEqual(
			items.find((i) => i.id === req.itemId)?.options?.map((o) => o.label),
			[COMPUTER_ALLOW, COMPUTER_DENY],
		);
		assert.equal(items.filter((i) => i.computer).length, 1);
		await app.request("needsYou.answer", { itemId: req.itemId!, option: COMPUTER_ALLOW });
		assert.equal((await a.client.request("computer.acquire", {})).status, "granted");
	});

	it("one thread at a time: a second thread is busy until the first lets go", async () => {
		const { app, start } = await setup();
		const a = await start("One");
		const b = await start("Two");
		const req = await a.client.request("computer.acquire", {});
		await app.request("needsYou.answer", { itemId: req.itemId!, option: COMPUTER_ALLOW });
		const busy = await b.client.request("computer.acquire", { tool: "click" });
		assert.equal(busy.status, "busy");
		assert.equal(busy.holder?.threadId, a.id);
		assert.match(busy.message ?? "", /One/);
		assert.deepEqual(await a.client.request("computer.release", {}), { released: true });
		assert.equal((await b.client.request("computer.acquire", {})).status, "pending");
	});

	it("Deny refuses the rest of the run without new cards", async () => {
		const { h, app, start } = await setup();
		const a = await start("Fix");
		const req = await a.client.request("computer.acquire", {});
		await app.request("needsYou.answer", { itemId: req.itemId!, option: COMPUTER_DENY });
		const next = await a.client.request("computer.acquire", {});
		assert.equal(next.status, "denied");
		assert.ok(!h.digests.current("board").needsYou.some((i) => i.computer));
	});

	it("the lease expires after 15 minutes", async () => {
		const { h, app, start } = await setup();
		const a = await start("Fix");
		const req = await a.client.request("computer.acquire", {});
		await app.request("needsYou.answer", { itemId: req.itemId!, option: COMPUTER_ALLOW });
		const expired = h.event("computer.changed", (e) => e.change === "expired");
		clock.advance(COMPUTER_LEASE_MINUTES * 60_000 + 1);
		await expired;
		assert.equal((await app.request("computer.status", {})).lease, undefined);
		assert.equal((await a.client.request("computer.acquire", {})).status, "pending");
	});

	it("Stop ends the lease, revokes cua-driver's sessions and denies the rest of the run", async () => {
		const { app, start, driver } = await setup();
		const a = await start("Fix");
		const req = await a.client.request("computer.acquire", {});
		await app.request("needsYou.answer", { itemId: req.itemId!, option: COMPUTER_ALLOW });
		await assert.rejects(a.client.request("computer.stop", {}), isCode(ErrorCode.Forbidden));
		const stopped = await app.request("computer.stop", {});
		assert.equal(stopped.lease?.threadId, a.id);
		assert.equal(stopped.revoked, true);
		assert.equal(driver.revokes, 1);
		assert.equal((await a.client.request("computer.acquire", {})).status, "denied");
	});

	it("the end of the holder's run releases the lease", async () => {
		const { h, app, start, done } = await setup();
		const a = await start("Fix");
		const req = await a.client.request("computer.acquire", {});
		await app.request("needsYou.answer", { itemId: req.itemId!, option: COMPUTER_ALLOW });
		const released = h.event("computer.changed", (e) => e.change === "released");
		done();
		await released;
		await waitFor(() => h.supervisor.thread(a.id).state !== "running");
		assert.equal((await app.request("computer.status", {})).lease, undefined);
	});

	it("a missing cua-driver proposes the setup card instead of an approval card", async () => {
		const driver = new FakeDriver();
		driver.ready = { installed: false, ready: false, problem: "cua-driver is not installed" };
		const { h, start } = await setup(driver);
		const a = await start("Fix");
		const r = await a.client.request("computer.acquire", {});
		assert.equal(r.status, "setup");
		const item = h.digests.current("board").needsYou.find((i) => i.id === r.itemId);
		assert.match(item?.command?.command ?? "", /cua\.ai\/driver\/install\.sh/);
		assert.match(item?.command?.command ?? "", /CUA_DRIVER_RS_VERSION=/);
		// Asking again reuses the open card.
		assert.equal((await a.client.request("computer.acquire", {})).itemId, r.itemId);
		assert.ok(!h.digests.current("board").needsYou.some((i) => i.computer));
	});

	it("only the user enables it: computer.enable adds the server to the agent's MCP layer", async () => {
		const { h, app } = await setup();
		const agent = await h.child("agent", "board-agent");
		await assert.rejects(
			agent.request("computer.enable", { agentId: "board", enabled: true }),
			isCode(ErrorCode.Forbidden),
		);
		const on = await app.request("computer.enable", { agentId: "board", enabled: true });
		assert.equal(on.enabled, true);
		const stored = h.ctx.store.getAgent("board")?.pi?.mcp;
		assert.deepEqual((stored?.add?.computer as { args?: string[] } | undefined)?.args, [
			"mcp",
			"--grant",
			"existing-profile",
		]);
		assert.deepEqual(stored?.enable, ["computer"]);
		assert.deepEqual((await app.request("computer.status", {})).enabledFor, ["board"]);
		await app.request("computer.enable", { agentId: "board", enabled: false });
		assert.equal(h.ctx.store.getAgent("board")?.pi, undefined);
		assert.deepEqual((await app.request("computer.status", {})).enabledFor, []);
	});
});
