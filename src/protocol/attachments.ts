/**
 * Image attachments: what a user message to an agent may carry besides its text (DESIGN.md
 * "Images"). Callers send an image inline (`ImageInput`: base64 data) or by reference to one helmd
 * already stored (`ImageRef`). helmd stores each image once under `<HELM_HOME>/attachments/`, named
 * by the SHA-256 of its bytes, and only references (`ImageRef`) go into events.jsonl, the routing
 * log and pending deliveries. The bytes reach an agent's Pi session as image content of the user
 * message when helmd delivers it.
 *
 * Pure helpers (no I/O): the Orchestrator extension, the CLI and helmd share them, so an image has the
 * same id wherever it is computed.
 */

import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** The image types Helm accepts: what the model providers Pi talks to take as image input. */
export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const ImageMimeType = Schema.Literals(IMAGE_MIME_TYPES).annotate({ identifier: "ImageMimeType" });
export type ImageMimeType = typeof ImageMimeType.Type;

/** File extension of each type (the stored file is `<id>.<ext>`). */
export const IMAGE_EXTENSIONS: Readonly<Record<ImageMimeType, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
};

/** File extensions read as images (lower case, without the dot). */
export const IMAGE_FILE_EXTENSIONS: Readonly<Record<string, ImageMimeType>> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

