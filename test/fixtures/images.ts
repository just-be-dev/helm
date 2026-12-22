/**
 * Small image files for tests: whole PNGs, and for the rest real headers (what Helm sniffs for type and pixel size), padded
 * with `salt` so different calls give different bytes (and ids).
 */

import { crc32, deflateSync } from "node:zlib";

function u32be(n: number): number[] {
	return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}
function u16le(n: number): number[] {
	return [n & 255, (n >>> 8) & 255];
}
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

function chunk(type: string, data: Uint8Array): Buffer {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	return Buffer.concat([Buffer.from(u32be(data.length)), body, Buffer.from(u32be(crc32(body)))]);
}

/** A whole PNG (transparent RGBA): what helmd publishes must decode. */
export function png(width: number, height: number, salt = "", padBytes = 0): Buffer {
	const header = Buffer.from([...u32be(width), ...u32be(height), 8, 6, 0, 0, 0]);
	const text = Buffer.concat([Buffer.from(`salt\0${salt}`, "latin1"), Buffer.alloc(padBytes)]);
	return Buffer.concat([
		Buffer.from([0x89, ...ascii("PNG\r\n\x1a\n")]),
		chunk("IHDR", header),
		chunk("tEXt", text),
		chunk("IDAT", deflateSync(Buffer.alloc(height * (1 + width * 4)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

export function gif(width: number, height: number, salt = ""): Buffer {
	return Buffer.from([...ascii("GIF89a"), ...u16le(width), ...u16le(height), 0, 0, 0, ...ascii(salt)]);
}

export function jpeg(width: number, height: number, salt = ""): Buffer {
	// SOI, an APP0 segment, then SOF0 with the size.
	const app0 = [0xff, 0xe0, 0, 16, ...ascii("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0];
	const sof0 = [0xff, 0xc0, 0, 17, 8, (height >> 8) & 255, height & 255, (width >> 8) & 255, width & 255, 3];
	return Buffer.from([0xff, 0xd8, ...app0, ...sof0, ...new Array<number>(9).fill(0), ...ascii(salt)]);
}

export function webpLossless(width: number, height: number): Buffer {
	const bits = (width - 1) | ((height - 1) << 14);
	return Buffer.from([
		...ascii("RIFF"),
		0,
		0,
		0,
		0,
		...ascii("WEBP"),
		...ascii("VP8L"),
		0,
		0,
		0,
		0,
		0x2f,
		bits & 255,
		(bits >>> 8) & 255,
		(bits >>> 16) & 255,
		(bits >>> 24) & 255,
	]);
}

export const b64 = (bytes: Buffer): string => bytes.toString("base64");
