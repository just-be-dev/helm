/**
 * artifact.comments / saveComment / deleteComment / sendComments over the socket (DESIGN.md
 * "Artifacts", Comments): drafts persist in the Drive, sending reaches the publishing thread (or
 * its captain once that thread is archived), and sent comments are kept, marked sent.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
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
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		const { thread } = await h.client.request("thread.start", { captainId: "board", name: "Doc", task: "write" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const crew = await h.child("crew", thread.id);
		await crew.request("artifact.publish", { title: "Plan", kind: "markdown", body: DOC });
		return { h, world, crewId: thread.id, crew };
	}

	const anchor = { quote: QUOTE, prefix: "## Storage\n\n", suffix: "\n\nThe end.", start: DOC.indexOf(QUOTE), line: 1 };

	it("saves, edits and deletes drafts in the Drive", async () => {
		const { h } = await setup();
		const base = { captainId: "board", id: "plan" };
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
		const file = JSON.parse(readFileSync(join(home, "captains/board/drive/artifacts/plan/comments.json"), "utf8"));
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
		const { crew } = await setup();
		await assert.rejects(
			crew.request("artifact.saveComment", {
				captainId: "board",
				id: "plan",
				comment: { id: "c", version: 1, text: "x" },
			}),
			(e) => code(e) === ErrorCode.Forbidden,
		);
		await assert.rejects(
			crew.request("artifact.comments", { captainId: "board", id: "plan" }),
			(e) => code(e) === ErrorCode.Forbidden,
		);
	});

	it("sends the drafts to the publishing crew thread and marks them sent", async () => {
		const { h, world, crewId } = await setup();
		const base = { captainId: "board", id: "plan" };
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c1", version: 1, anchor, text: "Store them in helmd." },
		});
		await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "c2", version: 1, text: "Add a diagram." },
		});
		const r = await h.client.request("artifact.sendComments", base);
		assert.deepEqual(r.to, { threadId: crewId, captainId: "board" });
		assert.deepEqual(
			r.sent.map((c) => c.id),
			["c1", "c2"],
		);
		assert.ok(r.sent.every((c) => c.sentAt && c.sentTo?.threadId === crewId));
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
		const { h, crewId } = await setup();
		const base = { captainId: "board", id: "plan" };
		await h.client.request("thread.archive", { threadId: crewId });
		await h.client.request("artifact.saveComment", { ...base, comment: { id: "c1", version: 1, text: "Tighten it." } });
		const r = await h.client.request("artifact.sendComments", base);
		assert.deepEqual(r.to, { threadId: "board-captain", captainId: "board", fallbackFrom: crewId });
		const ev = await h.event("captain.message", (e) => e.text.includes("Tighten it."));
		assert.equal(ev.source, "user");
		assert.match(ev.text, /archived or gone, so the comments came to you/);
	});
});