/** An image sent inline. */
export const ImageInput = MutableStruct({
	/** One of `IMAGE_MIME_TYPES`. helmd checks it against the bytes. */
	mimeType: Schema.String,
	/** The image file's bytes, base64-encoded. */
	data: Schema.String,
	/** File name to show (e.g. "screenshot.png"); never a path helmd reads. */
	name: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ImageInput" });
export interface ImageInput extends Schema.Schema.Type<typeof ImageInput> {}

/** A stored image (`<HELM_HOME>/attachments/<id>.<ext>`). Small: this is what events carry. */
export const ImageRef = MutableStruct({
	/** SHA-256 of the bytes, hex. */
	id: Schema.String,
	mimeType: ImageMimeType,
	/** Size of the file in bytes. */
	bytes: Schema.Finite,
	name: Schema.optionalKey(Schema.String),
	/** Pixel size, when the header says. */
	width: Schema.optionalKey(Schema.Finite),
	height: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "ImageRef" });
export interface ImageRef extends Schema.Schema.Type<typeof ImageRef> {}

/** An image in a request: inline (`data`) or a reference to a stored one (`id`, no `data`). */
export const ImageAttachment = Schema.Union([ImageInput, ImageRef]).annotate({ identifier: "ImageAttachment" });
export type ImageAttachment = typeof ImageAttachment.Type;

/** A point on an image, in the image's own pixels from the top-left. */
export const ImagePoint = MutableStruct({
	x: Schema.Finite,
	y: Schema.Finite,
}).annotate({ identifier: "ImagePoint" });
export interface ImagePoint extends Schema.Schema.Type<typeof ImagePoint> {}

/** A box on an image, in the image's own pixels from the top-left. */
export const ImageRegion = MutableStruct({
	x: Schema.Finite,
	y: Schema.Finite,
	w: Schema.Finite,
	h: Schema.Finite,
}).annotate({ identifier: "ImageRegion" });
export interface ImageRegion extends Schema.Schema.Type<typeof ImageRegion> {}

/** Limits on the images of one message (`attachments` in config.json). */
export const AttachmentLimits = MutableStruct({
	/** Images per message. */
	maxImages: Schema.Finite,
	/** Bytes of one image (decoded). */
	maxImageBytes: Schema.Finite,
	/** Bytes of all images of one message together (decoded). */
	maxTotalBytes: Schema.Finite,
}).annotate({ identifier: "AttachmentLimits" });
export interface AttachmentLimits extends Schema.Schema.Type<typeof AttachmentLimits> {}

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
	maxImages: 8,
	maxImageBytes: 10 * 1024 * 1024,
	maxTotalBytes: 24 * 1024 * 1024,
};

export function isImageMimeType(value: unknown): value is ImageMimeType {
	return typeof value === "string" && (IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

/** Whether an id is the form helmd gives images (64 lower-case hex digits). */
export function isImageId(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

/** The id of an image: SHA-256 of its bytes, hex. */
export function imageId(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The stored file's name, `<id>.<ext>`. */
export function imageFileName(ref: Pick<ImageRef, "id" | "mimeType">): string {
	return `${ref.id}.${IMAGE_EXTENSIONS[ref.mimeType]}`;
}

/** What the bytes are, by their header (not by what the sender said), with the pixel size when found. */
export function sniffImage(
	bytes: Uint8Array,
): { mimeType: ImageMimeType; width?: number; height?: number } | undefined {
	const b = bytes;
	const u16be = (at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
	const u16le = (at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
	const u24le = (at: number): number => u16le(at) | ((b[at + 2] ?? 0) << 16);
	const u32be = (at: number): number => u16be(at) * 0x10000 + u16be(at + 2);
	const ascii = (at: number, s: string): boolean => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
	const sized = (mimeType: ImageMimeType, width: number, height: number) =>
		width > 0 && height > 0 ? { mimeType, width, height } : { mimeType };

	if (b.length >= 8 && b[0] === 0x89 && ascii(1, "PNG\r\n\x1a\n")) {
		return b.length >= 24 && ascii(12, "IHDR") ? sized("image/png", u32be(16), u32be(20)) : { mimeType: "image/png" };
	}
	if (b.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) {
		return b.length >= 10 ? sized("image/gif", u16le(6), u16le(8)) : { mimeType: "image/gif" };
	}
	if (b.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) {
		if (b.length >= 30 && ascii(12, "VP8X")) return sized("image/webp", u24le(24) + 1, u24le(27) + 1);
		if (b.length >= 30 && ascii(12, "VP8 ")) return sized("image/webp", u16le(26) & 0x3fff, u16le(28) & 0x3fff);
		if (b.length >= 25 && ascii(12, "VP8L")) {
			const bits = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24);
			return sized("image/webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
		}
		return { mimeType: "image/webp" };
	}
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
		// Walk the segments to the first start-of-frame (SOF0–SOF15 without DHT, JPG, DAC).
		let at = 2;
		while (at + 9 < b.length) {
			if (b[at] !== 0xff) break;
			const marker = b[at + 1] ?? 0;
			if (marker === 0xff) {
				at += 1;
				continue;
			}
			if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				at += 2;
				continue;
			}
			const length = u16be(at + 2);
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return sized("image/jpeg", u16be(at + 7), u16be(at + 5));
			}
			if (length < 2) break;
			at += 2 + length;
		}
		return { mimeType: "image/jpeg" };
	}
	return undefined;
}

/** A file name to show: the last path segment, no control characters, at most 120 characters. */
export function cleanImageName(name: unknown): string | undefined {
	if (typeof name !== "string") return undefined;
	const last = name.split(/[\\/]/u).pop() ?? "";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
	const clean = last.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
	if (!clean) return undefined;
	return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

/**
 * The reference of an image's bytes (what helmd stores it as), or `undefined` when the bytes are no
 * image Helm accepts.
 */
export function imageRefFor(bytes: Uint8Array, name?: string): ImageRef | undefined {
	const sniffed = sniffImage(bytes);
	if (!sniffed) return undefined;
	const ref: ImageRef = { id: imageId(bytes), mimeType: sniffed.mimeType, bytes: bytes.length };
	const clean = cleanImageName(name);
	if (clean) ref.name = clean;
	if (sniffed.width !== undefined && sniffed.height !== undefined) {
		ref.width = sniffed.width;
		ref.height = sniffed.height;
	}
	return ref;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One image in a line: "screenshot.png 1280×720", else the type and size. */
export function describeImage(
	ref: Partial<Pick<ImageRef, "name" | "width" | "height" | "mimeType" | "bytes">>,
): string {
	const parts: string[] = [];
	if (ref.name) parts.push(ref.name);
	else if (ref.mimeType && isImageMimeType(ref.mimeType)) parts.push(IMAGE_EXTENSIONS[ref.mimeType].toUpperCase());
	if (ref.width && ref.height) parts.push(`${ref.width}×${ref.height}`);
	else if (typeof ref.bytes === "number" && ref.bytes > 0) parts.push(formatBytes(ref.bytes));
	return parts.join(" ") || "image";
}

/** "🖼 2 images · a.png 1280×720, b.jpg 800×600" (for transcripts and logs). */
export function describeImages(refs: ReadonlyArray<Parameters<typeof describeImage>[0]>): string {
	if (refs.length === 0) return "";
	const count = refs.length === 1 ? "1 image" : `${refs.length} images`;
	return `🖼 ${count} · ${refs.map(describeImage).join(", ")}`;
}
