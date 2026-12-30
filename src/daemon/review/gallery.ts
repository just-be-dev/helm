/**
 * Before/after images in a guide: `:::gallery side-by-side` blocks in the overview or a group's
 * why. Each item is a Markdown image whose alt text is its caption and whose title is the one
 * sentence on what to look at:
 *
 * ```md
 * :::gallery side-by-side [The group page]
 * ![Before: the why is text only](before/review-group-dark.png "No pictures under the why")
 * ![After: the gallery under the why](after/review-group-dark.png "Both shots in one row; a click enlarges one")
 * :::
 * ```
 *
 * A `src` is a path relative to the worktree's `.review-assets/` (where `mise run review:capture`
 * writes), else to the worktree; `none` is a side with no image (a scene new on the branch has no
 * before). At submit helmd checks every block (layout, captions, what to look at, files that exist
 * and are images under the size limit) and copies each image into the version's `assets/` dir,
 * named by its content hash, so the guide keeps its pictures after the worktree goes.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, normalize, sep } from "node:path";
import { REVIEW_ASSET_DIR, REVIEW_GALLERY_LIMITS, REVIEW_GALLERY_NONE } from "../../protocol/review.ts";
import { writeFileAtomic } from "../../store/fs.ts";
import { imageProblem } from "../image-check.ts";

export interface GalleryItem {
	caption: string;
	src: string;
	/** The one sentence on what to look at (the image's title). */
	look: string;
}

export interface Gallery {
	/** 1-based line of the `:::gallery` line in its text. */
	line: number;
	layout: string;
	title?: string;
	items: GalleryItem[];
}

const OPEN = /^ {0,3}:::\s*gallery\b(.*)$/;
const CLOSE = /^ {0,3}:::\s*$/;
const FENCE = /^ {0,3}(```|~~~)/;
const ITEM = /^\s*!\[([^\]]*)\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+"([^"]*)")?\s*\)\s*$/;
export const GALLERY_LAYOUTS = ["side-by-side"] as const;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/** The gallery blocks of `md` and what is wrong with their syntax. */
export function parseGalleries(md: string): { galleries: Gallery[]; errors: string[] } {
	const galleries: Gallery[] = [];
	const errors: string[] = [];
	let fence: string | undefined;
	let open: Gallery | undefined;
	md.split(/\r?\n/).forEach((line, i) => {
		const n = i + 1;
		if (open) {
			if (CLOSE.test(line)) {
				galleries.push(open);
				open = undefined;
				return;
			}
			if (line.trim() === "") return;
			const m = ITEM.exec(line);
			if (!m) {
				errors.push(`line ${n}: in a gallery, write each image as ![caption](src "what to look at")`);
				return;
			}
			const src = (m[2] ?? "").replace(/^<|>$/g, "").trim();
			open.items.push({ caption: (m[1] ?? "").trim(), src, look: (m[3] ?? "").trim() });
			return;
		}
		const f = FENCE.exec(line);
		if (f) {
			const marker = f[1] ?? "";
			if (fence === undefined) fence = marker;
			else if (line.trim().startsWith(fence) && line.trim().replace(/^[`~]+/, "") === "") fence = undefined;
			return;
		}
		if (fence !== undefined) return;
		const o = OPEN.exec(line);
		if (!o) return;
		const rest = (o[1] ?? "").trim();
		const t = /^(\S*)\s*(?:\[(.*)\])?\s*$/.exec(rest);
		const layout = t?.[1] || "side-by-side";
		const title = t?.[2]?.trim();
		open = { line: n, layout, items: [], ...(title ? { title } : {}) };
		if (!t) errors.push(`line ${n}: write ":::gallery side-by-side [optional title]"`);
		else if (!(GALLERY_LAYOUTS as readonly string[]).includes(layout)) {
			errors.push(`line ${n}: gallery layout "${layout}" must be ${GALLERY_LAYOUTS.join(", ")}`);
		}
	});
	if (open) errors.push(`line ${(open as Gallery).line}: the gallery is not closed (end it with a ":::" line)`);
	return { galleries, errors };
}

