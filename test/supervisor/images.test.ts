/**
 * Images in user messages to captains (DESIGN.md "Images"): `captain.send`, `captain.create` and
 * `needsYou.answer` take images, helmd stores them once and keeps only references in events and
 * pending files, and delivers them to the captain's Pi as image content.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError, imageId } from "../../src/protocol/index.ts";
import { b64, gif, png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

const captainChild = (world: FakePiWorld, captainId: string) =>
	world.children.filter((c) => c.options.sessionFile.includes(`${captainId}-captain`));

/** Every prompt the captain's Pi processes received, with their images. */
const received = (world: FakePiWorld, captainId: string) => captainChild(world, captainId).flatMap((c) => c.received);

describe("supervisor: images to captains", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-img-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("captain.send delivers images as image content and keeps only references in events.jsonl", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");

		const shot = png(1280, 720, "shot");
		const sent = await h.client.request("captain.send", {
			captainId: "board",
			text: "this layout is broken",
			messageId: "m1",
			images: [{ mimeType: "image/png", data: b64(shot), name: "shot.png" }],
		});
		assert.equal(sent.images?.length, 1);
		assert.deepEqual(sent.images?.[0], {
			id: imageId(shot),
			mimeType: "image/png",
			bytes: shot.length,
			name: "shot.png",
			width: 1280,
			height: 720,
		});
		const prompt = await waitFor(() => received(world, "board").find((r) => r.text === "this layout is broken"));
		assert.deepEqual(prompt.images, [{ type: "image", mimeType: "image/png", data: b64(shot) }]);

		const message = await h.event("captain.message", (e) => e.messageId === "m1");
		assert.deepEqual(message.images, sent.images);
		await h.event("captain.reply", (e) => e.inReplyTo === "m1");
		const log = readFileSync(join(home, "events.jsonl"), "utf8");
		assert.ok(!log.includes(b64(shot)), "no image data in the event log");
		assert.deepEqual(readdirSync(join(home, "attachments")), [`${imageId(shot)}.png`]);
	});

	it("images alone are a message; an empty message without images is refused; limits are enforced", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world, config: { attachments: { maxImages: 2 } } });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");

		const only = await h.client.request("captain.send", {
			captainId: "board",
			text: "",
			images: [{ mimeType: "image/gif", data: b64(gif(4, 4, "g")) }],
		});
		assert.equal(only.images?.length, 1);
		await waitFor(() => received(world, "board").some((r) => r.text === "" && r.images?.length === 1));

		await assert.rejects(
			h.client.request("captain.send", { captainId: "board", text: "  " }),
			(e) => (e as HelmError).code === ErrorCode.InvalidParams,
		);
		const three = [1, 2, 3].map((i) => ({ mimeType: "image/png", data: b64(png(2, 2, `n${i}`)) }));
		await assert.rejects(
			h.client.request("captain.send", { captainId: "board", text: "three", images: three }),
			(e) => (e as HelmError).code === ErrorCode.LimitReached,
		);
		await assert.rejects(
			h.client.request("captain.send", {
				captainId: "board",
				text: "not an image",
				images: [{ mimeType: "image/png", data: b64(Buffer.from("hello there")) }],
			}),
			(e) => (e as HelmError).code === ErrorCode.InvalidParams,
		);
		assert.ok(!received(world, "board").some((r) => r.text === "three" || r.text === "not an image"));
	});

	it("a message queued into a running turn carries its images (follow-up)", async () => {
		const world = new FakePiWorld({
			respond: ({ text }) => ({ text: `ok ${text}`, delayMs: text === "slow" ? 300 : 0 }),
		});
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		await h.client.request("captain.send", { captainId: "board", text: "slow" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "running");
		const img = png(3, 3, "q");
		const queued = await h.client.request("captain.send", {
			captainId: "board",
			text: "and this",
			images: [{ mimeType: "image/png", data: b64(img) }],
		});
		assert.equal(queued.delivery, "queued");
		const r = await waitFor(() => received(world, "board").find((x) => x.text === "and this" && x.via !== "prompt"));
		assert.deepEqual(r.images, [{ type: "image", mimeType: "image/png", data: b64(img) }]);
	});

	it("a message that waits on disk keeps references and gets its images when delivered; a lost file becomes a note", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("captain.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-captain").state === "idle");
		await h.client.request("thread.release", { threadId: "board-captain", heldBy: "helm open (pid 1)" });

		const kept = png(5, 5, "kept");
		const lost = png(6, 6, "lost");
		const sent = await h.client.request("captain.send", {
			captainId: "board",
			text: "two pictures",
			images: [
				{ mimeType: "image/png", data: b64(kept), name: "kept.png" },
				{ mimeType: "image/png", data: b64(lost), name: "lost.png" },
			],
		});
		assert.equal(sent.delivery, "waiting");
		const pendingFile = join(home, "captains", "board", "pending", "board-captain.json");
		const pending = readFileSync(pendingFile, "utf8");
		assert.ok(pending.includes(imageId(kept)), "the pending file names the image");
		assert.ok(!pending.includes(b64(kept)), "and holds no image data");

		rmSync(join(home, "attachments", `${imageId(lost)}.png`));
		await h.client.request("thread.reclaim", { threadId: "board-captain" });
		const r = await waitFor(() => received(world, "board").find((x) => x.text.startsWith("two pictures")));
		assert.deepEqual(r.images, [{ type: "image", mimeType: "image/png", data: b64(kept) }]);
		assert.match(r.text, /An image the user attached could not be delivered \(no longer stored\): lost\.png 6×6/);
	});

	it("captain.create delivers images with the first message, and refuses images without one", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		const img = png(7, 7, "first");
		const created = await h.client.request("captain.create", {
			name: "Designs",
			purpose: "p",
			firstMessage: "make it look like this",
			messageId: "f1",
			images: [{ mimeType: "image/png", data: b64(img), name: "mock.png" }],
		});
		assert.equal(created.images?.[0]?.name, "mock.png");
		const r = await waitFor(() => received(world, "designs").find((x) => x.text.includes("make it look like this")));
		assert.deepEqual(r.images, [{ type: "image", mimeType: "image/png", data: b64(img) }]);
		const message = await h.event("captain.message", (e) => e.messageId === "f1");
		assert.equal(message.text, "make it look like this");
		assert.equal(message.images?.[0]?.id, imageId(img));

		await assert.rejects(
			h.client.request("captain.create", {
				name: "Other",
				purpose: "p",
				images: [{ mimeType: "image/png", data: b64(img) }],
			}),
			(e) => (e as HelmError).code === ErrorCode.InvalidParams,
		);
		assert.equal(h.ctx.store.getCaptain("other"), undefined, "nothing was created");
	});

	it("needsYou.answer and routing.correct carry images", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		for (const name of ["Board", "Warp"]) await h.client.request("captain.create", { name, purpose: "p" });
		await waitFor(() => h?.eventsOf("captain.reply").length === 2);
		const captain = await h.child("captain", "board-captain");
		await captain.request("digest.needsYou", { add: { id: "logo", text: "Which logo?" } });

		const pick = png(8, 8, "pick");
		const answered = await h.client.request("needsYou.answer", {
			itemId: "logo",
			text: "this one",
			images: [{ mimeType: "image/png", data: b64(pick) }],
		});
		assert.equal(answered.send.images?.[0]?.id, imageId(pick));
		const r = await waitFor(() => received(world, "board").find((x) => x.text.includes("needs-you item `logo`")));
		assert.deepEqual(r.images, [{ type: "image", mimeType: "image/png", data: b64(pick) }]);

		// The bridge logs the decision with the image references; a correction resends them.
		const moved = png(9, 9, "moved");
		const send = await h.client.request("captain.send", {
			captainId: "board",
			text: "see attached",
			messageId: "u9",
			images: [{ mimeType: "image/png", data: b64(moved), name: "m.png" }],
		});
		await h.client.request("routing.log", {
			record: { messageId: "u9", text: "see attached", step: "classifier", target: "board", images: send.images },
		});
		const corrected = await h.client.request("routing.correct", { messageId: "u9", toCaptainId: "warp" });
		assert.equal(corrected.send?.images?.[0]?.name, "m.png");
		const w = await waitFor(() => received(world, "warp").find((x) => x.text === "see attached"));
		assert.deepEqual(w.images, [{ type: "image", mimeType: "image/png", data: b64(moved) }]);
	});
});
