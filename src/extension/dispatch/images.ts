/**
 * Images in Orchestrator (DESIGN.md "Images"). A message reaches Orchestrator with images two ways:
 *
 * - As image content (`InputEvent.images`): RPC prompts, which is how the Helm app sends them
 *   (`dispatch.send { images }`).
 * - As file paths in the text: Pi's terminal UI pastes a clipboard image (ctrl+v) as the path of a
 *   temporary file, and a terminal inserts the path of a file dragged onto it. A path that names an
 *   existing PNG, JPEG, GIF or WebP file is read as an attachment, and the text says
 *   `[image: name.png]` in its place.
 *
 * Either way the router forwards the images with the message (`agent.send { images }`); the
 * Orchestrator model sees them when it takes the message itself.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AttachmentLimits,
	DEFAULT_ATTACHMENT_LIMITS,
	IMAGE_EXTENSIONS,
	type ImageInput,
	type ImageRef,
	imageRefFor,
} from "../../protocol/attachments.ts";

/** Pi's `ImageContent`. */
export interface PiImage {
	type: "image";
	data: string;
	mimeType: string;
}

/** An image Orchestrator forwards: what goes to helmd and the reference helmd stores it under. */
export interface AttachedImage {
	input: ImageInput;
	ref: ImageRef;
}

/** Images from Pi's input (base64). Ones that are no image Helm takes are left out. */
export function fromPiImages(images: readonly PiImage[] | undefined): AttachedImage[] {
	const out: AttachedImage[] = [];
	for (const image of images ?? []) {
		if (typeof image?.data !== "string") continue;
		const bytes = Buffer.from(image.data, "base64");
		const ref = imageRefFor(bytes);
		if (!ref) continue;
		out.push({ input: { mimeType: ref.mimeType, data: image.data }, ref });
	}
	return out;
}

/** An image read from a file. `undefined` when it is missing, too large, or no image Helm takes. */
export function readImageFile(path: string, maxBytes: number): AttachedImage | undefined {
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return undefined;
		const bytes = readFileSync(path);
		const ref = imageRefFor(bytes, cleanName(path));
		if (!ref) return undefined;
		const input: ImageInput = { mimeType: ref.mimeType, data: bytes.toString("base64") };
		if (ref.name) input.name = ref.name;
		return { input, ref };
	} catch {
		return undefined;
	}
}

/** Pi names a pasted clipboard image `pi-clipboard-<uuid>.<ext>`: show it as "pasted image". */
function cleanName(path: string): string {
	const name = basename(path);
	return /^pi-clipboard-[0-9a-f-]+\.\w+$/iu.test(name) ? `pasted image.${name.split(".").pop()}` : name;
}

const EXT = "(?:png|jpe?g|gif|webp)";
/**
 * A path token: quoted ('…' or "…"), a `file://` URL, or a bare absolute or `~/` path in which a
 * backslash escapes the next character (terminals escape spaces in dragged paths that way). It
 * ends with an image extension and is followed by whitespace, punctuation or the end.
 */
const PATH_TOKEN = new RegExp(
	"(?<=^|[\\s(\\[])(?:" +
		[
			`'((?:/|~/)[^'\\n]*?\\.${EXT})'`,
			`"((?:/|~/)[^"\\n]*?\\.${EXT})"`,
			`(file://[^\\s'"]+?\\.${EXT})`,
			`((?:/|~/)(?:\\\\.|[^\\s'"\\\\])+?\\.${EXT})`,
		].join("|") +
		`)(?=$|[\\s,;:!?)\\]]|\\.(?:\\s|$))`,
	"giu",
);

/** The path a token stands for (unescaped, `~` expanded, `file://` decoded), or `undefined`. */
function tokenPath(token: string, cwd: string): string | undefined {
	let path = token;
	if (path.startsWith("file://")) {
		try {
			path = fileURLToPath(path);
		} catch {
			return undefined;
		}
	} else path = path.replace(/\\(.)/gu, "$1");
	if (path.startsWith("~/")) path = `${homedir()}${path.slice(1)}`;
	return isAbsolute(path) ? path : resolve(cwd, path);
}

/**
 * Read the image file paths in a message as attachments. Returns the text with each attached path
 * replaced by `[image: name]`, and the images in order. Paths that name no readable image (or
 * one over the limits) stay in the text as they are.
 */
export function extractImagePaths(
	text: string,
	options: { cwd?: string; limits?: AttachmentLimits; already?: number } = {},
): { text: string; images: AttachedImage[] } {
	const limits = options.limits ?? DEFAULT_ATTACHMENT_LIMITS;
	const cwd = options.cwd ?? process.cwd();
	const images: AttachedImage[] = [];
	let total = 0;
	const out = text.replace(PATH_TOKEN, (match: string, ...groups: unknown[]) => {
		const token = groups.slice(0, 4).find((g): g is string => typeof g === "string");
		if (!token) return match;
		if ((options.already ?? 0) + images.length >= limits.maxImages) return match;
		const path = tokenPath(token, cwd);
		if (!path) return match;
		const image = readImageFile(path, limits.maxImageBytes);
		if (!image || total + image.ref.bytes > limits.maxTotalBytes) return match;
		total += image.ref.bytes;
		images.push(image);
		return `[image: ${image.ref.name ?? `image.${IMAGE_EXTENSIONS[image.ref.mimeType]}`}]`;
	});
	return { text: images.length > 0 ? out : text, images };
}

/** The images of an input: its image content, then the image files its text names. */
export function collectImages(
	text: string,
	piImages: readonly PiImage[] | undefined,
	options: { cwd?: string; limits?: AttachmentLimits } = {},
): { text: string; images: AttachedImage[]; fromPaths: AttachedImage[] } {
	const inline = fromPiImages(piImages);
	const extracted = extractImagePaths(text, { ...options, already: inline.length });
	return { text: extracted.text, images: [...inline, ...extracted.images], fromPaths: extracted.images };
}

/** The text without the `[image: name]` markers `extractImagePaths` put in. */
export function stripImageMarkers(text: string): string {
	return text
		.replace(/\[image: [^\]\n]*\]/gu, " ")
		.replace(/[ \t]{2,}/gu, " ")
		.trim();
}

/** Pi image content for attached images (for a `transform` result, so the Orchestrator model sees them). */
export function toPiImages(images: readonly AttachedImage[]): PiImage[] {
	return images.map((i) => ({ type: "image", data: i.input.data, mimeType: i.input.mimeType }));
}

/** Whether a message is a slash command (`/to …`), not a message that starts with a file path. */
export function isSlashCommand(text: string): boolean {
	return /^\/[^\s/]+(?:\s|$)/u.test(text.trim());
}
