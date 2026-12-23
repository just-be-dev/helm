/**
 * Images in Orchestrator (DESIGN.md "Images"). A message reaches Orchestrator with images two ways:
 *
 * - As image content (`InputEvent.images`): RPC prompts, which is how the Helm app sends them
 *   (`dispatch.send { images }`).
 * - As file paths in the text: Pi's terminal UI pastes a clipboard image (ctrl+v) as the path of a
 *   temporary file, and a terminal inserts the path of a file dragged onto it. A path that names an
 *   existing PNG, JPEG, GIF or WebP file is read as an attachment too, and the path stays in the text
 *   as typed. Only paths nobody typed (Pi's clipboard paste, the copies helmd appends to a slash
 *   command) are replaced by `[image: name.png]`.
 *
 * Either way the router forwards the images with the message (`agent.send { images }`); the
 * Orchestrator model sees them when it takes the message itself.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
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

/** Pi names a pasted clipboard image `pi-clipboard-<uuid>.<ext>`. */
const CLIPBOARD_NAME = /^pi-clipboard-[0-9a-f-]+\.\w+$/iu;

/** A pasted clipboard image shows as "pasted image". */
function cleanName(path: string): string {
	const name = basename(path);
	return CLIPBOARD_NAME.test(name) ? `pasted image.${name.split(".").pop()}` : name;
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

export interface PathOptions {
	cwd?: string;
	limits?: AttachmentLimits;
	/** Where helmd stores the images whose paths it appends to a slash command. */
	attachmentsDir?: string;
}

/**
 * Read the image file paths in a message as attachments, each image once. A typed path stays in the
 * text as it is; one nobody typed (a clipboard paste, helmd's stored copy) is replaced by
 * `[image: name]`. Paths that name no readable image (or one over the limits) stay too. `words` is
 * the text without any of the attached paths, to tell a message that is only images.
 */
export function extractImagePaths(
	text: string,
	options: PathOptions & { already?: readonly AttachedImage[] } = {},
): { text: string; words: string; images: AttachedImage[] } {
	const limits = options.limits ?? DEFAULT_ATTACHMENT_LIMITS;
	const cwd = options.cwd ?? process.cwd();
	const already = options.already ?? [];
	const images: AttachedImage[] = [];
	const seen = new Set(already.map((i) => i.ref.id));
	let total = 0;
	let words = "";
	let end = 0;
	const out = text.replace(PATH_TOKEN, (match: string, ...groups: unknown[]) => {
		const token = groups.slice(0, 4).find((g): g is string => typeof g === "string");
		if (!token) return match;
		const path = tokenPath(token, cwd);
		if (!path) return match;
		const image = readImageFile(path, limits.maxImageBytes);
		if (!image) return match;
		if (!seen.has(image.ref.id)) {
			if (already.length + images.length >= limits.maxImages) return match;
			if (total + image.ref.bytes > limits.maxTotalBytes) return match;
			total += image.ref.bytes;
			images.push(image);
			seen.add(image.ref.id);
		}
		const offset = groups[4] as number;
		words += text.slice(end, offset);
		end = offset + match.length;
		if (!CLIPBOARD_NAME.test(basename(path)) && dirname(path) !== options.attachmentsDir) return match;
		return `[image: ${image.ref.name ?? `image.${IMAGE_EXTENSIONS[image.ref.mimeType]}`}]`;
	});
	return { text: out, words: (words + text.slice(end)).trim(), images };
}

/** The images of an input: its image content, then the image files its text names. */
export function collectImages(
	text: string,
	piImages: readonly PiImage[] | undefined,
	options: PathOptions = {},
): { text: string; words: string; images: AttachedImage[]; fromPaths: AttachedImage[] } {
	const inline = fromPiImages(piImages);
	const extracted = extractImagePaths(text, { ...options, already: inline });
	return { ...extracted, images: [...inline, ...extracted.images], fromPaths: extracted.images };
}

/** Pi image content for attached images (for a `transform` result, so the Orchestrator model sees them). */
export function toPiImages(images: readonly AttachedImage[]): PiImage[] {
	return images.map((i) => ({ type: "image", data: i.input.data, mimeType: i.input.mimeType }));
}

/** Whether a message is a slash command (`/to …`), not a message that starts with a file path. */
export function isSlashCommand(text: string): boolean {
	return /^\/[^\s/]+(?:\s|$)/u.test(text.trim());
}
