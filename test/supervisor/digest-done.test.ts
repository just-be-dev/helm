/**
 * `digest.done`: one done item on top of the list without resending it (the captain's
 * digest_done tool and task_update digest: true), the 10-item cap, and digest.set staying as it was.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { DIGEST_DONE_MAX } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("digest.done", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-done-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	const start = async () => {
		h = await boot(home, { world: new FakePiWorld() });
		await h.client.request("captain.create", { name: "Board", purpose: "p", firstMessage: "hi" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		return h.child("captain", "board-captain");
	};

	it("prepends, keeps the newest 10, keeps needs-you and the headline, dedupes by text", async () => {
		const captain = await start();
		await captain.request("digest.set", {
			digest: { headline: "Start", needsYou: [{ id: "q", text: "Approve?" }], done: [{ text: "Old" }] },
		});
		const changed = h!.event("digest.changed", (e) => e.digest.done[0]?.text === "First");
		const first = await captain.request("digest.done", {
			add: { text: "  First \n", threadId: "board-1" },
		});
		await changed;
		assert.equal(first.digest.done[0]?.text, "First");
		assert.equal(first.digest.done[0]?.threadId, "board-1");
		assert.equal(first.digest.done[0]?.id, first.itemId);
		assert.equal(first.digest.done[1]?.text, "Old");
		assert.equal(first.digest.headline, "Start");
		assert.deepEqual(
			first.digest.needsYou.map((i) => i.id),
			["q"],
		);

		for (let i = 0; i < DIGEST_DONE_MAX + 2; i++) {
			await captain.request("digest.done", { add: { text: `Item ${i}`, link: `https://x.dev/${i}` } });
		}
		const capped = await captain.request("digest.done", {
			add: { text: "Item 5" },
			headline: "All merged",
		});
		assert.equal(capped.digest.done.length, DIGEST_DONE_MAX);
		assert.equal(capped.digest.headline, "All merged");
		// "Item 5" moved to the top, kept its id and link, and is not listed twice.
		assert.equal(capped.digest.done[0]?.text, "Item 5");
		assert.equal(capped.digest.done[0]?.link, "https://x.dev/5");
		assert.equal(capped.digest.done.filter((i) => i.text === "Item 5").length, 1);
		assert.deepEqual(
			capped.digest.done.map((i) => i.text),
			["Item 5", "Item 11", "Item 10", "Item 9", "Item 8", "Item 7", "Item 6", "Item 4", "Item 3", "Item 2"],
		);
		assert.equal(capped.digest.needsYou.length, 1, "needs-you untouched");

		// A resolved needs-you item does not go to done.
		const resolved = await captain.request("digest.needsYou", { resolve: "q" });
		assert.equal(resolved.digest.done[0]?.text, "Item 5");
		assert.ok(!resolved.digest.done.some((i) => i.id === "q"));
		assert.equal(resolved.digest.done.length, DIGEST_DONE_MAX);

		await assert.rejects(captain.request("digest.done", { add: { text: " " } } as never), /add.text is required/);
		await assert.rejects(captain.request("digest.done", {} as never), /digest\.done: Missing key\n {2}at \["add"\]/);
	});

	// (The digest_set tool keeps lists it is not given; see test/captain/captain.test.ts.)
	it("digest.set: a full list replaces done, newest first, its first 10 kept", async () => {
		const captain = await start();
		const list = Array.from({ length: DIGEST_DONE_MAX + 2 }, (_, i) => ({ text: `D${i}` }));
		const set = await captain.request("digest.set", { digest: { headline: "h", done: list } });
		assert.deepEqual(
			set.digest.done.map((i) => i.text),
			list.slice(0, DIGEST_DONE_MAX).map((i) => i.text),
		);
		const cleared = await captain.request("digest.set", { digest: { headline: "new", done: [] } });
		assert.equal(cleared.digest.done.length, 0);
	});

	it("only the captain itself or the user writes it", async () => {
		const captain = await start();
		const byUser = await h!.client.request("digest.done", { captainId: "board", add: { text: "From the user" } });
		assert.equal(byUser.digest.done[0]?.text, "From the user");
		await h!.client.request("captain.create", { name: "Other", purpose: "p2", firstMessage: "hi" });
		await assert.rejects(captain.request("digest.done", { captainId: "other", add: { text: "x" } }));
	});
});
