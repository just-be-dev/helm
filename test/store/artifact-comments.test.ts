/**
 * The user's comments on an artifact (DESIGN.md "Artifacts", Comments): the store's anchor
 * check, drafts, sending, and the message the publishing thread receives.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { artifactCommentsMessage } from "../../src/daemon/supervisor/messages.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import {
	checkAnchor,
	deleteComment,
	draftsToSend,
	markSent,
	readComments,
	saveComment,
} from "../../src/store/artifact-comments.ts";
import { publishArtifact } from "../../src/store/artifacts.ts";
import { type CaptainPaths, captainPaths, helmPaths } from "../../src/store/paths.ts";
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
	let cp: CaptainPaths;
	beforeEach(() => {
		const t = tempHome("helm-comments-");
		cleanup = t.cleanup;
		cp = captainPaths(helmPaths(t.home, testEnv(t.home)), "board");
	});
	afterEach(() => cleanup());

	const publish = (text: string, id?: string) =>
		publishArtifact(cp, {
			captainId: "board",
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
		const sent = markSent(cp, "plan", ["a"], { threadId: "board-1", captainId: "board" });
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
	});
});

describe("artifact comments: the message", () => {
	const artifact = { id: "plan", title: "Plan", version: 2, captainId: "board" };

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
				"2. On the whole document, v1 (the latest is v2):",
				"",
				"   Shorter overall.",
				"",
				"Revise the document for these comments, then publish the new version with artifact_publish and the same id (`plan`), with a note saying what changed. The quotes are the markdown source of the version named; find them there. If a comment needs no change, say why in your reply.",
			].join("\n"),
		);
	});

	it("says when the comments went to the captain instead", () => {
		const text = artifactCommentsMessage({
			artifact,
			comments: [{ version: 2, text: "x" }],
			fallbackFrom: { id: "board-3", name: "Writer" },
		});
		assert.match(text, /^\[helm\] The user left a comment on/);
		assert.match(text, /crew thread "Writer" \(board-3\), which is archived or gone, so the comments came to you/);
	});
});
