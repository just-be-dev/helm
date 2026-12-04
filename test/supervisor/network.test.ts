/**
 * Threads and the network (docs/DESIGN.md "Offline"): a run that fails on a network error waits
 * for the network instead of ending in `error`, resumes the same turn once it is back, reports
 * once, and gives up after MAX_NETWORK_RESUMES. Failures are injected (fake Pi, fake probe).
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { RESUME_AFTER_NETWORK_NOTE } from "../../src/daemon/supervisor/messages.ts";
import { MAX_NETWORK_RESUMES } from "../../src/daemon/supervisor/supervisor.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { sleep, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const OFFLINE_ERROR = "getaddrinfo ENOTFOUND api.anthropic.com";

function sessionOf(home: string, captainId: string, threadId: string): string {
	return join(home, "captains", captainId, "sessions", `${threadId}.jsonl`);
}

describe("supervisor: network errors", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	/** The simulated network: the fake probe and the fake provider both read it. */
	let up: boolean;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-net-"));
		up = true;
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function start(
		world: FakePiWorld,
		timing: { resumeDelaysMs?: number[]; backoffMs?: number[] } = {},
	): Promise<Harness> {
		h = await boot(home, {
			world,
			plugin: {
				commandTimeoutMs: 200,
				stopTimeoutMs: 100,
				killWaitMs: 200,
				networkResumeDelaysMs: timing.resumeDelaysMs ?? [0],
			},
			network: {
				probe: async () => {
					if (!up) throw new Error(OFFLINE_ERROR);
				},
				backoffMs: timing.backoffMs ?? [20],
			},
		});
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		return h;
	}

	it("offline → online: the crew run waits for the network, resumes the same turn, and reports once", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "crew" && !up) return { text: "", error: OFFLINE_ERROR };
				return `done: ${text.slice(0, 40)}`;
			},
		});
		const h = await start(world);
		up = false;
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });

		const waiting = await h.event("thread.state", (e) => e.threadId === "board-1" && e.networkWait === "waiting");
		assert.equal(waiting.state, "interrupted");
		const thread = h.supervisor.thread("board-1");
		assert.ok(thread.waitingForNetwork, "marked waiting for the network");
		assert.match(thread.networkError ?? "", /ENOTFOUND/);
		await h.event("network.changed", (e) => e.network.state === "offline");
		assert.equal(h.ctx.network.online, false);
		// No error state and no crew report for the failed attempt.
		await sleep(80);
		assert.equal(h.supervisor.thread("board-1").state, "interrupted");
		assert.equal(
			h.eventsOf("thread.state").some((e) => e.threadId === "board-1" && e.state === "error"),
			false,
		);
		assert.equal(
			h.eventsOf("captain.message").some((e) => e.source === "report" && e.text.includes("board-1")),
			false,
		);

		up = true;
		await h.event("network.changed", (e) => e.network.state === "online", 2000);
		await h.event("thread.state", (e) => e.threadId === "board-1" && e.networkWait === "resumed", 2000);
		await waitFor(() => h.supervisor.thread("board-1").state === "idle", 2000);
		const after = h.supervisor.thread("board-1");
		assert.equal(after.waitingForNetwork, undefined);
		assert.equal(after.networkError, undefined);
		assert.equal(h.supervisor.pendingFor("board-1").networkResumes, undefined, "the limit starts over");

		// The resume continued the same session with the note.
		const history = world.history(sessionOf(home, "board", "board-1"));
		assert.ok(history.some((m) => m.role === "user" && m.text.includes(RESUME_AFTER_NETWORK_NOTE)));
		const reports = await waitFor(() => {
			const r = h.eventsOf("captain.message").filter((e) => e.source === "report" && e.text.includes("board-1"));
			return r.length > 0 && r;
		});
		assert.equal(reports.length, 1);
	});

	it("a message from the user while waiting goes in with the resume once the network is back", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "crew" && !up) return { text: "", error: OFFLINE_ERROR };
				return `done: ${text.slice(0, 40)}`;
			},
		});
		const h = await start(world);
		up = false;
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		await h.event("thread.state", (e) => e.threadId === "board-1" && e.networkWait === "waiting");
		const sent = await h.client.request("thread.send", { threadId: "board-1", text: "and this too" });
		assert.notEqual(sent.delivery, "started", "nothing starts while offline");
		await sleep(50);
		assert.equal(h.supervisor.thread("board-1").state, "interrupted");

		up = true;
		await waitFor(() => h.supervisor.thread("board-1").state === "idle", 2000);
		const texts = world.history(sessionOf(home, "board", "board-1")).map((m) => m.text);
		assert.ok(texts.some((t) => t.includes("and this too")));
	});

	it("stops resuming after MAX_NETWORK_RESUMES and leaves the error", async () => {
		// The probe says online (a provider that resets connections while the network is up).
		const world = new FakePiWorld({
			respond: ({ text, child }) => (roleOf(child) === "crew" ? { text: "", error: "socket hang up" } : `ok: ${text}`),
		});
		const h = await start(world);
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		const failed = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error", 5000);
		assert.match(failed.error ?? "", /socket hang up/);
		assert.match(failed.error ?? "", new RegExp(`resumed it ${MAX_NETWORK_RESUMES} times`));
		const runs = world.history(sessionOf(home, "board", "board-1")).filter((m) => m.role === "user").length;
		assert.equal(runs, MAX_NETWORK_RESUMES + 1, "the first run and one per resume");
		const reports = h.eventsOf("captain.message").filter((e) => e.source === "report" && e.text.includes("board-1"));
		assert.equal(reports.length, 1, "one report, at the end");
	});

	it("network.retry: the network is back, the waiting thread resumes now (no backoff wait)", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "crew" && !up) return { text: "", error: OFFLINE_ERROR };
				return `done: ${text.slice(0, 40)}`;
			},
		});
		// helmd would check again only after a minute, and resume after another minute.
		const h = await start(world, { resumeDelaysMs: [60_000], backoffMs: [60_000] });
		up = false;
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		await h.event("thread.state", (e) => e.threadId === "board-1" && e.networkWait === "waiting");
		await h.event("network.changed", (e) => e.network.state === "offline");

		up = true;
		const result = await h.client.request("network.retry", {});
		assert.equal(result.network.state, "online");
		assert.deepEqual(result.resumed, ["board-1"]);
		await h.event("network.changed", (e) => e.network.state === "online");
		await waitFor(() => h.supervisor.thread("board-1").state === "idle", 2000);
		assert.equal(h.supervisor.thread("board-1").waitingForNetwork, undefined);
		const history = world.history(sessionOf(home, "board", "board-1"));
		assert.ok(history.some((m) => m.role === "user" && m.text.includes(RESUME_AFTER_NETWORK_NOTE)));
	});

	it("network.retry: still offline, it says so and nothing resumes", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "crew" && !up) return { text: "", error: OFFLINE_ERROR };
				return `done: ${text.slice(0, 40)}`;
			},
		});
		const h = await start(world, { resumeDelaysMs: [60_000], backoffMs: [60_000] });
		up = false;
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		await h.event("thread.state", (e) => e.threadId === "board-1" && e.networkWait === "waiting");
		await h.event("network.changed", (e) => e.network.state === "offline");

		const result = await h.client.request("network.retry", { threadId: "board-1" });
		assert.equal(result.network.state, "offline");
		assert.match(result.network.error ?? "", /ENOTFOUND/);
		assert.deepEqual(result.resumed, []);
		await sleep(50);
		const thread = h.supervisor.thread("board-1");
		assert.equal(thread.state, "interrupted");
		assert.ok(thread.waitingForNetwork, "still waiting for the network");
	});

	it("a real error (auth rejected) still ends in error at once", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "crew" ? { text: "", error: "401 Unauthorized: invalid x-api-key" } : `ok: ${text}`,
		});
		const h = await start(world);
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		const failed = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error");
		assert.match(failed.error ?? "", /401/);
		assert.equal(h.supervisor.thread("board-1").waitingForNetwork, undefined);
		assert.equal(
			h.eventsOf("thread.state").some((e) => e.threadId === "board-1" && e.networkWait !== undefined),
			false,
		);
	});

	it("a captain's turn that fails on the network resumes too, with no captain reply for the failure", async () => {
		const world = new FakePiWorld({
			respond: ({ text }) => (!up ? { text: "", error: OFFLINE_ERROR } : `captain: ${text.slice(0, 40)}`),
		});
		const h = await start(world);
		const replies = h.eventsOf("captain.reply").length;
		up = false;
		await h.client.request("captain.send", { captainId: "board", text: "status?" });
		await h.event("thread.state", (e) => e.threadId === "board-captain" && e.networkWait === "waiting");
		assert.equal(h.eventsOf("captain.reply").length, replies);
		up = true;
		await waitFor(() => h.eventsOf("captain.reply").length > replies, 2000);
		const texts = world.history(sessionOf(home, "board", "board-captain")).map((m) => m.text);
		assert.ok(texts.some((t) => t.includes(RESUME_AFTER_NETWORK_NOTE)));
	});
});
