/**
 * artifact.comments / saveComment / deleteComment / sendComments over the socket (DESIGN.md
 * "Artifacts", Comments): drafts persist in the Drive, sending reaches the publishing thread (or
 * its agent once that thread is archived), and sent comments are kept, marked sent.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { artifactReply } from "../../src/extension/agent/artifact-tool.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const code = (error: unknown): number => (error as HelmError).code;

const DOC = "# Plan\n\n## Storage\n\nDrafts live in the app.\n\nThe end.\n";
const QUOTE = "Drafts live in the app.";

describe("supervisor: artifact comments", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-comments-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup() {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Doc", task: "write" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const workThread = await h.child("thread", thread.id);
		await workThread.request("artifact.publish", { title: "Plan", kind: "markdown", body: DOC });
		return { h, world, threadId: thread.id, workThread };
	}

	const anchor = { quote: QUOTE, prefix: "## Storage\n\n", suffix: "\n\nThe end.", start: DOC.indexOf(QUOTE), line: 1 };

	it("saves, edits and deletes drafts in the Drive", async () => {
		const { h } = await setup();
		const base = { agentId: "board", id: "plan" };
		const first = await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, anchor: { ...anchor, headings: ["Plan", "Storage"] }, text: "Why not helmd?" },
		});
		assert.equal(first.comment.anchor?.line, 5, "helmd counts the line");
		await h.client.request("artifact.saveComment", { ...base, comment: { id: "c2", version: 1, text: "Shorter." } });
		const edited = await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, text: "Why not in helmd?" },
		});
		assert.deepEqual(edited.comment.anchor, first.comment.anchor, "an edit keeps the passage");
		assert.equal(edited.comment.createdAt, first.comment.createdAt);
		const file = JSON.parse(readFileSync(join(home, "agents/board/drive/artifacts/plan/comments.json"), "utf8"));
		assert.deepEqual(
			file.comments.map((c: { id: string; text: string }) => [c.id, c.text]),
			[
				["c1", "Why not in helmd?"],
				["c2", "Shorter."],
			],
		);
		assert.deepEqual(await h.client.request("artifact.deleteComment", { ...base, commentId: "c2" }), { deleted: true });
		const { comments } = await h.client.request("artifact.comments", base);
		assert.deepEqual(
			comments.map((c) => c.id),
			["c1"],
		);
		await assert.rejects(
			h.client.request("artifact.saveComment", {
				...base,
				comment: { id: "c3", version: 1, anchor: { ...anchor, quote: "not there" }, text: "x" },
			}),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		await assert.rejects(
			h.client.request("artifact.saveComment", { ...base, comment: { id: "c3", version: 7, text: "x" } }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});

	it("only the user's tools may comment", async () => {
		const { workThread } = await setup();
		await assert.rejects(
			workThread.request("artifact.saveComment", {
				agentId: "board",
				id: "plan",
				comment: { id: "c", version: 1, text: "x" },
			}),
			(e) => code(e) === ErrorCode.Forbidden,
		);
		await assert.rejects(
			workThread.request("artifact.comments", { agentId: "board", id: "plan" }),
			(e) => code(e) === ErrorCode.Forbidden,
		);
	});

	it("sends the drafts to the publishing crew thread and marks them sent", async () => {
		const { h, world, threadId: workThreadId } = await setup();
		const base = { agentId: "board", id: "plan" };
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, anchor, text: "Store them in helmd." },
		});
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c2", version: 1, text: "Add a diagram." },
		});
		const r = await h.client.request("artifact.sendComments", base);
		assert.deepEqual(r.to, { threadId: workThreadId, agentId: "board" });
		assert.deepEqual(
			r.sent.map((c) => c.id),
			["c1", "c2"],
		);
		assert.ok(r.sent.every((c) => c.sentAt && c.sentTo?.threadId === workThreadId));
		const got = await waitFor(() =>
			world.children
				.flatMap((c) => c.received)
				.find((m) => m.text.startsWith("[helm] The user left 2 comments on the artifact")),
		);
		assert.match(got.text, /> Drafts live in the app\./);
		assert.match(got.text, /Store them in helmd\./);
		assert.match(got.text, /same id \(`plan`\)/);
		await assert.rejects(
			h.client.request("artifact.sendComments", base),
			(e) => code(e) === ErrorCode.InvalidParams,
			"nothing left to send",
		);
		await assert.rejects(
			h.client.request("artifact.saveComment", { ...base, comment: { id: "c1", version: 1, text: "changed" } }),
			(e) => code(e) === ErrorCode.InvalidState,
			"a sent comment no longer changes",
		);
		const { comments } = await h.client.request("artifact.comments", base);
		assert.ok(
			comments.every((c) => c.sentAt),
			"sent comments are kept",
		);
	});

	it("falls back to the captain when the publishing thread is archived", async () => {
		const { h, threadId: workThreadId } = await setup();
		const base = { agentId: "board", id: "plan" };
		await h.client.request("thread.archive", { threadId: workThreadId });
		await h.client.request("artifact.saveComment", { ...base, comment: { id: "c1", version: 1, text: "Tighten it." } });
		const r = await h.client.request("artifact.sendComments", base);
		assert.deepEqual(r.to, { threadId: "board-agent", agentId: "board", fallbackFrom: workThreadId });
		const ev = await h.event("agent.message", (e) => e.text.includes("Tighten it."));
		assert.equal(ev.source, "user");
		assert.match(ev.text, /archived or gone, so the comments came to you/);
	});

	it("a question: sent on its own, answered with artifact.reply (an event), followed up with the exchange quoted", async () => {
		const { h, world, threadId: workThreadId, workThread } = await setup();
		const base = { agentId: "board", id: "plan" };
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, anchor, text: "Change the storage." },
		});
		const saved = await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "q1", version: 1, anchor, text: "Why the app?", kind: "question" },
		});
		assert.equal(saved.comment.kind, "question");
		await assert.rejects(
			workThread.request("artifact.reply", { id: "plan", commentId: "q1", text: "early" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"an unsent question takes no reply",
		);
		const asked = await h.client.request("artifact.sendComments", { ...base, commentIds: ["q1"] });
		assert.deepEqual(
			asked.sent.map((c) => c.id),
			["q1"],
		);
		const got = await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user asked a question")),
		);
		assert.match(got.text, /Question `q1`, on v1/);
		assert.match(got.text, /artifact_reply/);
		assert.doesNotMatch(got.text, /Change the storage/, "the revision draft stays behind");

		await assert.rejects(
			workThread.request("artifact.reply", { id: "plan", commentId: "c1", text: "no" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"a revision comment takes no reply",
		);
		await assert.rejects(
			h.client.request("artifact.reply", { id: "plan", commentId: "q1", text: "x" }),
			(e) => code(e) === ErrorCode.Forbidden,
			"the user's views ask; agents answer",
		);
		// The agent's tool, on the crew thread's own connection: tool → helmd → comments.json → event.
		const tool = artifactReply({ client: async () => workThread });
		const answered = await tool.execute(
			"call-1",
			{ id: "plan", commentId: "q1", text: "Because **drafts** are local." },
			undefined,
			undefined,
			// SAFETY: the tool reads nothing from Pi's context.
			{} as never,
		);
		const first = answered.content[0];
		assert.match(first?.type === "text" ? first.text : "", /Replied to question q1 on artifact plan/);
		const ev = await h.event("artifact.comment", (e) => e.comment.id === "q1" && e.threadId === workThreadId);
		assert.equal(ev.artifactId, "plan");
		assert.equal(ev.comment.replies?.[0]?.author, workThreadId);
		assert.equal(ev.comment.replies?.[0]?.text, "Because **drafts** are local.");

		const follow = await h.client.request("artifact.followUp", {
			...base,
			commentId: "q1",
			text: "And on another machine?",
		});
		assert.deepEqual(
			follow.comment.replies?.map((r) => r.author),
			[workThreadId, "user"],
		);
		assert.deepEqual(follow.to, { threadId: workThreadId, agentId: "board" });
		const followed = await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user followed up")),
		);
		assert.match(followed.text, /Why the app\?/);
		assert.match(followed.text, /Because \*\*drafts\*\* are local\./);
		assert.match(followed.text, /And on another machine\?/);
		await h.event("artifact.comment", (e) => e.comment.replies?.length === 2);

		const { comments } = await h.client.request("artifact.comments", base);
		const stored = comments.find((c) => c.id === "q1");
		assert.equal(stored?.replies?.length, 2);
		assert.ok(
			comments.find((c) => c.id === "c1" && !c.sentAt),
			"the revision comment is still a draft",
		);
		const file = JSON.parse(readFileSync(join(home, "agents/board/drive/artifacts/plan/comments.json"), "utf8"));
		assert.equal(file.comments.find((c: { id: string }) => c.id === "q1").replies.length, 2);
		await assert.rejects(
			h.client.request("artifact.followUp", { ...base, commentId: "c1", text: "?" }),
			(e) => code(e) === ErrorCode.InvalidState,
		);
	});

	it("a proposed change: stored with the answer, accepted into the drafts on the question's passage, delivered on Send", async () => {
		const { h, world, threadId: workThreadId, workThread } = await setup();
		const base = { agentId: "board", id: "plan" };
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "q1", version: 1, anchor, text: "Why the app?", kind: "question" },
		});
		await h.client.request("artifact.sendComments", { ...base, commentIds: ["q1"] });
		await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user asked a question")),
		);
		const tool = artifactReply({ client: async () => workThread });
		const answered = await tool.execute(
			"call-1",
			{ id: "plan", commentId: "q1", text: "It is local.", proposal: "- Say drafts live in helmd\n- Add a diagram" },
			undefined,
			undefined,
			// SAFETY: the tool reads nothing from Pi's context.
			{} as never,
		);
		const first = answered.content[0];
		assert.match(first?.type === "text" ? first.text : "", /with your proposed change/);
		const ev = await h.event("artifact.comment", (e) => e.comment.id === "q1" && e.threadId === workThreadId);
		assert.deepEqual(ev.comment.replies?.[0]?.proposal, { text: "- Say drafts live in helmd\n- Add a diagram" });
		await workThread.request("artifact.reply", {
			id: "plan",
			commentId: "q1",
			text: "Or not.",
			proposal: "Drop the section.",
		});
		await workThread.request("artifact.reply", { id: "plan", commentId: "q1", text: "No change.", proposal: "  " });

		let { comments } = await h.client.request("artifact.comments", base);
		const replies = comments.find((c) => c.id === "q1")?.replies ?? [];
		assert.deepEqual(
			replies.map((r) => r.proposal?.text),
			["- Say drafts live in helmd\n- Add a diagram", "Drop the section.", undefined],
			"stored with its reply; a blank proposal is none",
		);
		await assert.rejects(
			workThread.request("artifact.resolveProposal", { ...base, commentId: "q1", replyId: "r1", action: "accept" }),
			(e) => code(e) === ErrorCode.Forbidden,
			"only the user accepts",
		);
		await assert.rejects(
			h.client.request("artifact.resolveProposal", { ...base, commentId: "q1", replyId: "r3", action: "accept" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"r3 proposes nothing",
		);

		const accepted = await h.client.request("artifact.resolveProposal", {
			...base,
			commentId: "q1",
			replyId: "r1",
			action: "accept",
			note: "Keep it short.",
		});
		const draft = accepted.draft;
		assert.ok(draft);
		assert.equal(draft.sentAt, undefined, "a draft, not sent");
		assert.equal(draft.kind, undefined, "a revision comment");
		assert.equal(draft.version, 1);
		assert.deepEqual(draft.anchor, comments.find((c) => c.id === "q1")?.anchor, "on the question's passage");
		assert.equal(draft.text, "- Say drafts live in helmd\n- Add a diagram\n\nKeep it short.");
		assert.deepEqual(draft.proposedIn, { commentId: "q1", replyId: "r1" });
		assert.equal(accepted.comment.replies?.[0]?.proposal?.state, "accepted");
		assert.equal(accepted.comment.replies?.[0]?.proposal?.commentId, draft.id);
		await h.event("artifact.comment", (e) => e.comment.replies?.[0]?.proposal?.state === "accepted");
		await assert.rejects(
			h.client.request("artifact.resolveProposal", { ...base, commentId: "q1", replyId: "r1", action: "dismiss" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"resolved once",
		);

		const dismissed = await h.client.request("artifact.resolveProposal", {
			...base,
			commentId: "q1",
			replyId: "r2",
			action: "dismiss",
		});
		assert.equal(dismissed.draft, undefined);
		assert.equal(dismissed.comment.replies?.[1]?.proposal?.state, "dismissed");
		assert.ok(dismissed.comment.replies?.[1]?.proposal?.resolvedAt);

		// The accepted draft goes with the next Send, through the usual comment route.
		const sent = await h.client.request("artifact.sendComments", base);
		assert.deepEqual(
			sent.sent.map((c) => c.id),
			[draft.id],
		);
		assert.deepEqual(sent.to, { threadId: workThreadId, agentId: "board" });
		const got = await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user left a comment")),
		);
		assert.match(got.text, /A change you proposed in your answer to question `q1`, accepted by the user, on v1/);
		assert.match(got.text, /> Drafts live in the app\./);
		assert.match(got.text, /Say drafts live in helmd/);
		assert.match(got.text, /Keep it short\./);
		assert.match(got.text, /publish the new version with artifact_publish/);
		({ comments } = await h.client.request("artifact.comments", base));
		assert.ok(comments.find((c) => c.id === draft.id)?.sentAt);
	});

	it("deleting an accepted proposal's draft opens the proposal again", async () => {
		const { h, workThread } = await setup();
		const base = { agentId: "board", id: "plan" };
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "q1", version: 1, text: "Shorter?", kind: "question" },
		});
		await h.client.request("artifact.sendComments", { ...base, commentIds: ["q1"] });
		await workThread.request("artifact.reply", {
			id: "plan",
			commentId: "q1",
			text: "Yes.",
			proposal: "Cut the intro.",
		});
		const { draft } = await h.client.request("artifact.resolveProposal", {
			...base,
			commentId: "q1",
			replyId: "r1",
			action: "accept",
			text: "Cut the intro and the outro.",
		});
		assert.equal(draft?.text, "Cut the intro and the outro.", "the user's edit");
		assert.equal(draft?.anchor, undefined, "a whole-document question gives a whole-document comment");
		await h.client.request("artifact.deleteComment", { ...base, commentId: draft?.id ?? "" });
		const { comments } = await h.client.request("artifact.comments", base);
		assert.deepEqual(comments.find((c) => c.id === "q1")?.replies?.[0]?.proposal, { text: "Cut the intro." });
		const again = await h.client.request("artifact.resolveProposal", {
			...base,
			commentId: "q1",
			replyId: "r1",
			action: "accept",
		});
		assert.equal(again.draft?.text, "Cut the intro.");
	});
});