/** The caption of the picture `src` in the galleries of `md`; undefined when none shows it. */
export function galleryCaption(md: string, src: string): string | undefined {
	return parseGalleries(md)
		.galleries.flatMap((g) => g.items)
		.find((i) => i.src === src)?.caption;
}

export interface GalleryCheck {
	errors: string[];
	/** Each image src (not `none`) → its file in the worktree. */
	files: Map<string, string>;
}

/** Where `src` resolves in `worktree`, or why it does not. */
export function resolveAsset(worktree: string, src: string): { path: string } | { error: string } {
	if (/^[a-z][a-z0-9+.-]*:/i.test(src) || isAbsolute(src)) {
		return { error: `"${src}" must be a path relative to ${REVIEW_ASSET_DIR}/ or the worktree` };
	}
	const rel = normalize(src);
	if (rel === ".." || rel.startsWith(`..${sep}`)) return { error: `"${src}" leaves the worktree` };
	if (!IMAGE_EXTS.has(extname(rel).toLowerCase())) {
		return { error: `"${src}" is not an image (${[...IMAGE_EXTS].join(", ")})` };
	}
	for (const path of [join(worktree, REVIEW_ASSET_DIR, rel), join(worktree, rel)]) {
		let size: number;
		try {
			const st = statSync(path);
			if (!st.isFile()) continue;
			size = st.size;
		} catch {
			continue;
		}
		if (size > REVIEW_GALLERY_LIMITS.bytes) {
			return {
				error: `"${src}" is ${(size / 1024 / 1024).toFixed(1)} MB, at most ${REVIEW_GALLERY_LIMITS.bytes / 1024 / 1024} MB`,
			};
		}
		return { path };
	}
	return {
		error: `"${src}" not found in ${REVIEW_ASSET_DIR}/ or the worktree (capture it with mise run review:capture, or write ${REVIEW_GALLERY_NONE} for a missing side)`,
	};
}

/** Why the app cannot show the image file `src` resolved to, if it cannot. */
async function fileProblem(src: string, path: string): Promise<string | undefined> {
	const problem = await imageProblem(readFileSync(path));
	return problem && `the app cannot show "${src}": ${problem}`;
}

/** Check every gallery in `texts` (`where` names each, e.g. `overview`, `groups[0].why`). */
export async function checkGalleries(
	texts: { where: string; text: string }[],
	worktree: string,
): Promise<GalleryCheck> {
	const errors: string[] = [];
	const files = new Map<string, string>();
	for (const { where, text } of texts) {
		const parsed = parseGalleries(text);
		for (const e of parsed.errors) errors.push(`${where}: ${e}`);
		for (const g of parsed.galleries) {
			const at = `${where}: gallery at line ${g.line}`;
			if (g.items.length === 0) errors.push(`${at}: has no images`);
			if (g.items.length > REVIEW_GALLERY_LIMITS.items) {
				errors.push(`${at}: ${g.items.length} images, at most ${REVIEW_GALLERY_LIMITS.items}`);
			}
			for (const [i, item] of g.items.entries()) {
				const it = `${at}, image ${i + 1}`;
				if (item.caption === "") errors.push(`${it}: needs a caption (the alt text, e.g. "Before: …")`);
				if (item.look === "") {
					errors.push(`${it}: needs one sentence on what to look at, as its title: ![caption](src "what to look at")`);
				}
				if (item.src === REVIEW_GALLERY_NONE || files.has(item.src)) continue;
				const r = resolveAsset(worktree, item.src);
				const problem = "error" in r ? r.error : await fileProblem(item.src, r.path);
				if (problem) errors.push(`${it}: ${problem}`);
				else if ("path" in r) files.set(item.src, r.path);
			}
		}
	}
	if (files.size > REVIEW_GALLERY_LIMITS.images) {
		errors.push(`galleries: ${files.size} images, at most ${REVIEW_GALLERY_LIMITS.images} in a guide`);
	}
	return { errors, files };
}

/** Copy the images into `dir` (named by content hash); returns src → file name. */
export function storeAssets(dir: string, files: Map<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [src, path] of files) {
		const bytes = readFileSync(path);
		const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}${extname(path).toLowerCase()}`;
		writeFileAtomic(join(dir, name), bytes);
		out[src] = name;
	}
	return out;
}
