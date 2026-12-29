/**
 * Whether the app can show an image file, checked before helmd stores one it was asked to show (an
 * artifact, a video's poster, a review gallery): a broken file is the publisher's to fix, not
 * something for the user to open. The bytes must be whole (not cut short or damaged), of a variant
 * the app's decoder takes, and within what it scales down (`blood/image_load.blood`, same limits).
 *
 * PNG is checked to the last pixel row. JPEG, GIF and WebP are checked by structure (helmd has no
 * decoder for them), so damage inside their compressed data passes; the app then says why.
 */

import { Readable } from "node:stream";
import { crc32, createInflate } from "node:zlib";
import { sniffImage } from "../protocol/attachments.ts";

export const IMAGE_CHECK_LIMITS = { side: 65_535, pixels: 268_435_456 } as const;

const CUT = "it is cut short (was the file still being written?)";

const u16be = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u32be = (b: Uint8Array, at: number): number => u16be(b, at) * 0x10000 + u16be(b, at + 2);
const u32le = (b: Uint8Array, at: number): number =>
	((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16)) + (b[at + 3] ?? 0) * 0x1000000;
const ascii = (b: Uint8Array, at: number, length: number): string =>
	String.fromCharCode(...b.subarray(at, at + length));

/** Why the app cannot show these bytes as an image, or `undefined` when it can. */
export async function imageProblem(bytes: Uint8Array): Promise<string | undefined> {
	const sniffed = sniffImage(bytes);
	if (!sniffed) return "it is not a PNG, JPEG, GIF or WebP image";
	const { mimeType, width, height } = sniffed;
	if (width === undefined || height === undefined) return "its header gives no size (cut short or damaged)";
	const { side, pixels } = IMAGE_CHECK_LIMITS;
	if (width > side || height > side || width * height > pixels) {
		return `it is ${width} × ${height} pixels; the app shows at most ${side} a side and ${pixels / 1024 / 1024} megapixels. Scale it down or split it`;
	}
	switch (mimeType) {
		case "image/png":
			return pngProblem(bytes, width, height);
		case "image/jpeg":
			return jpegProblem(bytes);
		case "image/gif":
			return gifProblem(bytes);
		case "image/webp":
			return webpProblem(bytes);
	}
}

/** Bits a pixel by colour type, and the bit depths each allows. */
const PNG_COLOURS: Readonly<Record<number, { channels: number; depths: readonly number[] }>> = {
	0: { channels: 1, depths: [1, 2, 4, 8, 16] },
	2: { channels: 3, depths: [8, 16] },
	3: { channels: 1, depths: [1, 2, 4, 8] },
	4: { channels: 2, depths: [8, 16] },
	6: { channels: 4, depths: [8, 16] },
};
/** Adam7's passes: x and y start, x and y step. */
const ADAM7 = [
	[0, 0, 8, 8],
	[4, 0, 8, 8],
	[0, 4, 4, 8],
	[2, 0, 4, 4],
	[0, 2, 2, 4],
	[1, 0, 2, 2],
	[0, 1, 1, 2],
] as const;

