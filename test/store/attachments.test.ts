/**
 * Images (DESIGN.md "Images"): sniffing, references, the attachment store and its limits.
 */

import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	DEFAULT_ATTACHMENT_LIMITS,
	describeImages,
	ErrorCode,
	type HelmError,
	imageId,
	imageRefFor,
	resolveConfig,
	sniffImage,
} from "../../src/protocol/index.ts";
import { imagePath, loadImages, loadRef, storeImages, storePiImage } from "../../src/store/attachments.ts";
import { b64, gif, jpeg, png, webpLossless } from "../fixtures/images.ts";
import { tempHome } from "../helpers.ts";

const code = (error: unknown): number => (error as HelmError).code;

describe("images: sniffing and references", () => {
	it("reads the type and pixel size from PNG, GIF, JPEG and WebP headers", () => {
		assert.deepEqual(sniffImage(png(1280, 720)), { mimeType: "image/png", width: 1280, height: 720 });
		assert.deepEqual(sniffImage(gif(32, 16)), { mimeType: "image/gif", width: 32, height: 16 });
		assert.deepEqual(sniffImage(jpeg(800, 600)), { mimeType: "image/jpeg", width: 800, height: 600 });
		assert.deepEqual(sniffImage(webpLossless(300, 200)), { mimeType: "image/webp", width: 300, height: 200 });
		assert.equal(sniffImage(Buffer.from("hello, not an image")), undefined);
	});

	it("an image's id is the SHA-256 of its bytes, the same wherever it is computed", () => {
		const bytes = png(10, 10, "a");
		const ref = imageRefFor(bytes, "/tmp/some/dir/shot.png");
		assert.equal(ref?.id, imageId(bytes));
		assert.equal(ref?.id.length, 64);
		assert.equal(ref?.name, "shot.png", "only the file name, never the path");
		assert.equal(ref?.bytes, bytes.length);
		assert.equal(imageRefFor(Buffer.from("text")), undefined);
	});

	it("describes images for transcripts", () => {
		assert.equal(describeImages([{ name: "a.png", width: 1280, height: 720 }]), "🖼 1 image · a.png 1280×720");
		assert.equal(
			describeImages([{ mimeType: "image/jpeg", bytes: 2048 }, { name: "b.gif" }]),
			"🖼 2 images · JPG 2 KB, b.gif",
		);
		assert.equal(describeImages([]), "");
	});

	it("config.json sets the limits; bad values fall back to the defaults with a warning", () => {
		assert.deepEqual(resolveConfig({}).config.attachments, DEFAULT_ATTACHMENT_LIMITS);
		const { config, warnings } = resolveConfig({ attachments: { maxImages: 2, maxImageBytes: 0, nope: 1 } });
		assert.equal(config.attachments.maxImages, 2);
		assert.equal(config.attachments.maxImageBytes, DEFAULT_ATTACHMENT_LIMITS.maxImageBytes);
		assert.ok(warnings.some((w) => w.includes("attachments.maxImageBytes")));
		assert.ok(warnings.some((w) => w.includes("attachments.nope")));
	});
});

