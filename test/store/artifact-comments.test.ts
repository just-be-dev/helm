/**
 * The user's comments on an artifact (DESIGN.md "Artifacts", Comments): the store's anchor
 * check, drafts, sending, and the message the publishing thread receives.
 */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { artifactCommentsMessage, artifactFollowUpMessage } from "../../src/daemon/supervisor/messages.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import {
	addReply,
	checkAnchor,
	deleteComment,
	draftsToSend,
	markSent,
	readComments,
	resolveProposal,
	saveComment,
} from "../../src/store/artifact-comments.ts";
import { publishArtifact } from "../../src/store/artifacts.ts";
import { type AgentPaths, agentPaths, helmPaths } from "../../src/store/paths.ts";
import { tempHome, testEnv } from "../helpers.ts";

const code = (error: unknown): number => (error as HelmError).code;

describe("artifact comments: anchors", () => {
	const text = "# Title\n\nCafé one.\n\nTwo.\n\nCafé one.\n";
	const base = { prefix: "", suffix: "" };

	it("keeps a quote found at its offset and counts its line", () => {
		const start = Buffer.byteLength("# Title\n\n");
		const a = checkAnchor({ ...base, quote: "Café one.", start, line: 99 }, text);
		assert.equal(a.start, start);
		assert.equal(a.line, 3);
	});

	it("finds a quote that is not at its offset, nearest to it, in bytes", () => {
		const second = Buffer.byteLength(text) - Buffer.byteLength("Café one.\n");
		const a = checkAnchor({ ...base, quote: "Café one.", start: second - 3, line: 1 }, text);
		assert.equal(a.start, second);
		assert.equal(a.line, 7);
	});

	it("refuses a quote that is not in the text", () => {
		assert.throws(
			() => checkAnchor({ ...base, quote: "Three.", start: 0 }, text),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});
});

describe("artifact comments: drafts and sending", () => {
	let cleanup: () => void;
	let cp: AgentPaths;
	beforeEach(() => {
		const t = tempHome("helm-comments-");
		cleanup = t.cleanup;
		cp = agentPaths(helmPaths(t.home, testEnv(t.home)), "board");
	});
	afterEach(() => cleanup());

	const publish = (text: string, id?: string) =>
		publishArtifact(cp, {
			agentId: "board",
			threadId: "board-1",
			title: "Plan",
			kind: "markdown",
			text,
			...(id ? { id } : {}),
		}).artifact;

	it("drafts stay with their version after a new version", () => {
		const v1 = publish("One.\n");
		const textOf = (): string => "One.\n";
		saveComment(
			cp,
			v1,
			{ id: "a", version: 1, anchor: { quote: "One.", prefix: "", suffix: "", start: 0 }, text: "x" },
			textOf,
		);
		const v2 = publish("Two.\n", "plan");
		saveComment(cp, v2, { id: "b", version: 2, text: "whole" }, textOf);
		assert.deepEqual(
			readComments(cp, "plan").map((c) => [c.id, c.version]),
			[
				["a", 1],
				["b", 2],
			],
		);
		const sent = markSent(cp, "plan", ["a"], { threadId: "board-1", agentId: "board" });
		assert.equal(sent.length, 1);
		assert.deepEqual(
			draftsToSend(cp, "plan", undefined).map((c) => c.id),
			["b"],
		);
		assert.throws(
			() => deleteComment(cp, "plan", "a"),
			(e) => code(e) === ErrorCode.InvalidState,
		);
		assert.equal(deleteComment(cp, "plan", "b"), true);
		assert.equal(deleteComment(cp, "plan", "b"), false);
	});

	it("refuses empty text and bad ids", () => {
		const a = publish("One.\n");
		const textOf = (): string => "One.\n";
		assert.throws(
			() => saveComment(cp, a, { id: "a", version: 1, text: "  " }, textOf),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		assert.throws(
			() => saveComment(cp, a, { id: "a/b", version: 1, text: "x" }, textOf),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		assert.throws(
			() => saveComment(cp, a, { id: "a", version: 1, text: "x", kind: "note" }, textOf),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
	});

	it("reads a file from before questions: its comments are revision comments with no replies", () => {
		const a = publish("One.\n");
		const dir = join(cp.drive, "artifacts", a.id);
		mkdirSync(dir, { recursive: true });
		const old = {
			id: "old",
			version: 1,
			text: "Shorter.",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			sentAt: "2026-01-01T00:01:00.000Z",
			sentTo: { threadId: "board-1", agentId: "board" },
		};
		writeFileSync(join(dir, "comments.json"), JSON.stringify({ comments: [old] }));
		const [c] = readComments(cp, a.id);
		assert.deepEqual(c, old);
		assert.equal(readComments(cp, a.id)[0]?.kind, undefined);
		assert.throws(
			() => addReply(cp, a.id, "old", { author: "board-1", text: "x" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"an old comment is no question",
		);
	});

	it("reads replies from before proposals: they propose nothing and cannot be accepted", () => {
		const a = publish("One.\n");
		const dir = join(cp.drive, "artifacts", a.id);
		mkdirSync(dir, { recursive: true });
		const q = {
			id: "q1",
			version: 1,
			text: "Why?",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:02:00.000Z",
			sentAt: "2026-01-01T00:01:00.000Z",
			sentTo: { threadId: "board-1", agentId: "board" },
			kind: "question",
			replies: [{ id: "r1", author: "board-1", text: "Because.", at: "2026-01-01T00:02:00.000Z" }],
		};
		writeFileSync(join(dir, "comments.json"), JSON.stringify({ comments: [q] }));
		const [c] = readComments(cp, a.id);
		assert.deepEqual(c, q, "read as stored");
		assert.equal(c?.replies?.[0]?.proposal, undefined);
		assert.throws(
			() => resolveProposal(cp, a, { commentId: "q1", replyId: "r1", action: "accept" }),
			(e) => code(e) === ErrorCode.InvalidState,
		);
		// A new answer on the old question can propose; the old one stays as it was.
		addReply(cp, a.id, "q1", { author: "board-1", text: "Also.", proposal: "Say why." });
		const after = readComments(cp, a.id)[0];
		assert.deepEqual(after?.replies?.[0], q.replies[0]);
		assert.deepEqual(after?.replies?.[1]?.proposal, { text: "Say why." });
		assert.throws(
			() => resolveProposal(cp, a, { commentId: "q1", replyId: "r2", action: "maybe" }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		const r = resolveProposal(cp, a, { commentId: "q1", replyId: "r2", action: "dismiss" });
		assert.equal(r.comment.replies?.[1]?.proposal?.state, "dismissed");
		assert.equal(readComments(cp, a.id).length, 1, "dismiss adds no comment");
	});

	it("a question round-trips with its kind and replies; only its own text is fixed once sent", () => {
		const a = publish("One.\n");
		const textOf = (): string => "One.\n";
		saveComment(cp, a, { id: "q", version: 1, text: "Why one?" }, textOf);
		assert.equal(
			saveComment(cp, a, { id: "q", version: 1, text: "Why one?", kind: "question" }, textOf).kind,
			"question",
		);
		assert.equal(saveComment(cp, a, { id: "q2", version: 1, text: "Two?", kind: "question" }, textOf).kind, "question");
		assert.equal(
			saveComment(cp, a, { id: "q2", version: 1, text: "Two.", kind: "comment" }, textOf).kind,
			undefined,
			"a draft may turn back into a comment",
		);
		assert.throws(
			() => addReply(cp, a.id, "q", { author: "board-1", text: "x" }),
			(e) => code(e) === ErrorCode.InvalidState,
			"not sent yet",
		);
		const to = { threadId: "board-1", agentId: "board" };
		markSent(cp, a.id, ["q"], to);
		const t0 = new Date("2026-02-01T10:00:00.000Z");
		addReply(cp, a.id, "q", { author: "board-1", text: "Because." }, t0);
		const { reply } = addReply(cp, a.id, "q", { author: "user", text: " And two? ", sentTo: to }, t0);
		assert.deepEqual(reply, { id: "r2", author: "user", text: "And two?", at: t0.toISOString(), sentTo: to });
		const file = JSON.parse(readFileSync(join(cp.drive, "artifacts", a.id, "comments.json"), "utf8"));
		const q = file.comments.find((c: { id: string }) => c.id === "q");
		assert.equal(q.kind, "question");
		assert.deepEqual(
			q.replies.map((r: { author: string; text: string }) => [r.author, r.text]),
			[
				["board-1", "Because."],
				["user", "And two?"],
			],
		);
		assert.deepEqual(
			readComments(cp, a.id).find((c) => c.id === "q"),
			q,
		);
		assert.throws(
			() => saveComment(cp, a, { id: "q", version: 1, text: "changed" }, textOf),
			(e) => code(e) === ErrorCode.InvalidState,
		);
		assert.throws(
			() => addReply(cp, a.id, "q", { author: "board-1", text: "x".repeat(16001) }),
			(e) => code(e) === ErrorCode.InvalidParams,
		);
		assert.throws(
			() => addReply(cp, a.id, "nope", { author: "board-1", text: "x" }),
			(e) => code(e) === ErrorCode.NotFound,
		);
	});
});

describe("artifact comments: the message", () => {
	const artifact = { id: "plan", title: "Plan", version: 2, agentId: "board" };

	it("quotes each passage with its place and the comment, and asks for a new version", () => {
		const text = artifactCommentsMessage({
			artifact,
			comments: [
				{
					version: 2,
					anchor: {
						quote: "Drafts live\nin the app.",
						prefix: "",
						suffix: "",
						start: 9,
						line: 5,
						headings: ["Plan", "Storage"],
					},
					text: "Why not helmd?",
				},
				{ version: 1, text: "Shorter overall." },
			],
		});
		assert.equal(
			text,
			[
				'[helm] The user left 2 comments on the artifact "Plan" (id `plan`, latest v2, helm://artifact/board/plan).',
				"",
				'1. On v2, under "Plan › Storage", line 5:',
				"   > Drafts live",
				"   > in the app.",
				"",
				"   Why not helmd?",
				"",
				"2. On the whole artifact (v1; the latest is v2):",
				"",
				"   Shorter overall.",
				"",
				"Revise the document for these comments, then publish the new version with artifact_publish and the same id (`plan`), with a note saying what changed. The quotes are the markdown source of the version named; find them there. If a comment needs no change, say why in your reply.",
			].join("\n"),
		);
	});

	it("says when the comments went to the agent instead", () => {
		const text = artifactCommentsMessage({
			artifact,
			comments: [{ version: 2, text: "x" }],
			fallbackFrom: { id: "board-3", name: "Writer" },
		});
		assert.match(text, /^\[helm\] The user left a comment on/);
		assert.match(text, /thread "Writer" \(board-3\), which is archived or gone, so the comments came to you/);
	});

	const quoted = {
		version: 2,
		anchor: { quote: "Drafts live in the app.", prefix: "", suffix: "", start: 9, line: 5, headings: ["Plan"] },
	};

	it("asks for an answer with artifact_reply, and no new version, for a question", () => {
		const text = artifactCommentsMessage({
			artifact,
			comments: [{ ...quoted, id: "q1", kind: "question", text: "Why the app?" }],
		});
		assert.equal(
			text,
			[
				'[helm] The user asked a question about the artifact "Plan" (id `plan`, latest v2, helm://artifact/board/plan).',
				"",
				'1. Question `q1`, on v2, under "Plan", line 5:',
				"   > Drafts live in the app.",
				"",
				"   Why the app?",
				"",
				"Answer the question with the artifact_reply tool (id `plan` and the question's comment id), in markdown; the user sees the answer under the question. Do not revise the artifact or publish a new version for a question. If the answer suggests a change, put it in the tool's `proposal` (one short paragraph or a list) instead of asking the user to leave a comment: they accept it in one click and it comes back as a comment to revise for.",
			].join("\n"),
		);
	});

	it("names the pressed part of a diagram beside its source line", () => {
		const on = (line: number, quote: string, text: string) => ({
			version: 2,
			anchor: { quote, prefix: "", suffix: "", start: 9, line, headings: ["Access"], text },
		});
		const text = artifactCommentsMessage({
			artifact,
			comments: [
				{ ...on(12, "A->>B: hi", 'diagram message "hi" from "Alice" to "B" (2 of 2)'), id: "c1", text: "Drop this." },
				{ ...on(4, "sequenceDiagram", "diagram as a whole"), id: "c2", text: "Add a decline." },
				{ ...on(20, "diagram **of** it", "diagram of it"), id: "c3", text: "Which?" },
			],
		});
		assert.ok(
			text.includes(
				'1. On v2, under "Access", line 12, diagram message "hi" from "Alice" to "B" (2 of 2):\n   > A->>B: hi\n\n   Drop this.',
			),
			text,
		);
		assert.ok(text.includes("line 4, diagram as a whole:\n   > sequenceDiagram"), text);
		assert.ok(text.includes("line 20:\n   > diagram **of** it"), text);
	});

	it("keeps comments and questions apart when both are sent", () => {
		const text = artifactCommentsMessage({
			artifact,
			comments: [
				{ ...quoted, id: "q1", kind: "question", text: "Why the app?" },
				{ version: 2, id: "c1", text: "Add a diagram." },
				{ version: 2, id: "q2", kind: "question", text: "Is it done?" },
			],
			fallbackFrom: { id: "board-3", name: "Writer" },
		});
		assert.match(text, /^\[helm\] The user left a comment and 2 questions on the artifact "Plan"/);
		assert.match(text, /so they came to you: answer the questions yourself/);
		const comments = text.indexOf("## Comments: revise the document for these");
		const questions = text.indexOf("## Questions: answer these; do not change the document for them");
		assert.ok(comments > 0 && questions > comments);
		assert.ok(text.indexOf("Add a diagram.") > comments && text.indexOf("Add a diagram.") < questions);
		assert.ok(
			text.indexOf("2. Question `q1`") > questions &&
				text.indexOf("3. Question `q2`, on the whole artifact (v2)") > questions,
		);
		assert.match(text, /Revise the document for the comments, then publish/);
		assert.match(text, /Answer each question with the artifact_reply tool/);
	});

	it("a follow-up quotes the question and the exchange so far", () => {
		const text = artifactFollowUpMessage({
			artifact,
			comment: {
				...quoted,
				id: "q1",
				text: "Why the app?",
				replies: [
					{
						id: "r1",
						author: "board-3",
						text: "It is **local**.",
						at: "t",
						proposal: { text: "Say so.", state: "dismissed" },
					},
					{ id: "r2", author: "user", text: "And offline?", at: "t" },
				],
			},
			nameOf: (id) => (id === "board-3" ? "Writer" : id),
		});
		assert.equal(
			text,
			[
				'[helm] The user followed up on their question `q1` about the artifact "Plan" (id `plan`, latest v2, helm://artifact/board/plan).',
				"",
				'On v2, under "Plan", line 5:',
				"   > Drafts live in the app.",
				"",
				"The exchange so far:",
				"",
				"   User (the question):",
				"   Why the app?",
				"",
				"   Writer (board-3):",
				"   It is **local**.",
				"",
				"   Proposed change, dismissed by the user:",
				"   Say so.",
				"",
				"The follow-up:",
				"",
				"   And offline?",
				"",
				"Answer the follow-up (comment id `q1`) with the artifact_reply tool (id `plan` and the question's comment id), in markdown; the user sees the answer under the question. Do not revise the artifact or publish a new version for a question. If the answer suggests a change, put it in the tool's `proposal` (one short paragraph or a list) instead of asking the user to leave a comment: they accept it in one click and it comes back as a comment to revise for.",
			].join("\n"),
		);
	});
});