async function pngProblem(b: Uint8Array, width: number, height: number): Promise<string | undefined> {
	const colour = PNG_COLOURS[b[25] ?? -1];
	const depth = b[24] ?? 0;
	const interlace = b[28] ?? 0;
	if (!colour?.depths.includes(depth) || b[26] !== 0 || b[27] !== 0 || interlace > 1)
		return "its PNG header is not valid";
	const data: Uint8Array[] = [];
	let palette = false;
	let ended = false;
	for (let at = 8; !ended; ) {
		if (at + 12 > b.length) return CUT;
		const length = u32be(b, at);
		const type = ascii(b, at + 4, 4);
		const end = at + 8 + length;
		if (end + 4 > b.length) return CUT;
		// A decoder skips the optional chunks (lower case) it cannot read.
		if (/^[A-Z]/.test(type) && crc32(b.subarray(at + 4, end)) !== u32be(b, end))
			return `it is damaged (the checksum of its ${type} chunk is wrong)`;
		if (type === "IDAT") data.push(b.subarray(at + 8, end));
		palette ||= type === "PLTE";
		ended = type === "IEND";
		at = end + 4;
	}
	if (b[25] === 3 && !palette) return "it is damaged (its palette is missing)";

	const bits = colour.channels * depth;
	const passes = (
		interlace === 0
			? [[width, height]]
			: ADAM7.map(([x, y, dx, dy]) => [Math.ceil((width - x) / dx), Math.ceil((height - y) / dy)])
	)
		.filter(([w = 0, h = 0]) => w > 0 && h > 0)
		.map(([w = 0, h = 0]) => ({ row: 1 + Math.ceil((w * bits) / 8), rows: h }));
	// The rows as they inflate (never all in memory): each starts with its filter, 0 to 4.
	let pass = 0;
	let row = 0;
	let next = 0; // where the next row starts, from this chunk's start
	try {
		for await (const chunk of Readable.from(data).pipe(
			createInflate({ chunkSize: 256 * 1024 }),
		) as AsyncIterable<Buffer>) {
			for (let p = passes[pass]; p && next < chunk.length; p = passes[pass]) {
				if ((chunk[next] ?? 0) > 4) return "it is damaged (its pixel data is not valid)";
				next += p.row;
				row += 1;
				if (row === p.rows) {
					pass += 1;
					row = 0;
				}
			}
			next -= chunk.length;
		}
	} catch {
		return "it is damaged (its pixel data does not decompress)";
	}
	// `next` past the end: the last row started but is not whole.
	return pass < passes.length || next > 0 ? "it is damaged (pixel rows are missing)" : undefined;
}

function jpegProblem(b: Uint8Array): string | undefined {
	for (let at = 2; ; ) {
		if (at + 4 > b.length) return CUT;
		if (b[at] !== 0xff) return "it is damaged (its JPEG segments are not valid)";
		const marker = b[at + 1] ?? 0;
		if (marker === 0xff) {
			at += 1;
			continue;
		}
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			at += 2;
			continue;
		}
		if (marker === 0xd9) return "it is damaged (it has no image data)";
		const length = u16be(b, at + 2);
		if (length < 2) return "it is damaged (its JPEG segments are not valid)";
		if (at + 2 + length > b.length) return CUT;
		// The pixels: an end marker (EOI) must follow, whatever comes after it.
		if (marker === 0xda)
			return Buffer.from(b.buffer, b.byteOffset, b.length).includes("ffd9", at + 2 + length, "hex") ? undefined : CUT;
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			if (marker > 0xc2)
				return "it is a lossless or arithmetic-coded JPEG, which the app cannot decode; save it as PNG";
			if (b[at + 4] !== 8) return `it is a ${b[at + 4]}-bit JPEG, which the app cannot decode; save it as PNG`;
		}
		at += 2 + length;
	}
}

function gifProblem(b: Uint8Array): string | undefined {
	const table = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
	/** Past the sub-blocks at `at`, or undefined when the file ends inside them. */
	const blocks = (from: number): number | undefined => {
		let at = from;
		while (at < b.length) {
			const size = b[at] ?? 0;
			at += 1 + size;
			if (size === 0) return at;
		}
		return undefined;
	};
	let frames = 0;
	let at: number | undefined = 13 + table(b[10] ?? 0);
	while (at !== undefined && at < b.length) {
		const kind = b[at];
		if (kind === 0x21) at = blocks(at + 2);
		else if (kind === 0x2c) {
			at = blocks(at + 11 + table(b[at + 9] ?? 0));
			if (at !== undefined) frames += 1;
		} else if (kind === 0x3b) return frames > 0 ? undefined : "it is damaged (it has no frames)";
		else return "it is damaged (its GIF blocks are not valid)";
	}
	return CUT;
}

function webpProblem(b: Uint8Array): string | undefined {
	const end = 8 + u32le(b, 4);
	if (end > b.length) return CUT;
	for (let at = 12; at + 8 <= end; ) {
		const type = ascii(b, at, 4);
		const size = u32le(b, at + 4);
		if (at + 8 + size > end) return CUT;
		if (type === "VP8 " || type === "VP8L" || type === "ANMF") return size > 0 ? undefined : CUT;
		at += 8 + size + (size % 2);
	}
	return "it is damaged (it has no image data)";
}
