/**
 * The image store (DESIGN.md "Images"): `<HELM_HOME>/attachments/<sha256>.<ext>`, each image
 * written once (the name is its content), read back when helmd delivers a message to a Pi child.
 * Only helmd writes here; the Helm app reads the files to draw thumbnails.
 *
 * Nothing is deleted: a message waiting in a pending file, a routing correction or a transcript
 * may still point at an image. The files are small next to the session files that hold the same
 * images, and `rm -r ~/.helm/attachments` is safe while helmd is stopped (references to a missing
 * image are delivered as a note instead).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	type AttachmentLimits,
	cleanImageName,
	type ImageRef,
	IMAGE_MIME_TYPES,
	imageFileName,
	imageRefFor,
	isImageId,
	isImageMimeType,
	sniffImage,
} from "../protocol/attachments.ts";
import { ErrorCode, HelmError, invalidParams } from "../protocol/errors.ts";
import { ensureDir, writeFileAtomic } from "./fs.ts";

/** An image ready to send to Pi (`ImageContent`). */
export interface LoadedImage {
	type: "image";
	mimeType: string;
	/** Base64. */
	data: string;
}

/** Absolute path of a stored image. */
export function imagePath(dir: string, ref: Pick<ImageRef, "id" | "mimeType">): string {
	return join(dir, imageFileName(ref));
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Decode base64 strictly (Node's decoder skips junk silently). */
function decodeBase64(data: string, what: string): Buffer {
	const compact = data.replace(/\s+/gu, "");
	if (compact.length === 0 || compact.length % 4 === 1 || !BASE64.test(compact))
		throw invalidParams(`${what}: data is not base64`);
	return Buffer.from(compact, "base64");
}

/** Store bytes (once) and return their reference. Throws InvalidParams when they are no image Helm takes. */
export function storeImageBytes(dir: string, bytes: Uint8Array, name?: string, what = "image"): ImageRef {
	const ref = imageRefFor(bytes, name);
	if (!ref) throw invalidParams(`${what} is not a PNG, JPEG, GIF or WebP image`);
	const path = imagePath(dir, ref);
	if (!existsSync(path)) {
		ensureDir(dir);
		writeFileAtomic(path, bytes);
	}
	return ref;
}

/**
 * Check the images of a request against the limits, store the inline ones, and return references.
 * `value` is the request's `images` field: `undefined`, or an array of `ImageInput` (base64 `data`)
 * or `ImageRef` (`id` of an image helmd stored before). Throws InvalidParams for a malformed or
 * unknown image, LimitReached for too many or too large ones; nothing is stored then.
 */
export function storeImages(dir: string, value: unknown, limits: AttachmentLimits): ImageRef[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw invalidParams("images must be an array");
	if (value.length > limits.maxImages)
		throw new HelmError(
			ErrorCode.LimitReached,
			`${value.length} images; a message may carry at most ${limits.maxImages} (attachments.maxImages)`,
		);
	const checked: Array<{ bytes?: Buffer; ref: ImageRef }> = [];
	let total = 0;
	value.forEach((raw: unknown, i) => {
		const what = `images[${i}]`;
		if (typeof raw !== "object" || raw === null) throw invalidParams(`${what} must be an object`);
		const image = raw as Record<string, unknown>;
		let entry: { bytes?: Buffer; ref: ImageRef };
		if (typeof image.data === "string") {
			if (image.mimeType !== undefined && !isImageMimeType(image.mimeType))
				throw invalidParams(`${what}: mimeType must be one of ${IMAGE_MIME_TYPES.join(", ")}`);
			const bytes = decodeBase64(image.data, what);
			const ref = imageRefFor(bytes, cleanImageName(image.name));
			if (!ref) throw invalidParams(`${what} is not a PNG, JPEG, GIF or WebP image`);
			entry = { bytes, ref };
		} else if (image.id !== undefined) {
			if (!isImageId(image.id)) throw invalidParams(`${what}: id must be an image id (64 hex digits)`);
			if (!isImageMimeType(image.mimeType))
				throw invalidParams(`${what}: mimeType must be one of ${IMAGE_MIME_TYPES.join(", ")}`);
			const ref = loadRef(dir, { id: image.id, mimeType: image.mimeType });
			if (!ref) throw invalidParams(`${what}: no stored image ${image.id}`);
			const name = cleanImageName(image.name);
			if (name) ref.name = name;
			entry = { ref };
		} else throw invalidParams(`${what} needs data (base64) or the id of a stored image`);
		if (entry.ref.bytes > limits.maxImageBytes)
			throw new HelmError(
				ErrorCode.LimitReached,
				`${what} has ${entry.ref.bytes} bytes; an image may have at most ${limits.maxImageBytes} (attachments.maxImageBytes)`,
			);
		total += entry.ref.bytes;
		checked.push(entry);
	});
	if (total > limits.maxTotalBytes)
		throw new HelmError(
			ErrorCode.LimitReached,
			`the images have ${total} bytes together; a message may carry at most ${limits.maxTotalBytes} (attachments.maxTotalBytes)`,
		);
	return checked.map(({ bytes, ref }) => (bytes ? storeImageBytes(dir, bytes, ref.name) : ref));
}

/** The reference of a stored image (size and pixel size from the file), or `undefined` when it is gone. */
export function loadRef(dir: string, ref: Pick<ImageRef, "id" | "mimeType">): ImageRef | undefined {
	if (!isImageId(ref.id) || !isImageMimeType(ref.mimeType)) return undefined;
	try {
		const path = imagePath(dir, ref);
		if (!statSync(path).isFile()) return undefined;
		const bytes = readFileSync(path);
		const sniffed = sniffImage(bytes);
		const out: ImageRef = { id: ref.id, mimeType: ref.mimeType, bytes: bytes.length };
		if (sniffed?.width !== undefined && sniffed.height !== undefined) {
			out.width = sniffed.width;
			out.height = sniffed.height;
		}
		return out;
	} catch {
		return undefined;
	}
}

/** Read stored images for Pi. Images whose file is gone are returned in `missing`. */
export function loadImages(dir: string, refs: readonly ImageRef[]): { images: LoadedImage[]; missing: ImageRef[] } {
	const images: LoadedImage[] = [];
	const missing: ImageRef[] = [];
	for (const ref of refs) {
		try {
			if (!isImageId(ref.id) || !isImageMimeType(ref.mimeType)) throw new Error("bad reference");
			const bytes = readFileSync(imagePath(dir, ref));
			images.push({ type: "image", mimeType: ref.mimeType, data: bytes.toString("base64") });
		} catch {
			missing.push(ref);
		}
	}
	return { images, missing };
}

/**
 * Store an image Pi holds (base64 `ImageContent` in a session file) and return its reference, or
 * `undefined` when it is no image Helm takes.
 */
export function storePiImage(
	dir: string,
	block: { type?: unknown; data?: unknown; mimeType?: unknown },
): ImageRef | undefined {
	if (typeof block.data !== "string") return undefined;
	try {
		return storeImageBytes(dir, decodeBase64(block.data, "image"));
	} catch {
		return undefined;
	}
}
