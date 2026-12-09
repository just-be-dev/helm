/**
 * thread.progress: a thread's one-line status for the user. helmd keeps the latest on the thread,
 * publishes `thread.progress`, shows it in the activity picture, and does not wake the agent.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("supervisor: thread progress", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-progress-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("stores the latest line, publishes it, and does not wake the agent", async () => {
		h = await boot(home, { world: new FakePiWorld() });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Doc", task: "write" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const delivered = (): number => h?.world.children.reduce((n, c) => n + c.received.length, 0) ?? 0;
		const before = delivered();
		const child = await h.child("thread", thread.id);

		const first = await child.request("thread.progress", { text: "  plan made:\n3 files  " });
		assert.equal(first.progress.text, "plan made: 3 files", "one line");
		const image = join(home, "shot.png");
		writeFileSync(image, png(4, 4));
		await child.request("thread.progress", { text: "tests green", image });

		const ev = await h.event("thread.progress", (e) => e.progress.text === "tests green");
		assert.equal(ev.threadId, thread.id);
		assert.equal(ev.agentId, "board");
		assert.equal(ev.progress.image, image);
		const read = await h.client.request("thread.get", { threadId: thread.id });
		assert.equal(read.thread.progress?.text, "tests green", "the latest is kept");
		const activity = await h.client.request("activity.get", { threadId: thread.id });
		assert.equal(activity.threads[0]?.progress?.text, "tests green");

		await assert.rejects(
			child.request("thread.progress", { text: "x", image: join(home, "missing.png") }),
			(e) => (e as HelmError).code === ErrorCode.InvalidParams,
		);
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(h.supervisor.thread("board-agent").state, "idle", "the agent is not woken");
		assert.equal(delivered(), before, "nothing is delivered to any Pi");
	});
});