describe("images: the attachment store", () => {
	const limits = { maxImages: 3, maxImageBytes: 200, maxTotalBytes: 300 };

	it("stores each image once, named by its content, and returns references", () => {
		const { home, cleanup } = tempHome("helm-att-");
		try {
			const dir = join(home, "attachments");
			const a = png(4, 3, "a");
			const refs = storeImages(dir, [{ mimeType: "image/png", data: b64(a), name: "a.png" }], limits);
			assert.equal(refs.length, 1);
			assert.deepEqual(refs[0], {
				id: imageId(a),
				mimeType: "image/png",
				bytes: a.length,
				name: "a.png",
				width: 4,
				height: 3,
			});
			// Again, and under another name: still one file.
			storeImages(dir, [{ mimeType: "image/png", data: b64(a), name: "other.png" }], limits);
			assert.deepEqual(readdirSync(dir), [`${imageId(a)}.png`]);
			// A stored image can be sent again by reference.
			const byRef = storeImages(dir, [{ id: imageId(a), mimeType: "image/png", name: "again.png" }], limits);
			assert.equal(byRef[0]?.name, "again.png");
			assert.equal(byRef[0]?.width, 4);
			const loaded = loadImages(dir, refs);
			assert.deepEqual(loaded.images, [{ type: "image", mimeType: "image/png", data: b64(a) }]);
			assert.deepEqual(loaded.missing, []);
		} finally {
			cleanup();
		}
	});

	it("checks the bytes, not the stated type: a JPEG labelled PNG is stored as a JPEG; text is refused", () => {
		const { home, cleanup } = tempHome("helm-att-");
		try {
			const dir = join(home, "attachments");
			const [ref] = storeImages(dir, [{ mimeType: "image/png", data: b64(jpeg(8, 8)) }], limits);
			assert.equal(ref?.mimeType, "image/jpeg");
			assert.throws(
				() => storeImages(dir, [{ mimeType: "image/png", data: b64(Buffer.from("plain text, really")) }], limits),
				(e) => code(e) === ErrorCode.InvalidParams,
			);
			assert.throws(
				() => storeImages(dir, [{ mimeType: "image/png", data: "not base64!" }], limits),
				(e) => code(e) === ErrorCode.InvalidParams,
			);
			assert.throws(
				() => storeImages(dir, [{ mimeType: "image/tiff", data: b64(png(1, 1)) }], limits),
				(e) => code(e) === ErrorCode.InvalidParams,
			);
			assert.throws(
				() => storeImages(dir, "x", limits),
				(e) => code(e) === ErrorCode.InvalidParams,
			);
			assert.throws(
				() => storeImages(dir, [{ id: "../../etc/passwd", mimeType: "image/png" }], limits),
				(e) => code(e) === ErrorCode.InvalidParams,
			);
			assert.throws(
				() => storeImages(dir, [{ id: "a".repeat(64), mimeType: "image/png" }], limits),
				(e) => code(e) === ErrorCode.InvalidParams,
				"an id helmd never stored",
			);
		} finally {
			cleanup();
		}
	});

	it("enforces the count, per-image and total limits, storing nothing when one is exceeded", () => {
		const { home, cleanup } = tempHome("helm-att-");
		try {
			const dir = join(home, "attachments");
			const small = (salt: string) => ({ mimeType: "image/png", data: b64(png(1, 1, salt)) });
			assert.throws(
				() => storeImages(dir, [small("1"), small("2"), small("3"), small("4")], limits),
				(e) => code(e) === ErrorCode.LimitReached && (e as Error).message.includes("maxImages"),
			);
			assert.throws(
				() => storeImages(dir, [{ mimeType: "image/png", data: b64(png(1, 1, "", 300)) }], limits),
				(e) => code(e) === ErrorCode.LimitReached && (e as Error).message.includes("maxImageBytes"),
			);
			const big = (salt: string) => ({ mimeType: "image/png", data: b64(png(1, 1, salt, 150)) });
			assert.throws(
				() => storeImages(dir, [big("a"), big("b")], limits),
				(e) => code(e) === ErrorCode.LimitReached && (e as Error).message.includes("maxTotalBytes"),
			);
			assert.throws(() => readdirSync(dir), "nothing was stored");
			assert.deepEqual(storeImages(dir, undefined, limits), []);
		} finally {
			cleanup();
		}
	});

	it("a reference whose file is gone is reported missing; Pi's base64 images are stored too", () => {
		const { home, cleanup } = tempHome("helm-att-");
		try {
			const dir = join(home, "attachments");
			const ref = storePiImage(dir, { type: "image", data: b64(gif(2, 2, "x")), mimeType: "image/gif" });
			assert.ok(ref);
			assert.ok(loadRef(dir, ref));
			rmSync(imagePath(dir, ref));
			assert.equal(loadRef(dir, ref), undefined);
			const loaded = loadImages(dir, [ref]);
			assert.deepEqual(loaded.images, []);
			assert.deepEqual(loaded.missing, [ref]);
			assert.equal(storePiImage(dir, { data: 42 }), undefined);
		} finally {
			cleanup();
		}
	});
});
