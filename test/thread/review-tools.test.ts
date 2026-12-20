/**
 * The thread's guided review tools (src/extension/thread/tools.ts): review_skeleton, review_guide
 * (refused with errors, then accepted on the retry) and review_reply, against a real helmd with
 * fake Pi children. Also checks the instructions the thread and agent prompts carry.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { reviewPlugin } from "../../src/daemon/review/index.ts";
import { readDriveTemplate } from "../../src/store/templates.ts";
import { buildThreadPrompt } from "../../src/extension/thread/prompt.ts";
import { REVIEW_WRITING_GUIDANCE, SKELETON_INLINE_MAX, threadTools } from "../../src/extension/thread/tools.ts";
import type { Thread } from "../../src/protocol/index.ts";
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
		assert.equal(state.comments[0]?.replies?.[0]?.id, "r1");

		// The user follows up: the thread gets the place, the question, the answer and the follow-up.
		const fu = await h.client.request("review.followUp", { threadId: thread.id, commentId: "q1", text: "Which spec?" });
		assert.equal(fu.reply.id, "r2");
		assert.equal(fu.reply.author, "user");
		assert.equal(fu.reply.guideHead, head, "the follow-up records the version the user is on");
		const received = () =>
			h.world.children.filter((c) => c.options.env?.HELM_THREAD_ID === thread.id).flatMap((c) => c.received);
		await waitFor(() => received().some((m) => m.text.includes("followed up on their review comment [q1]")));
		const msg = received().find((m) => m.text.includes("[q1]") && m.text.includes("Which spec?"))?.text ?? "";
		assert.match(msg, /src\/core\.ts/);
		assert.match(msg, /Why 33\?/);
		assert.match(msg, /The spec says 33\./);
		assert.match(msg, /review_reply/);
		// The user folds the conversation; a new answer unfolds it.
		const folded = await h.client.request("review.setState", {
			threadId: thread.id,
			collapse: { commentId: "q1", collapsed: true },
		});
		assert.equal(folded.state.comments[0]?.collapsed, true);
		await assert.rejects(
			h.client.request("review.setState", { threadId: thread.id, collapse: { commentId: "nope", collapsed: true } }),
			/no review comment nope/,
		);
		const again = await runTool(tools, "review_reply", { commentId: "q1", text: "RFC 9999." });
		assert.match(again.text, /q1/);
		assert.equal(
			(await h.client.request("review.state", { threadId: thread.id })).state.comments[0]?.collapsed,
			undefined,
			"a new reply unfolds the conversation",
		);
		const after = (await h.client.request("review.state", { threadId: thread.id })).state.comments[0]?.replies ?? [];
		assert.deepEqual(
			after.map((r) => [r.id, r.author, r.text]),
			[
				["r1", thread.id, "The spec says 33."],
				["r2", "user", "Which spec?"],
				["r3", thread.id, "RFC 9999."],
			],
		);

		// A question asked now (Ask): sent without a verdict, marked asked, answered inline.
		const asked = await h.client.request("review.ask", {
			threadId: thread.id,
			comment: { id: "a1", anchor: { hunkId: id, startLine: 4 }, text: "What is the opaque type?" },
		});
		assert.equal(asked.comment.asked, true);
		assert.ok(asked.comment.sentAt);
		await waitFor(() => received().some((m) => m.text.includes("asked a question")));
		const q = received().find((m) => m.text.includes("asked a question"))?.text ?? "";
		assert.match(q, /src\/core\.ts line 4/);
		assert.match(q, /> \+export const c3 = 33;/);
		assert.match(q, /What is the opaque type\?/);
		assert.match(q, /review_reply \(comment id `a1`\)/);
		assert.match(q, /do not change the code/);
		const st = (await h.client.request("review.state", { threadId: thread.id })).state;
		assert.equal(st.verdict, undefined, "no verdict");
		await assert.rejects(
			h.client.request("review.ask", { threadId: thread.id, comment: { id: "a1", anchor: { hunkId: id }, text: "x" } }),
			/was sent/,
		);
		await runTool(tools, "review_reply", { commentId: "a1", text: "A branded string." });
		const answered = (await h.client.request("review.state", { threadId: thread.id })).state.comments.find(
			(c) => c.id === "a1",
		);
		assert.equal(answered?.replies?.[0]?.text, "A branded string.");

		// An archived thread would not answer: the follow-up is refused, nothing stored.
		await h.client.request("thread.archive", { threadId: thread.id });
		await assert.rejects(
			h.client.request("review.ask", { threadId: thread.id, comment: { id: "a2", anchor: {}, text: "Hello?" } }),
			/archived/,
		);
		await assert.rejects(
			h.client.request("review.followUp", { threadId: thread.id, commentId: "q1", text: "Still there?" }),
			/archived/,
		);
		const kept = (await h.client.request("review.state", { threadId: thread.id })).state.comments[0]?.replies ?? [];
		assert.equal(kept.length, 3);
	});

	it("takes the guide from a file: all errors in one refusal, fixed in place, longer overview kept", async () => {
		const { h, thread } = await setup();
		const child = await h.child("thread", thread.id);
		const tools = new Map(threadTools({ client: async () => child }).map((t) => [t.name, t]));
		const sk = await runTool(tools, "review_skeleton", {});
		const { head } = sk.details as { head: string };
		const id = /- (src\/core\.ts#\S+)/.exec(sk.text)?.[1] ?? "";
		const typo = `${id.slice(0, -1)}${id.endsWith("0") ? "1" : "0"}`;
		const overview = `Asked to change c3. ${"Long context. ".repeat(200)}`.trim();
		assert.ok(overview.length > 1500 && overview.length < 6000);
		const guide = (hunk: string, risk: string) =>
			`# Core\n\n## Overview\n${overview}\n\n## Group g1: Core\nsummary: Changes c3.\nattention: judgment\nrisk: ${risk}\n\nOne constant.\n\nhunks:\n- ${hunk} the point\n\n## Checks\n- mise run check passed\n`;
		const path = join(home, "guide.md");
		writeFileSync(path, guide(typo, "severe"));

		const both = await runTool(tools, "review_guide", { head, path, title: "x" });
		assert.match(both.text, /either path or the inline fields/);

		const bad = await runTool(tools, "review_guide", { head, path });
		assert.match(bad.text, new RegExp(`Fix all of these in ${path.replace(/[.\\/]/g, "\\$&")}`));
		assert.match(bad.text, /risk "severe" must be high, medium, low/, "the parse error");
		assert.match(
			bad.text,
			new RegExp(
				`unknown hunk id "${typo.replace(/[.#]/g, "\\$&")}" \\(nearest in src/core\\.ts: ${id.replace(/[.#]/g, "\\$&")}\\)`,
			),
		);
		assert.match(bad.text, /1 hunk not in any group/);

		writeFileSync(path, guide(id, "low"));
		const ok = await runTool(tools, "review_guide", { head, path });
		assert.match(ok.text, new RegExp(`helm://review/${thread.id}`));
		assert.doesNotMatch(ok.text, /cut/);
		const got = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(got.guide.overview, overview, "a file keeps an overview over the inline limit");
		assert.equal(got.guide.groups[0]?.hunks[0]?.note, "the point");

		// Inline, the same overview is cut with a note, not refused.
		const inline = await runTool(tools, "review_guide", {
			head,
			title: "Core",
			overview,
			groups: [{ id: "g1", title: "Core", summary: "s", attention: "skim", risk: "low", why: "w", hunks: [{ id }] }],
		});
		assert.match(inline.text, /overview: \d+ characters, cut to the limit of 1500 \(a guide file allows 6000\)/);
		const cut = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(cut.guide.overview.length, 1500);
		assert.match(cut.guide.overview, /Cut by Helm/);
	});

	it("writes a big skeleton to a file and returns its path and a summary", async () => {
		const files = Object.fromEntries(
			Array.from({ length: 120 }, (_, i) => [`src/m${i}.ts`, `export const value${i} = ${i};\n`]),
		);
		const repo = makeRepo(join(home, "big"), files);
		const harness = await boot(home, { plugins: [reviewPlugin()] });
		h = harness;
		await harness.client.request("agent.create", { name: "Big", purpose: "p", projectDir: repo, firstMessage: "hi" });
		const { thread } = await harness.client.request("thread.start", { agentId: "big", name: "Many", task: "t" });
		await waitFor(() => harness.supervisor.thread(thread.id).state === "idle");
		const wt = thread.worktree?.path ?? "";
		for (let i = 0; i < 120; i++) {
			writeFileSync(join(wt, `src/m${i}.ts`), `export const value${i} = ${i * 1000}; // a longer changed line ${i}\n`);
		}
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "many");
		const child = await harness.child("thread", thread.id);
		const tools = new Map(threadTools({ client: async () => child }).map((t) => [t.name, t]));
		const before = process.env.TMPDIR;
		process.env.TMPDIR = home;
		try {
			const sk = await runTool(tools, "review_skeleton", {});
			const { path = "", head } = sk.details as { path?: string; head: string };
			assert.ok(path.startsWith(home), sk.text);
			assert.ok(existsSync(path));
			assert.ok(sk.text.length < SKELETON_INLINE_MAX, `${sk.text.length}`);
			assert.match(sk.text, /120 files, 120 hunks/);
			assert.ok(sk.text.includes(path));
			assert.match(sk.text, /- src\/m\d+\.ts \[modified\] \+1 -1, 1 hunk/);
			assert.match(sk.text, /… 80 more files/);
			assert.ok(sk.text.includes(head));
			const full = readFileSync(path, "utf8");
			assert.ok(full.length > SKELETON_INLINE_MAX);
			assert.match(full, /- src\/m0\.ts#[0-9a-f]{8}/);
		} finally {
			if (before === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = before;
		}
	});

	it("reads replies of older files (no ids) as r1, r2", async () => {
		const { withReplyIds } = await import("../../src/daemon/review/service.ts");
		const out = withReplyIds(
			[
				{ text: "a", createdAt: "x" },
				{ text: "b", createdAt: "y" },
			],
			"t1",
		);
		assert.deepEqual(
			out.map((r) => [r.id, r.author]),
			[
				["r1", "t1"],
				["r2", "t1"],
			],
		);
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
			assert.match(text, /path/);
		}
	});

	it("asks for before/after screenshots on UI changes, and says a capture is not proof", () => {
		assert.match(REVIEW_WRITING_GUIDANCE, /mise run review:capture/);
		assert.match(REVIEW_WRITING_GUIDANCE, /:::gallery side-by-side/);
		assert.match(REVIEW_WRITING_GUIDANCE, /write none as the src/);
		assert.match(REVIEW_WRITING_GUIDANCE, /A capture is not proof: list the checks that ran/);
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
