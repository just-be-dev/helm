/**
 * Comments on an image artifact (DESIGN.md "Artifacts"): a point or a region in image pixels with
 * the image's size and a crop; Send writes the place and attaches the crops.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { imagePlace } from "../../src/daemon/supervisor/messages.ts";
import { FakePiWorld } from "../../src/pi-child/fake.ts";
import { ErrorCode, type HelmError } from "../../src/protocol/index.ts";
import { png } from "../fixtures/images.ts";
import { tempHome, waitFor } from "../helpers.ts";
import { boot, type Harness } from "./harness.ts";

describe("image comment helpers", () => {
	it("names a point, a region and the whole image in pixels", () => {
		assert.equal(imagePlace({ width: 1280, height: 800, point: { x: 412.4, y: 96 } }), "point (412, 96) of 1280×800");
		assert.equal(
			imagePlace({ width: 1280, height: 800, region: { x: 40, y: 120, w: 300, h: 180 } }),
			"region x 40, y 120, 300×180 px (to 340, 300) of 1280×800",
		);
		assert.equal(imagePlace({ width: 1280, height: 800 }), "the whole image (1280×800)");
	});
});

describe("supervisor: image comments", () => {
	let home: string;
	let cleanup: () => void;
	let h: Harness | undefined;
	beforeEach(() => {
		({ home, cleanup } = tempHome("helm-image-comments-"));
	});
	afterEach(async () => {
		await h?.close();
		h = undefined;
		cleanup();
	});

	it("saves pixel marks with a crop; Send says where and attaches the crops", async () => {
		const world = new FakePiWorld();
		h = await boot(home, { world });
		await h.client.request("agent.create", { name: "Board", purpose: "p" });
		await waitFor(() => h?.supervisor.thread("board-agent").state === "idle");
		const { thread } = await h.client.request("thread.start", { agentId: "board", name: "Shots", task: "shots" });
		await waitFor(() => h?.supervisor.thread(thread.id).state === "idle");
		const work = await h.child("thread", thread.id);
		const file = join(home, "shot.png");
		writeFileSync(file, png(64, 40));
		await work.request("artifact.publish", { title: "Sidebar marks", kind: "image", path: file });
		const base = { agentId: "board", id: "sidebar-marks" };
		const crop = { mimeType: "image/png", data: png(16, 9).toString("base64"), name: "crop.png" };

		const c1 = await h.client.request("artifact.saveComment", {
			...base,
			comment: {
				id: "a1",
				version: 1,
				text: "This dot is too faint",
				image: { width: 64, height: 40, point: { x: 12.5, y: 30 }, crop },
			},
		});
		assert.equal(c1.comment.image?.crop?.width, 16);
		assert.deepEqual(c1.comment.image?.point, { x: 12.5, y: 30 });
		await h.client.request("artifact.saveComment", {
			...base,
			comment: {
				id: "a2",
				version: 1,
				text: "Align these?",
				kind: "question",
				image: { width: 64, height: 40, region: { x: 4, y: 8, w: 20, h: 10 } },
			},
		});
		for (const bad of [
			{ width: 64, height: 40, point: { x: 70, y: 1 } },
			{ width: 64, height: 40, region: { x: 60, y: 1, w: 20, h: 5 } },
			{ width: 0, height: 40 },
		]) {
			await assert.rejects(
				h.client.request("artifact.saveComment", {
					...base,
					comment: { id: "bad", version: 1, text: "x", image: bad },
				}),
				(e: HelmError) => e.code === ErrorCode.InvalidParams,
			);
		}

		// A general comment: no mark, about the image as a whole.
		const g1 = await h.client.request("artifact.saveComment", {
			...base,
			comment: { id: "g1", version: 1, text: "Warmer colours overall" },
		});
		assert.equal(g1.comment.image, undefined);

		await h.client.request("artifact.sendComments", { ...base, commentIds: ["a1", "g1"] });
		const got = await waitFor(() =>
			world.children.flatMap((c) => c.received).find((m) => m.text.startsWith("[helm] The user left 2 comments")),
		);
		assert.match(got.text, /1\. On v1, point \(13, 30\) of 64×40 \(crop attached\):\n\n {3}This dot is too faint/);
		assert.match(got.text, /2\. On the whole artifact \(v1\):\n\n {3}Warmer colours overall/);
		assert.match(got.text, /Revise the image for these comments/);
		assert.equal(got.images?.length, 1, "the crop goes along as an image");
	});
});
