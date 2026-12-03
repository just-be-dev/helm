/**
 * The extension's toolbar icons, drawn in code so no binary lives in the repo: a violet rounded
 * square with a white ship's wheel (ring, hub and eight spokes). PNGs written with node:zlib.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(td));
	return Buffer.concat([len, td, crc]);
}

/** RGBA pixels → PNG. */
export function encodePng(size: number, rgba: Uint8Array): Buffer {
	const raw = Buffer.alloc((size * 4 + 1) * size);
	for (let y = 0; y < size; y++) {
		raw[y * (size * 4 + 1)] = 0;
		Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** Coverage of a pixel by the icon's shapes (0..1 background, 0..1 wheel), 4×4 supersampled. */
function iconPixels(size: number): Uint8Array {
	const out = new Uint8Array(size * size * 4);
	const S = 4;
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let bg = 0;
			let fg = 0;
			for (let sy = 0; sy < S; sy++) {
				for (let sx = 0; sx < S; sx++) {
					const u = (x + (sx + 0.5) / S) / size - 0.5;
					const v = (y + (sy + 0.5) / S) / size - 0.5;
					const r = 0.22;
					const qx = Math.max(Math.abs(u) - (0.5 - r), 0);
					const qy = Math.max(Math.abs(v) - (0.5 - r), 0);
					if (Math.hypot(qx, qy) > r) continue;
					bg++;
					const d = Math.hypot(u, v);
					const angle = Math.atan2(v, u);
					const spoke = Math.abs(Math.sin(4 * angle)) * d < 0.035 && d < 0.4;
					const ring = d > 0.24 && d < 0.31;
					const hub = d < 0.08;
					if (ring || hub || spoke) fg++;
				}
			}
			const i = (y * size + x) * 4;
			const a = bg / (S * S);
			const f = bg ? fg / bg : 0;
			out[i] = Math.round(0x6d + (255 - 0x6d) * f);
			out[i + 1] = Math.round(0x5d + (255 - 0x5d) * f);
			out[i + 2] = Math.round(0xfc + (255 - 0xfc) * f);
			out[i + 3] = Math.round(255 * a);
		}
	}
	return out;
}

export function writeIcons(dir: string): void {
	for (const size of [16, 48, 128]) writeFileSync(join(dir, `icon-${size}.png`), encodePng(size, iconPixels(size)));
}
