/**
 * Guided review methods in helmd (src/daemon/review/plugin.ts): skeleton, guide submission and
 * storage, stale guides, marks, comments sent through `artifact.sendComments`, and the verdict
 * answering the needs-you item. Fake Pi children; no model calls.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { formatReview } from "../../src/cli/review.ts";
import { quotedLines, reviewPlugin } from "../../src/daemon/review/index.ts";
import { ErrorCode, type HelmError, type Thread } from "../../src/protocol/index.ts";
import { png as pngFile } from "../fixtures/images.ts";
import { git, makeRepo, tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness, startThread } from "../supervisor/harness.ts";

const lines = (n: number, f: (i: number) => string): string =>
	`${Array.from({ length: n }, (_, i) => f(i)).join("\n")}\n`;

const FILES = {
	"src/core.ts": lines(30, (i) => `export const c${i} = ${i};`),
	"src/extra.ts": lines(30, (i) => `export const e${i} = ${i};`),
	"package-lock.json": '{\n  "lockfileVersion": 3\n}\n',
};

const isCode = (code: number) => (e: HelmError) => e.code === code;

describe("guided review: review.* methods", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-rv-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	async function setup(): Promise<{ h: Harness; thread: Thread; other: Thread; wt: string }> {
		const repo = makeRepo(join(home, "proj"), FILES);
		const harness = await boot(home, { plugins: [reviewPlugin()] });
		h = harness;
		await harness.client.request("agent.create", { name: "Board", purpose: "p", projectDir: repo, firstMessage: "hi" });
		const { thread } = await startThread(harness, { agentId: "board", name: "Fix", task: "t" });
		const { thread: other } = await startThread(harness, {
			agentId: "board",
			name: "Other",
			task: "t",
		});
		await waitFor(() => harness.supervisor.thread(thread.id).state === "idle");
		const wt = thread.worktree?.path ?? "";
		writeFileSync(join(wt, "src/core.ts"), FILES["src/core.ts"].replace("c3 = 3", "c3 = 33"));
		writeFileSync(join(wt, "src/extra.ts"), FILES["src/extra.ts"].replace("e20 = 20", "e20 = 2020"));
		writeFileSync(join(wt, "package-lock.json"), '{\n  "lockfileVersion": 3,\n  "packages": {}\n}\n');
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "work");
		return { h: harness, thread, other, wt };
	}

	it("copies a gallery's images into the version's assets and serves their paths", async () => {
		const { h, thread, wt } = await setup();
		const child = await h.child("thread", thread.id);
		const { skeleton } = await child.request("review.skeleton", {});
		const core = skeleton.files.find((f) => f.path === "src/core.ts")?.hunks[0]?.id ?? "";
		const png = pngFile(4, 4);
		mkdirSync(join(wt, ".review-assets", "after"), { recursive: true });
		writeFileSync(join(wt, ".review-assets", "after", "scene-dark.png"), png);
		const gallery = (src: string) =>
			`Look.\n\n:::gallery side-by-side [Scene]\n![Before: no scene](none "New on the branch")\n![After: the scene](${src} "The new row")\n:::`;
		const guide = (src: string) => ({
			title: "T",
			overview: gallery(src),
			groups: [
				{ id: "g", title: "G", summary: "s", attention: "judgment", risk: "low", why: "w", hunks: [{ id: core }] },
			],
		});
		const bad = await child.request("review.submitGuide", { head: skeleton.head, guide: guide("after/missing.png") });
		assert.equal(bad.accepted, false);
		assert.match(bad.errors.join("\n"), /overview: gallery at line 3, image 2: "after\/missing\.png" not found/);
		const ok = await child.request("review.submitGuide", { head: skeleton.head, guide: guide("after/scene-dark.png") });
		assert.equal(ok.accepted, true, ok.errors.join("\n"));
		const name = ok.guide?.assets?.["after/scene-dark.png"] ?? "";
		assert.match(name, /^[0-9a-f]{16}\.png$/);
		const got = await h.client.request("review.get", { threadId: thread.id });
		const drive = h.ctx.store.agentPaths("board").drive;
		const path = join(drive, "reviews", thread.id, skeleton.head, "assets", name);
		assert.deepEqual(got.assets, { "after/scene-dark.png": path });
		assert.deepEqual(readFileSync(path), png);
	});

	describe("pictures", () => {
		const shot = pngFile(40, 30);
		const inline = (bytes: Buffer) => ({ mimeType: "image/png", data: bytes.toString("base64") });
		/** A review of `work` whose overview and group show pictures; `submit` stores its guide for the head now. */
		async function pictured() {
			const s = await setup();
			const child = await s.h.child("thread", s.thread.id);
			const dir = join(s.wt, ".review-assets");
			mkdirSync(dir, { recursive: true });
			const put = (name: string, bytes: Buffer) => writeFileSync(join(dir, name), bytes);
			put("a.png", shot);
			put("b.png", pngFile(40, 31));
			const block = (caption: string, src: string) =>
				`:::gallery side-by-side\n![Before: none](none "New")\n![${caption}](${src} "Look")\n:::`;
			const submit = async () => {
				const { skeleton } = await child.request("review.skeleton", {});
				const hunks = skeleton.files.flatMap((f) => f.hunks.map((x) => ({ id: x.id })));
				const group = { id: "g", title: "G", summary: "s", attention: "judgment", risk: "low", hunks } as const;
				const guide = {
					title: "T",
					overview: block("After: the board", "a.png"),
					groups: [{ ...group, why: block("After: the card", "b.png") }],
				};
				const r = await child.request("review.submitGuide", { head: skeleton.head, guide });
				assert.equal(r.accepted, true, r.errors.join("\n"));
				return { head: skeleton.head, assets: r.guide?.assets ?? {} };
			};
			// Not the thread's reports to its agent: the fake thread's answer echoes the message it got.
			const received = () =>
				s.h.world.children.flatMap((c) => c.received).filter((r) => !r.text.startsWith("[helm] Thread report"));
			const set = (more: Record<string, unknown>) =>
				s.h.client.request("review.setState", { threadId: s.thread.id, ...more });
			return { ...s, child, put, submit, received, set };
		}

		it("a comment on a picture keeps its place and crop, and reaches the thread with them", async () => {
			const { h, thread, submit, received, set } = await pictured();
			const { head, assets } = await submit();
			const image = { src: "a.png", asset: assets["a.png"] ?? "", width: 40, height: 30, point: { x: 12, y: 9 } };
			const crop = pngFile(8, 8);
			const { state } = await set({
				comment: { id: "p1", anchor: { image }, text: "Too far left", crop: inline(crop) },
			});
			assert.deepEqual(state.comments[0]?.anchor, { image: { ...image, caption: "After: the board" } });
			assert.equal(state.comments[0]?.crop?.width, 8);

			// New words keep the place and the crop.
			await set({ comment: { id: "p1", anchor: { image }, text: "Much too far left" } });
			const region = { x: 1, y: 2, w: 10, h: 12 };
			const onCard = { src: "b.png", asset: assets["b.png"] ?? "", width: 40, height: 31, region };
			await set({ comment: { id: "p2", anchor: { groupId: "g", image: onCard }, text: "Cut off" } });
			const read = (await h.client.request("review.get", { threadId: thread.id })).state.comments;
			assert.deepEqual(
				read.map((c) => [c.text, c.anchor.image?.point, c.anchor.image?.region, c.crop?.width]),
				[
					["Much too far left", { x: 12, y: 9 }, undefined, 8],
					["Cut off", undefined, region, undefined],
				],
			);

			await set({ verdict: "changes_requested" });
			await waitFor(() => received().some((r) => r.text.includes("Much too far left")));
			const got = received().find((r) => r.text.includes("Much too far left"));
			const text = got?.text ?? "";
			assert.match(
				text,
				/On the picture "After: the board" \(`a\.png`, overview\), point \(12, 9\) of 40×30 \(crop attached\):/,
			);
			assert.match(
				text,
				/On the picture "After: the card" \(`b\.png`, group "G"\), region x 1, y 2, 10×12 px .* of 40×31:/,
			);
			const drive = h.ctx.store.agentPaths("board").drive;
			assert.ok(text.includes(join(drive, "reviews", thread.id, head, "assets", image.asset)));
			assert.deepEqual(got?.images, [{ type: "image", mimeType: "image/png", data: crop.toString("base64") }]);
		});

		it("refuses a place that is not on a picture of the section", async () => {
			const { submit, set } = await pictured();
			const { assets } = await submit();
			const image = { src: "a.png", asset: assets["a.png"] ?? "", width: 40, height: 30 };
			const refused = (anchor: Record<string, unknown>, why: RegExp) =>
				assert.rejects(set({ comment: { id: "x", anchor, text: "t" } }), why);
			await refused({ image: { ...image, src: "c.png" } }, /not a picture in this section/);
			await refused({ groupId: "g", image }, /not a picture in this section/);
			await refused({ image: { ...image, asset: "0000.png" } }, /changed since you marked it/);
			await refused({ image: { ...image, point: { x: 41, y: 1 } } }, /inside the image/);
		});

		it("a draft stays on the picture it was made on when a new version shows another", async () => {
			const { put, submit, received, set, wt } = await pictured();
			const { assets } = await submit();
			const mark = (src: string, height: number) => ({ src, asset: assets[src] ?? "", width: 40, height });
			await set({ comment: { id: "old", anchor: { image: mark("a.png", 30) }, text: "On the old one" } });
			await set({
				comment: { id: "same", anchor: { groupId: "g", image: mark("b.png", 31) }, text: "On the kept one" },
			});
			put("a.png", pngFile(50, 30));
			writeFileSync(join(wt, "src/extra.ts"), "export {};\n");
			git(wt, "commit", "-qam", "more");
			const v2 = await submit();
			assert.notEqual(v2.assets["a.png"], assets["a.png"]);
			assert.equal(v2.assets["b.png"], assets["b.png"]);
			const { state } = await set({
				comment: {
					id: "old",
					anchor: { image: { ...mark("a.png", 30), asset: v2.assets["a.png"] } },
					text: "Still the old one",
				},
			});
			assert.equal(state.comments[0]?.anchor.image?.asset, assets["a.png"]);
			await set({ verdict: "changes_requested" });
			await waitFor(() => received().some((r) => r.text.includes("Still the old one")));
			const text = received().find((r) => r.text.includes("Still the old one"))?.text ?? "";
			assert.equal(text.match(/written on v1; the review now shows another picture/g)?.length, 1);
			assert.ok(text.indexOf("written on v1") < text.indexOf("Still the old one"));
		});

		it("images of the whole-review comment are kept, and sent before the crops, also without words", async () => {
			const { h, thread, submit, received, set } = await pictured();
			const { assets } = await submit();
			const first = await set({ summaryImages: [inline(shot)] });
			const ref = first.state.summaryImages?.[0];
			assert.equal(ref?.width, 40);
			await set({ summaryImages: [ref, inline(pngFile(6, 6))] });
			assert.equal((await h.client.request("review.state", { threadId: thread.id })).state.summaryImages?.length, 2);
			await set({ summaryImages: [] });
			assert.equal((await set({ summaryImages: [ref] })).state.summaryImages?.length, 1);
			const image = { src: "a.png", asset: assets["a.png"] ?? "", width: 40, height: 30 };
			await set({ comment: { id: "p", anchor: { image }, text: "Here", crop: inline(pngFile(7, 7)) } });
			await h.client.request("artifact.sendComments", { agentId: "board", id: thread.id, review: true });
			await waitFor(() => received().some((r) => (r.images?.length ?? 0) > 0));
			const got = received().find((r) => (r.images?.length ?? 0) > 0);
			assert.deepEqual(
				got?.images?.map((i) => i.data),
				[shot, pngFile(7, 7)].map((b) => b.toString("base64")),
			);
			assert.match(
				got?.text ?? "",
				/An image is attached to the user's comment on the whole review, which has no words, before the crops/,
			);
			assert.equal((await h.client.request("review.state", { threadId: thread.id })).state.summaryImages, undefined);

			// Alone, with either verdict and nothing open to answer, they reach the thread.
			const withOne = () => received().filter((x) => x.images?.length === 1).length;
			for (const verdict of ["changes_requested", "approved"]) {
				const before = withOne();
				const r = await set({ verdict, summaryImages: [ref] });
				assert.equal(r.state.summaryImages, undefined);
				await waitFor(() => withOne() === before + 1);
			}
		});
	});

	it("serves the skeleton, stores a validated guide per head, and flags it stale when the branch moves", async () => {
		const { h, thread, other, wt } = await setup();
		const child = await h.child("thread", thread.id);
		const { skeleton } = await child.request("review.skeleton", {});
		assert.equal(skeleton.totals.files, 3);
		const core = skeleton.files.find((f) => f.path === "src/core.ts")?.hunks[0]?.id ?? "";
		const extra = skeleton.files.find((f) => f.path === "src/extra.ts")?.hunks[0]?.id ?? "";
		assert.ok(core && extra);

		// A thread reaches only its own review; it submits only its own guide.
		await assert.rejects(child.request("review.skeleton", { threadId: other.id }), isCode(ErrorCode.Forbidden));
		await assert.rejects(
			child.request("review.submitGuide", { threadId: other.id, guide: {} }),
			isCode(ErrorCode.Forbidden),
		);

		// Before a guide: the flat fallback.
		const flat = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(flat.guide.source, "flat");
		assert.equal(flat.stale, undefined);
		assert.equal(flat.link, `helm://review/${thread.id}`);

		const bad = await child.request("review.submitGuide", {
			guide: {
				title: "T",
				overview: "o",
				groups: [
					{
						id: "g1",
						title: "x",
						summary: "s",
						attention: "judgment",
						risk: "low",
						why: "w",
						hunks: [{ id: "nope#00000000" }],
					},
				],
			},
		});
		assert.equal(bad.accepted, false);
		assert.ok(
			bad.errors.some((e) => e.includes("nope#00000000")),
			bad.errors.join("\n"),
		);

		const moved = await child.request("review.submitGuide", { head: "0000000", guide: {} });
		assert.equal(moved.accepted, false);
		assert.match(moved.errors[0] ?? "", /branch moved/);

		// A guide file: relative to the worktree, JSON naming its head; guide and path exclude each other.
		await assert.rejects(
			child.request("review.submitGuide", { guide: {}, path: "g.json" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(child.request("review.submitGuide", {}), isCode(ErrorCode.InvalidParams));
		writeFileSync(
			join(wt, "..", "moved.json"),
			JSON.stringify({ head: "0000000", title: "T", overview: "", groups: [] }),
		);
		const fileMoved = await child.request("review.submitGuide", { path: "../moved.json" });
		assert.match(fileMoved.errors[0] ?? "", /branch moved/, "the file's head is checked");
		const missing = await child.request("review.submitGuide", { path: "../absent.md" });
		assert.equal(missing.accepted, false);
		assert.match(missing.errors[0] ?? "", /cannot read the guide file .*absent\.md/);

		const guide = {
			title: "Core change",
			overview: "Changes c3.",
			groups: [
				{
					id: "core",
					title: "Core",
					summary: "c3",
					attention: "judgment",
					risk: "high",
					why: "public value\n\n```callstack diff [Read c3]\n read() [[src/core.ts]]\n+└── c3 [[src/nope.ts#x]]\n```",
					hunks: [{ id: core, note: "the point" }],
				},
				{
					id: "extra",
					title: "Extra",
					summary: "e20",
					attention: "skim",
					risk: "low",
					why: "minor",
					hunks: [{ id: extra }],
				},
			],
			checks: ["mise run check passed"],
		};
		const ok = await child.request("review.submitGuide", { head: skeleton.head, guide });
		assert.equal(ok.accepted, true, ok.errors.join("\n"));
		// Callstack refs: resolved ones stored on the guide, the rest a warning, not a refusal.
		assert.deepEqual(ok.guide?.refs, { "src/core.ts": { hunk: core } });
		assert.ok(
			ok.warnings.some((w) => /group core, callstack "Read c3": \[\[src\/nope\.ts#x\]\] does not resolve/.test(w)),
			ok.warnings.join("\n"),
		);
		const drive = h.ctx.store.agentPaths("board").drive;
		assert.ok(existsSync(join(drive, "reviews", thread.id, skeleton.head, "guide.json")));
		await h.event("review.changed", (e) => e.threadId === thread.id && e.change === "guide");

		const got = await h.client.request("review.get", { threadId: thread.id, hunks: [core, "missing#1"] });
		assert.equal(got.guide.source, "author");
		assert.equal(got.guide.groups[0]?.id, "core");
		assert.equal(got.hunks?.length, 1);
		assert.ok(got.hunks?.[0]?.lines.includes("+export const c3 = 33;"));
		const text = formatReview(got);
		assert.match(text, /1\. Core \[high risk, judgment\]/);
		assert.match(text, /Mechanical/);

		// The agent reads its threads' reviews too.
		const agent = await h.child("agent", "board-agent");
		assert.equal((await agent.request("review.get", { threadId: thread.id })).guide.title, "Core change");

		// The branch moves: the old guide is served as stale.
		writeFileSync(join(wt, "README.md"), "more\n");
		git(wt, "add", ".");
		git(wt, "commit", "-q", "-m", "more");
		const stale = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(stale.guide.source, "author");
		assert.deepEqual(stale.stale, { guideHead: skeleton.head, head: stale.head });
		assert.match(formatReview(stale), /Stale: the guide is for/);
	});

	it("records marks and comments, holds Approve on unreviewed high-risk groups, and answers the needs-you item", async () => {
		const { h, thread } = await setup();
		const child = await h.child("thread", thread.id);
		const { skeleton } = await child.request("review.skeleton", {});
		const core = skeleton.files.find((f) => f.path === "src/core.ts")?.hunks[0];
		assert.ok(core);
		await child.request("review.submitGuide", {
			guide: {
				title: "Core",
				overview: "o",
				groups: [
					{
						id: "core",
						title: "Core",
						summary: "s",
						attention: "judgment",
						risk: "high",
						why: "w",
						hunks: [{ id: core.id }],
					},
				],
			},
		});
		const agent = await h.child("agent", "board-agent");
		await agent.request("digest.needsYou", {
			add: {
				id: "merge-fix",
				text: "Merge Fix?",
				threadId: thread.id,
				link: `helm://review/${thread.id}`,
				options: [{ label: "Approve" }, { label: "Request changes" }],
			},
		});

		// Marks and a line comment; the user's role only.
		await assert.rejects(
			child.request("review.setState", { threadId: thread.id, reviewed: { hunks: [core.id] } }),
			isCode(ErrorCode.Forbidden),
		);
		await assert.rejects(
			h.client.request("review.setState", { threadId: thread.id, reviewed: { groups: ["nope"] } }),
			isCode(ErrorCode.InvalidParams),
		);
		const line = core.newStart + 3;
		const marked = await h.client.request("review.setState", {
			threadId: thread.id,
			reviewed: { hunks: [core.id] },
			comment: { id: "c1", anchor: { groupId: "core", hunkId: core.id, startLine: line }, text: "Why 33?" },
		});
		assert.deepEqual(marked.state.reviewedHunks, [core.id]);
		assert.equal(marked.state.comments.length, 1);
		assert.equal((await agent.request("review.state", { threadId: thread.id })).state.comments[0]?.text, "Why 33?");

		// Approve is held back while the high-risk group is unreviewed.
		const held = await h.client.request("review.setState", { threadId: thread.id, verdict: "approved" });
		assert.deepEqual(held.gate, { unreviewedHighRisk: ["core"] });
		assert.equal(held.state.verdict, undefined);
		assert.equal(held.answered, undefined);

		// Request changes: the drafts go to the thread (artifact.sendComments, review target), then the item is answered.
		const before = h.world.children.flatMap((c) => c.received).length;
		const changes = await h.client.request("review.setState", { threadId: thread.id, verdict: "changes_requested" });
		assert.equal(changes.state.verdict?.kind, "changes_requested");
		assert.equal(changes.sent?.count, 1);
		assert.ok(changes.state.comments[0]?.sentAt);
		assert.equal(changes.answered?.itemId, "merge-fix");
		await waitFor(() => h.world.children.flatMap((c) => c.received).length >= before + 2);
		const texts = h.world.children.flatMap((c) => c.received.map((r) => r.text));
		const toThread = texts.find((t) => t.includes("Why 33?"));
		assert.ok(toThread, "comments reach the thread");
		assert.match(toThread, /\+export const c3 = 33;/);
		assert.match(toThread, /group "Core"/);
		assert.ok(
			texts.some((t) => t.includes("Request changes")),
			"the agent gets the answer",
		);
		const item = h.ctx.store.getDigest("board").needsYou.find((i) => i.id === "merge-fix");
		assert.equal(item?.answer?.option, "Request changes");

		// A sent comment cannot change; nothing left to send.
		await assert.rejects(
			h.client.request("review.setState", { threadId: thread.id, deleteComment: "c1" }),
			isCode(ErrorCode.InvalidParams),
		);
		await assert.rejects(
			h.client.request("artifact.sendComments", { agentId: "board", id: thread.id, review: true }),
			isCode(ErrorCode.InvalidParams),
		);

		// Approve anyway: recorded with the override; no open item left, so it goes to the thread.
		const approved = await h.client.request("review.setState", {
			threadId: thread.id,
			verdict: "approved",
			override: true,
		});
		assert.equal(approved.state.verdict?.kind, "approved");
		assert.equal(approved.state.verdict?.overrode, true);
		assert.equal(approved.answered, undefined);
		assert.deepEqual(approved.notified, { threadId: thread.id });
	});

	it("makes a re-published guide v2, keeps v1 servable, and carries marks only to unchanged groups", async () => {
		const { h, thread, wt } = await setup();
		const child = await h.child("thread", thread.id);
		const group = (id: string, hunk: string) => ({
			id,
			title: id,
			summary: "s",
			attention: "judgment",
			risk: "low",
			why: "w",
			hunks: [{ id: hunk }],
		});
		const hunkOf = (s: { files: { path: string; hunks: { id: string }[] }[] }, path: string) =>
			s.files.find((f) => f.path === path)?.hunks[0]?.id ?? "";
		const v1 = (await child.request("review.skeleton", {})).skeleton;
		const first = await child.request("review.submitGuide", {
			head: v1.head,
			guide: {
				title: "v1",
				overview: "o",
				groups: [group("core", hunkOf(v1, "src/core.ts")), group("extra", hunkOf(v1, "src/extra.ts"))],
			},
		});
		assert.equal(first.guide?.revision, 1);

		// The user marks both groups, comments, and requests changes on v1.
		await h.client.request("review.setState", {
			threadId: thread.id,
			head: v1.head,
			reviewed: { groups: ["core", "extra"] },
			comment: { id: "c1", anchor: { groupId: "extra" }, text: "Not 2020." },
		});
		const asked = await h.client.request("review.setState", {
			threadId: thread.id,
			head: v1.head,
			verdict: "changes_requested",
		});
		assert.equal(asked.state.verdict?.guideHead, v1.head);
		assert.equal(asked.state.comments[0]?.guideHead, v1.head);
		assert.ok(asked.state.comments[0]?.sentAt);

		// The thread changes extra.ts only and publishes the guide again, with other group ids.
		writeFileSync(join(wt, "src/extra.ts"), FILES["src/extra.ts"].replace("e20 = 20", "e20 = 21"));
		git(wt, "commit", "-q", "-am", "fix");
		const v2 = (await child.request("review.skeleton", {})).skeleton;
		assert.notEqual(v2.head, v1.head);
		assert.equal(hunkOf(v2, "src/core.ts"), hunkOf(v1, "src/core.ts"));
		const second = await child.request("review.submitGuide", {
			head: v2.head,
			guide: {
				title: "v2",
				overview: "o",
				groups: [group("a", hunkOf(v2, "src/core.ts")), group("b", hunkOf(v2, "src/extra.ts"))],
			},
		});
		assert.equal(second.guide?.revision, 2);
		await h.event("review.changed", (e) => e.threadId === thread.id && e.change === "guide" && e.head === v2.head);

		// The newest version is served; v1 stays listed and servable at its own head.
		const got = await h.client.request("review.get", { threadId: thread.id });
		assert.equal(got.guide.revision, 2);
		assert.equal(got.stale, undefined);
		assert.deepEqual(
			got.versions?.map((v) => [v.revision, v.head, v.title]),
			[
				[1, v1.head, "v1"],
				[2, v2.head, "v2"],
			],
		);
		assert.deepEqual(got.state.reviewedGroups, ["a"], "only the unchanged group keeps its mark");
		assert.equal(got.state.guideHead, v2.head);
		const old = await h.client.request("review.get", {
			threadId: thread.id,
			head: v1.head,
			hunks: [hunkOf(v1, "src/extra.ts")],
		});
		assert.equal(old.guide.revision, 1);
		assert.equal(old.head, v1.head);
		assert.deepEqual(old.stale, { guideHead: v1.head, head: v2.head });
		assert.deepEqual(old.state.reviewedGroups, ["core", "extra"]);
		assert.ok(old.hunks?.[0]?.lines.includes("+export const e20 = 2020;"), "v1's diff, not the branch's");

		// Marking on v2 records v2's ids; a resubmit for the same head keeps its number.
		const marked = await h.client.request("review.setState", {
			threadId: thread.id,
			head: v2.head,
			reviewed: { groups: ["b"] },
		});
		assert.deepEqual(marked.state.reviewedGroups, ["a", "b"]);
		const again = await child.request("review.submitGuide", {
			head: v2.head,
			guide: {
				title: "v2 again",
				overview: "o",
				groups: [group("a", hunkOf(v2, "src/core.ts")), group("b", hunkOf(v2, "src/extra.ts"))],
			},
		});
		assert.equal(again.guide?.revision, 2);
		await assert.rejects(
			h.client.request("review.get", { threadId: thread.id, head: "not-a-sha" }),
			isCode(ErrorCode.InvalidParams),
		);
	});

	it("after changes requested on v1 and a v2, comments and verdicts go to the thread instead of the closed item", async () => {
		const { h, thread, wt } = await setup();
		const child = await h.child("thread", thread.id);
		const hunkOf = (s: { files: { path: string; hunks: { id: string }[] }[] }, path: string) =>
			s.files.find((f) => f.path === path)?.hunks[0]?.id ?? "";
		const submit = async (title: string) => {
			const sk = (await child.request("review.skeleton", {})).skeleton;
			const group = (id: string, path: string) => ({
				id,
				title: id,
				summary: "s",
				attention: "skim" as const,
				risk: "low" as const,
				why: "w",
				hunks: [{ id: hunkOf(sk, path) }],
			});
			await child.request("review.submitGuide", {
				head: sk.head,
				guide: { title, overview: "o", groups: [group("core", "src/core.ts"), group("extra", "src/extra.ts")] },
			});
			return sk;
		};
		const v1 = await submit("v1");
		const agent = await h.child("agent", "board-agent");
		await agent.request("digest.needsYou", {
			add: {
				id: "merge-fix",
				text: "Merge Fix?",
				threadId: thread.id,
				link: `helm://review/${thread.id}`,
				options: [{ label: "Approve" }, { label: "Request changes" }],
			},
		});
		// v1: changes requested, which answers (closes) the item.
		const asked = await h.client.request("review.setState", {
			threadId: thread.id,
			head: v1.head,
			itemId: "merge-fix",
			verdict: "changes_requested",
		});
		assert.equal(asked.answered?.itemId, "merge-fix");
		// A draft on v1's extra.ts hunk, written while v1 was the latest (the stuck draft).
		const e20 = hunkOf(v1, "src/extra.ts");
		await h.client.request("review.setState", {
			threadId: thread.id,
			head: v1.head,
			comment: { id: "old", anchor: { groupId: "extra", hunkId: e20 }, text: "Still not 2020." },
		});
		// The thread changes extra.ts and publishes v2.
		writeFileSync(join(wt, "src/extra.ts"), FILES["src/extra.ts"].replace("e20 = 20", "e20 = 21"));
		git(wt, "commit", "-q", "-am", "fix");
		const v2 = await submit("v2");
		assert.notEqual(hunkOf(v2, "src/extra.ts"), e20);

		// v1 is read-only for comments now.
		await assert.rejects(
			h.client.request("review.setState", {
				threadId: thread.id,
				head: v1.head,
				comment: { id: "late", anchor: { groupId: "extra" }, text: "x" },
			}),
			(e: HelmError) => e.code === ErrorCode.InvalidParams && /older version/.test(e.message),
		);
		// So is the general comment.
		await assert.rejects(
			h.client.request("review.setState", { threadId: thread.id, head: v1.head, summary: "late" }),
			(e: HelmError) => e.code === ErrorCode.InvalidParams && /older version/.test(e.message),
		);
		// A general comment on v2 is a draft that persists (review.json), then goes with the verdict.
		await h.client.request("review.setState", { threadId: thread.id, head: v2.head, summary: "Overall: rename e20." });
		assert.equal(
			(await h.client.request("review.state", { threadId: thread.id })).state.summary,
			"Overall: rename e20.",
		);

		// Request changes from v1 naming the closed item: no "is not open" error; it applies to v2
		// and the draft reaches the thread, quoted from v1 where it was written.
		const before = h.world.children.flatMap((c) => c.received).length;
		const again = await h.client.request("review.setState", {
			threadId: thread.id,
			head: v1.head,
			itemId: "merge-fix",
			verdict: "changes_requested",
		});
		assert.equal(again.answered, undefined);
		assert.equal(again.sent?.count, 1);
		assert.equal(again.state.verdict?.guideHead, v2.head, "the verdict is on the latest version");
		await waitFor(() => h.world.children.flatMap((c) => c.received).length > before);
		const toThread = h.world.children
			.flatMap((c) => c.received.map((r) => r.text))
			.find((t) => t.includes("Still not 2020."));
		assert.ok(toThread, "the old draft reaches the thread");
		assert.match(toThread, /written on v1; this code changed since/);
		assert.match(toThread, /\+export const e20 = 2020;/);
		assert.ok(
			toThread.indexOf("Overall: rename e20.") < toThread.indexOf("Still not 2020."),
			"the general comment goes above the line comments",
		);
		assert.equal(again.state.summary, undefined, "sent: the draft is cleared");

		// The general comment alone ("Send comment").
		await h.client.request("review.setState", { threadId: thread.id, head: v2.head, summary: "Just a thought." });
		const alone = await h.client.request("artifact.sendComments", { agentId: "board", id: thread.id, review: true });
		assert.equal(alone.reviewSent?.length, 0);
		await waitFor(() =>
			h.world.children.flatMap((c) => c.received.map((r) => r.text)).some((t) => t.includes("Just a thought.")),
		);
		assert.equal((await h.client.request("review.state", { threadId: thread.id })).state.summary, undefined);

		// A comment on v2, sent alone, also goes to the thread.
		await h.client.request("review.setState", {
			threadId: thread.id,
			head: v2.head,
			comment: { id: "new", anchor: { groupId: "extra" }, text: "Better." },
		});
		const sent = await h.client.request("artifact.sendComments", { agentId: "board", id: thread.id, review: true });
		assert.equal(sent.reviewSent?.length, 1);

		// Approve naming the closed item: no error; the verdict goes to the thread, with the general comment.
		await h.client.request("review.setState", { threadId: thread.id, head: v2.head, summary: "Ship it, nice work." });
		const n = h.world.children.flatMap((c) => c.received).length;
		const approved = await h.client.request("review.setState", {
			threadId: thread.id,
			head: v2.head,
			itemId: "merge-fix",
			verdict: "approved",
		});
		assert.equal(approved.state.verdict?.kind, "approved");
		assert.equal(approved.answered, undefined);
		assert.deepEqual(approved.notified, { threadId: thread.id });
		await waitFor(() => h.world.children.flatMap((c) => c.received).length > n);
		assert.ok(
			h.world.children.flatMap((c) => c.received.map((r) => r.text)).some((t) => /The user approved/.test(t)),
			"the thread hears the approval",
		);
		assert.ok(
			h.world.children
				.flatMap((c) => c.received.map((r) => r.text))
				.some((t) => /The user approved/.test(t) && t.includes("Ship it, nice work.")),
			"the general comment goes with the approval",
		);
		assert.equal(approved.state.summary, undefined);
	});

	it("quotes the commented lines of a hunk", () => {
		const hunk = {
			id: "a#1",
			path: "a",
			oldStart: 10,
			oldLines: 3,
			newStart: 10,
			newLines: 3,
			lines: [
				{ kind: " " as const, text: "keep" },
				{ kind: "-" as const, text: "old" },
				{ kind: "+" as const, text: "new" },
				{ kind: " " as const, text: "tail" },
			],
		};
		assert.deepEqual(quotedLines(hunk, 11, 11), ["+new"]);
		assert.deepEqual(quotedLines(hunk, 11, 11, "old"), ["-old"]);
		assert.deepEqual(quotedLines(hunk, 10, 12), [" keep", "+new", " tail"]);
	});
});
