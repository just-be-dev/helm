/**
 * Guided review of a branch already merged into its base (src/daemon/review/service.ts
 * `reviewBase`): the diff stays what was reviewed, against the base the guide pinned or, without
 * one, the fork point; a hunk that truly left the branch (an amend) is still gone.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { reviewPlugin } from "../../src/daemon/review/index.ts";
import type { Thread } from "../../src/protocol/index.ts";
import { git, makeRepo, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const lines = (n: number, f: (i: number) => string): string =>
	`${Array.from({ length: n }, (_, i) => f(i)).join("\n")}\n`;

const FILES = {
	"src/core.ts": lines(30, (i) => `export const c${i} = ${i};`),
	"src/extra.ts": lines(30, (i) => `export const e${i} = ${i};`),
};

describe("guided review: a branch merged into its base", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rvm-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup(): Promise<{ h: Harness; thread: Thread; repo: string; wt: string; branch: string }> {
		const repo = makeRepo(join(home, "proj"), FILES);
		const harness = await boot(home, { plugins: [reviewPlugin()] });
		h = harness;
		await harness.client.request("agent.create", { name: "Board", purpose: "p", projectDir: repo, firstMessage: "hi" });
		const { thread } = await harness.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		await waitFor(() => harness.supervisor.thread(thread.id).state === "idle");
		const wt = thread.worktree?.path ?? "";
		writeFileSync(join(wt, "src/core.ts"), FILES["src/core.ts"].replace("c3 = 3", "c3 = 33"));
		writeFileSync(join(wt, "src/extra.ts"), FILES["src/extra.ts"].replace("e20 = 20", "e20 = 2020"));
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "work");
		return { h: harness, thread, repo, wt, branch: thread.worktree?.branch ?? "" };
	}

	/** Main moves on, then takes the branch with a merge commit. */
	function merge(repo: string, branch: string): void {
		writeFileSync(join(repo, "OTHER.md"), "other work\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "other work on main");
		git(repo, "merge", "-q", "--no-ff", "-m", `Merge ${branch}`, branch);
	}

	async function submit(h: Harness, thread: Thread, head: string, hunks: string[]): Promise<void> {
		const child = await h.child("thread", thread.id);
		const ok = await child.request("review.submitGuide", {
			head,
			guide: {
				title: "Work",
				overview: "o",
				groups: [
					{
						id: "g1",
						title: "All",
						summary: "s",
						attention: "skim",
						risk: "low",
						why: "w",
						hunks: hunks.map((id) => ({ id })),
					},
				],
			},
		});
		assert.equal(ok.accepted, true, ok.errors.join("\n"));
	}

	it("keeps the reviewed diff after the merge, with a pinned base, and serves a deleted branch at its guide's head", async () => {
		const { h, thread, repo, wt, branch } = await setup();
		const before = await h.client.request("review.get", { threadId: thread.id });
		const ids = before.skeleton.files.flatMap((f) => f.hunks.map((x) => x.id));
		assert.equal(ids.length, 2);
		await submit(h, thread, before.head, ids);
		merge(repo, branch);

		const after = await h.client.request("review.get", { threadId: thread.id, hunks: ids });
		assert.equal(after.merged, true);
		assert.equal(after.base, before.base, "the base the guide was written against");
		assert.equal(after.skeleton.totals.files, 2);
		assert.equal(after.guide.source, "author");
		assert.equal(after.stale, undefined);
		assert.deepEqual(
			after.hunks?.map((x) => x.id),
			ids,
		);
		assert.equal((await h.client.request("review.get", { threadId: thread.id, head: before.head })).merged, true);

		// The branch is deleted after the merge: served at the guide's head.
		git(wt, "checkout", "-q", "--detach");
		git(repo, "branch", "-q", "-D", branch);
		const gone = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(gone.head, before.head);
		assert.equal(gone.skeleton.totals.files, 2);
	});

	it("falls back to the merge commit's first parent without a guide for the head", async () => {
		const { h, thread, repo, branch } = await setup();
		const before = await h.client.request("review.get", { threadId: thread.id });
		merge(repo, branch);
		const after = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(after.guide.source, "flat");
		assert.equal(after.merged, true);
		assert.equal(after.base, before.base);
		assert.equal(after.skeleton.totals.files, 2);
		assert.equal(after.skeleton.totals.hunks, 2);
	});

	it("does not call an unmerged branch merged, and an amended hunk is gone", async () => {
		const { h, thread, wt } = await setup();
		const before = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(before.merged, undefined);
		const ids = before.skeleton.files.flatMap((f) => f.hunks.map((x) => x.id));
		await submit(h, thread, before.head, ids);
		const extra = before.skeleton.files.find((f) => f.path === "src/extra.ts")?.hunks[0]?.id ?? "";

		// Amend: the extra.ts change leaves the branch.
		writeFileSync(join(wt, "src/extra.ts"), FILES["src/extra.ts"]);
		git(wt, "add", ".");
		git(wt, "commit", "-q", "--amend", "-m", "work");
		const after = await h.client.request("review.get", { threadId: thread.id, hunks: ids });
		assert.ok(after.stale, "the guide is for the old head");
		assert.equal(after.skeleton.totals.files, 1);
		assert.ok(!after.hunks?.some((x) => x.id === extra), "the amended hunk is not in the branch any more");
		assert.equal(after.hunks?.length, 1);
	});
});
