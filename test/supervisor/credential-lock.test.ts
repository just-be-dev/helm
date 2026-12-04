/**
 * A run that fails because another Pi process held the credential-store lock (Pi's
 * "Credential store modify failed … Lock file is already being held", from concurrent OAuth
 * refreshes) is retried after a short jittered delay, up to MAX_LOCK_RETRIES, before it ends in
 * `error` and is reported.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { RESUME_AFTER_LOCK_NOTE } from "../../src/daemon/supervisor/messages.ts";
import { MAX_LOCK_RETRIES } from "../../src/daemon/supervisor/supervisor.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { isCredentialLockError, isNetworkError } from "../../src/protocol/network.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, roleOf } from "./harness.ts";

const LOCK_ERROR = "Credential store modify failed for pi-sub-anthropic: Lock file is already being held";

function sessionOf(home: string, captainId: string, threadId: string): string {
	return join(home, "captains", captainId, "sessions", `${threadId}.jsonl`);
}

describe("supervisor: held credential-store lock", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-lock-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function start(world: FakePiWorld): Promise<Harness> {
		h = await boot(home, {
			world,
			plugin: { commandTimeoutMs: 200, stopTimeoutMs: 100, killWaitMs: 200, lockRetryDelayMs: 5 },
		});
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		return h;
	}

	it("classifies the lock error as its own transient kind, not a network error", () => {
		assert.equal(isCredentialLockError(LOCK_ERROR), true);
		assert.equal(isNetworkError(LOCK_ERROR), false);
		assert.equal(isCredentialLockError("401 Unauthorized"), false);
	});

	it("a crew run that hits the lock resumes by itself and reports once, with no error", async () => {
		let failures = 2;
		const world = new FakePiWorld({
			respond: ({ text, child }) => {
				if (roleOf(child) === "crew" && failures > 0) {
					failures--;
					return { text: "", error: LOCK_ERROR };
				}
				return `done: ${text.slice(0, 40)}`;
			},
		});
		const h = await start(world);
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		await waitFor(() => failures === 0 && h.supervisor.thread("board-1").state === "idle", 3000);
		assert.equal(
			h.eventsOf("thread.state").some((e) => e.threadId === "board-1" && e.state === "error"),
			false,
		);
		const history = world.history(sessionOf(home, "board", "board-1"));
		assert.ok(history.some((m) => m.role === "user" && m.text.includes(RESUME_AFTER_LOCK_NOTE)));
		const reports = await waitFor(() => {
			const r = h.eventsOf("captain.message").filter((e) => e.source === "report" && e.text.includes("board-1"));
			return r.length > 0 && r;
		});
		assert.equal(reports.length, 1);
		assert.doesNotMatch(reports[0]?.text ?? "", /Lock file/);
	});

	it("gives up after MAX_LOCK_RETRIES and only then reports the error", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) => (roleOf(child) === "crew" ? { text: "", error: LOCK_ERROR } : `ok: ${text}`),
		});
		const h = await start(world);
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		const failed = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error", 5000);
		assert.match(failed.error ?? "", /Lock file is already being held/);
		assert.match(failed.error ?? "", new RegExp(`retried it ${MAX_LOCK_RETRIES} times`));
		const runs = world.history(sessionOf(home, "board", "board-1")).filter((m) => m.role === "user").length;
		assert.equal(runs, MAX_LOCK_RETRIES + 1, "the first run and one per retry");
		const reports = await waitFor(() => {
			const r = h.eventsOf("captain.message").filter((e) => e.source === "report" && e.text.includes("board-1"));
			return r.length > 0 && r;
		});
		assert.equal(reports.length, 1, "one report, at the end");
	});

	it("a captain's turn that hits the lock resumes too, with no captain reply for the failure", async () => {
		let failures = 1;
		const world = new FakePiWorld({
			respond: ({ text }) => {
				if (text.includes("status?") && failures > 0) {
					failures--;
					return { text: "", error: LOCK_ERROR };
				}
				return `captain: ${text.slice(0, 40)}`;
			},
		});
		const h = await start(world);
		const replies = h.eventsOf("captain.reply").length;
		await h.client.request("captain.send", { captainId: "board", text: "status?" });
		await waitFor(() => h.eventsOf("captain.reply").length > replies, 3000);
		assert.equal(h.eventsOf("captain.reply").length, replies + 1);
		assert.equal(
			h.eventsOf("thread.state").some((e) => e.threadId === "board-captain" && e.state === "error"),
			false,
		);
		const texts = world.history(sessionOf(home, "board", "board-captain")).map((m) => m.text);
		assert.ok(texts.some((t) => t.includes(RESUME_AFTER_LOCK_NOTE)));
	});

	it("other errors are unchanged: they end in error at once", async () => {
		const world = new FakePiWorld({
			respond: ({ text, child }) =>
				roleOf(child) === "crew" ? { text: "", error: "400 invalid_request_error: bad input" } : `ok: ${text}`,
		});
		const h = await start(world);
		await h.client.request("thread.start", { captainId: "board", name: "A", task: "the task" });
		const failed = await h.event("thread.state", (e) => e.threadId === "board-1" && e.state === "error");
		assert.doesNotMatch(failed.error ?? "", /retried/);
		const runs = world.history(sessionOf(home, "board", "board-1")).filter((m) => m.role === "user").length;
		assert.equal(runs, 1);
	});
});
