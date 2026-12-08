/**
 * The thread's guided review tools (src/extension/thread/tools.ts): review_skeleton, review_guide
 * (refused with errors, then accepted on the retry) and review_reply, against a real helmd with
 * fake Pi children. Also checks the instructions the thread and agent prompts carry.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { reviewPlugin } from "../../src/daemon/review/index.ts";
import { buildThreadPrompt } from "../../src/extension/thread/prompt.ts";
import { threadTools } from "../../src/extension/thread/tools.ts";
import type { Thread } from "../../src/protocol/index.ts";
import { readDriveTemplate } from "../../src/store/templates.ts";
import { runTool } from "../agent/harness.ts";
import { git, makeRepo, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "../supervisor/harness.ts";

const FILES = {
	"src/core.ts": `${Array.from({ length: 30 }, (_, i) => `export const c${i} = ${i};`).join("\n")}\n`,
};

describe("thread review tools", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rvt-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup(): Promise<{ h: Harness; thread: Thread }> {
		const repo = makeRepo(join(home, "proj"), FILES);
		const harness = await boot(home, { plugins: [reviewPlugin()] });
		h = harness;
		await harness.client.request("agent.create", { name: "Board", purpose: "p", projectDir: repo, firstMessage: "hi" });
		const { thread } = await harness.client.request("thread.start", { agentId: "board", name: "Fix", task: "t" });
		await waitFor(() => harness.supervisor.thread(thread.id).state === "idle");
		const wt = thread.worktree?.path ?? "";
		writeFileSync(join(wt, "src/core.ts"), FILES["src/core.ts"].replace("c3 = 3", "c3 = 33"));
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "work");
		return { h: harness, thread };
	}

	it("lists the skeleton, returns validator errors for a retry, stores the guide, and replies to comments", async () => {
		const { h, thread } = await setup();
		const child = await h.child("thread", thread.id);
		const tools = new Map(threadTools({ client: async () => child }).map((t) => [t.name, t]));

		const sk = await runTool(tools, "review_skeleton", {});
		const { head } = sk.details as { head: string };
		const id = /- (src\/core\.ts#\S+)/.exec(sk.text)?.[1] ?? "";
		assert.ok(id, sk.text);
		assert.match(sk.text, /c3 = 33/);
		assert.ok(sk.text.includes(head));

		const group = (hunk: string) => ({
			id: "g1",
			title: "Core",
			summary: "Changes c3.",
			attention: "judgment",
			risk: "low",
			why: "One constant.",
			hunks: [{ id: hunk }],
		});
		const base = { head, title: "Core", overview: "Asked to change c3.", checks: ["mise run check passed"] };
		const bad = await runTool(tools, "review_guide", { ...base, groups: [group("nope#00000000")] });
		assert.match(bad.text, /refused/);
		assert.match(bad.text, /nope#00000000/);

		const ok = await runTool(tools, "review_guide", { ...base, groups: [group(id)] });
		assert.match(ok.text, new RegExp(`helm://review/${thread.id}`));
		const got = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(got.guide.source, "author");
		assert.deepEqual(got.guide.checks, ["mise run check passed"]);

		// A question as a review comment, sent to the thread, answered with review_reply.
		await h.client.request("review.setState", {
			threadId: thread.id,
			comment: { id: "q1", anchor: { hunkId: id }, text: "Why 33?" },
		});
		await assert.rejects(runTool(tools, "review_reply", { commentId: "q1", text: "x" }), /not been sent/);
		await h.client.request("artifact.sendComments", { agentId: "board", id: thread.id, review: true });
		const reply = await runTool(tools, "review_reply", { commentId: "q1", text: "The spec says 33." });
		assert.match(reply.text, /q1/);
		const { state } = await h.client.request("review.state", { threadId: thread.id });
		assert.equal(state.comments[0]?.replies?.[0]?.text, "The spec says 33.");
	});

	it("tells threads how to write the guide", () => {
		const rules = readDriveTemplate("THREADS.md");
		assert.match(rules, /## Review guide/);
		for (const text of [rules, buildThreadPrompt(promptInput())]) {
			assert.match(text, /whole branch diff/);
			assert.match(text, /never per commit/);
			assert.match(text, /invent risks/);
			assert.match(text, /overview/);
			assert.match(text, /checks/);
			assert.match(text, /review_skeleton/);
		}
	});
});

function promptInput(): Parameters<typeof buildThreadPrompt>[0] {
	// SAFETY: buildThreadPrompt reads only these fields.
	return {
		thread: { id: "t-1", name: "T", cwd: "/w" },
		agent: { name: "A", purpose: "p" },
		drivePath: "/d",
	} as unknown as Parameters<typeof buildThreadPrompt>[0];
}
