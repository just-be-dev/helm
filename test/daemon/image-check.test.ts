import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { imageProblem } from "../../src/daemon/image-check.ts";
import { b64, gif, jpeg, png, webpLossless } from "../fixtures/images.ts";

const of = (s: string): Buffer => Buffer.from(s, "base64");
/** Whole 1×1 files. */
const GIF = of("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
const WEBP = of("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==");

/** A JPEG's segments around made-up pixels: the check reads the structure only. */
const jpg = (sof = 0xc0, precision = 8): Buffer =>
	Buffer.from([
		...[0xff, 0xd8, 0xff, sof, 0, 11, precision, 0, 4, 0, 4, 1, 1, 0x11, 0],
		...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x12, 0x34, 0xff, 0xd9],
	]);

/** `bytes` with its header (IHDR) edited, and the checksum made right again. */
function header(bytes: Buffer, edit: (b: Buffer) => void): Buffer {
	const b = Buffer.from(bytes);
	edit(b);
	b.writeUInt32BE(crc32(b.subarray(12, 29)), 29);
	return b;
}

describe("imageProblem", () => {
	it("takes whole images of every type, tall pages too", async () => {
		for (const [name, bytes] of Object.entries({
			png: png(40, 30),
			"a full-page screenshot": png(1280, 8302),
			"trailing bytes": Buffer.concat([png(4, 4), Buffer.from("x")]),
			jpeg: jpg(),
			"progressive jpeg": jpg(0xc2),
			gif: GIF,
			webp: WEBP,
		}))
			assert.equal(await imageProblem(bytes), undefined, name);
	});

	it("counts an interlaced PNG's rows by pass", async () => {
		// 3×3 RGBA in Adam7: 1×1, 1×1 (x 2), 2×1 (y 2), 1×2, 3×1; passes 2 and 3 are empty.
		const rows = [1, 1, 2, 1, 1, 3].map((w) => Buffer.alloc(1 + w * 4));
		const file = (list: Buffer[]): Buffer => {
			const data = Buffer.concat([Buffer.from("IDAT"), deflateSync(Buffer.concat(list))]);
			const word = (n: number): Buffer => {
				const b = Buffer.alloc(4);
				b.writeUInt32BE(n);
				return b;
			};
			const plain = png(3, 3);
			const head = header(plain, (b) => {
				b[28] = 1;
			}).subarray(0, 33);
			return Buffer.concat([head, word(data.length - 4), data, word(crc32(data)), plain.subarray(-12)]);
		};
		assert.equal(await imageProblem(file(rows)), undefined);
		assert.match((await imageProblem(file(rows.slice(0, -1)))) ?? "", /rows are missing/);
	});

	it("says what is wrong with a file cut short", async () => {
		for (const [name, bytes] of Object.entries({
			png: png(40, 30).subarray(0, -20),
			"png without its end": png(40, 30).subarray(0, -12),
			jpeg: jpg().subarray(0, -2),
			"jpeg header": jpeg(4, 4),
			gif: GIF.subarray(0, -4),
			"gif header": gif(4, 4),
			webp: WEBP.subarray(0, -6),
		}))
			assert.match((await imageProblem(bytes)) ?? "", /cut short/, name);
		assert.match((await imageProblem(webpLossless(4, 4))) ?? "", /cut short|no image data/);
	});

	it("says what is wrong with a damaged file, or one the app cannot decode", async () => {
		const flipped = png(40, 30);
		const at = flipped.indexOf("IDAT") + 8;
		flipped[at] = (flipped[at] ?? 0) ^ 0xff;
		assert.match((await imageProblem(flipped)) ?? "", /damaged \(the checksum of its IDAT/);
		const taller = header(png(40, 30), (b) => b.writeUInt32BE(31, 20));
		assert.match((await imageProblem(taller)) ?? "", /pixel rows are missing/);
		const badDepth = header(png(4, 4), (b) => {
			b[24] = 3;
		});
		assert.match((await imageProblem(badDepth)) ?? "", /header is not valid/);
		assert.match((await imageProblem(jpg(0xc3))) ?? "", /lossless or arithmetic-coded/);
		assert.match((await imageProblem(jpg(0xc1, 12))) ?? "", /12-bit JPEG/);
		assert.match((await imageProblem(of(b64(Buffer.from("<svg/>"))))) ?? "", /not a PNG, JPEG, GIF or WebP/);
	});

	it("refuses more pixels than the app scales down, before reading them", async () => {
		const huge = header(png(4, 4), (b) => b.writeUInt32BE(70_000, 20));
		assert.match((await imageProblem(huge)) ?? "", /4 × 70000 pixels; the app shows at most 65535 a side/);
	});
});
