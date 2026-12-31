/**
 * The local images of markdown artifacts (`![before](before/list.png)`; DESIGN.md "Artifacts").
 *
 * A document is often written in a thread's worktree, which goes after the merge. So publish copies
 * every image the document embeds by relative path into the artifact's directory in the Drive
 * (`images/<content hash>.<ext>`) and records them on the version (`ArtifactVersion.images`).
 * `ImageKeeper` does the same for versions published before that, while their files still exist.
 *
 * Only embedded images: a linked page or folder has no bound on what it needs in turn.
 */

import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
	ARTIFACT_LIMITS,
	type Artifact,
	type ArtifactLinkBase,
	type ArtifactVersion,
} from "../../protocol/artifacts.ts";
import { IMAGE_EXTENSIONS, sniffImage } from "../../protocol/attachments.ts";
import {
	addDocumentImages,
	artifactImagesDir,
	type DocumentImages,
	documentImageName,
	listArtifacts,
	readArtifact,
	readArtifactText,
} from "../../store/artifacts.ts";
import type { AgentPaths } from "../../store/paths.ts";
import { imageProblem } from "../image-check.ts";
import type { Logger } from "../log.ts";
import { documentImageKey, resolveArtifactLink } from "./artifact-links.ts";
import { errorMessage } from "./util.ts";

/** Problems named one by one in a publish result; the rest are counted. */
const MAX_PROBLEMS = 10;
/** Characters of alt text and code-span runs looked through before a scan gives up (hostile input). */
const MAX_ALT = 2000;
const MAX_RUNS = 200;

const FENCE = /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}|~{3,})(.*)$/;
const DEFINITION = /^ {0,3}\[([^\]\n]+)\]:[ \t]*(<[^>\n]*>|\S+)/gm;

const spaces = (s: string): string => s.replace(/[^\n]/g, " ");
const label = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();

/** The text with code fences and code spans blanked out: what they hold is shown, not embedded. */
function withoutCode(markdown: string): string {
	let fence: string | undefined;
	const text = markdown
		.split("\n")
		.map((line) => {
			const m = FENCE.exec(line);
			const marks = m?.[1] ?? "";
			const rest = (m?.[2] ?? "").trim();
			if (fence !== undefined) {
				if (marks[0] === fence[0] && marks.length >= fence.length && rest === "") fence = undefined;
				return spaces(line);
			}
			if (!m || (marks[0] === "`" && rest.includes("`"))) return line;
			fence = marks;
			return spaces(line);
		})
		.join("\n");
	const runs = [...text.matchAll(/`+/g)];
	let out = "";
	let at = 0;
	for (let i = 0; i < runs.length; i++) {
		const open = runs[i] as RegExpExecArray;
		if (text[open.index - 1] === "\\") continue;
		for (let j = i + 1; j < runs.length && j <= i + MAX_RUNS; j++) {
			const close = runs[j] as RegExpExecArray;
			if (close[0].length !== open[0].length) continue;
			const end = close.index + close[0].length;
			const span = text.slice(open.index, end);
			// A code span stays in its paragraph.
			if (/\n[ \t]*\n/.test(span)) break;
			out += text.slice(at, open.index) + spaces(span);
			at = end;
			i = j;
			break;
		}
	}
	return out + text.slice(at);
}

/** The index of the `]` that closes the bracket opened before `from`, or -1. */
function closingBracket(text: string, from: number): number {
	let depth = 1;
	for (let i = from; i < text.length && i < from + MAX_ALT; i++) {
		const c = text[i];
		if (c === "\\") i++;
		else if (c === "[") depth++;
		else if (c === "]" && --depth === 0) return i;
	}
	return -1;
}

/** The destination of an inline link whose `(` is just before `from`. */
function destination(text: string, from: number): string | undefined {
	const rest = text.slice(from, from + 4 * MAX_ALT);
	const m = /^\s*(?:<([^<>\n]*)>|((?:\\.|[^\s\\()]|\((?:\\.|[^\s\\()])*\))+))(?=\s*\)|\s+["'(])/.exec(rest);
	return m?.[1] ?? m?.[2];
}

/** The image sources a markdown text embeds, in order, each once; inline and reference style. */
export function imageSources(markdown: string): string[] {
	if (!markdown.includes("![")) return [];
	const text = withoutCode(markdown);
	const definitions = new Map<string, string>();
	for (const m of text.matchAll(DEFINITION)) {
		const name = label(m[1] as string);
		if (!definitions.has(name)) definitions.set(name, (m[2] as string).replace(/^<|>$/g, ""));
	}
	const out = new Set<string>();
	for (let at = text.indexOf("!["); at >= 0; at = text.indexOf("![", at + 2)) {
		if (text[at - 1] === "\\") continue;
		const close = closingBracket(text, at + 2);
		if (close < 0) continue;
		let src: string | undefined;
		if (text[close + 1] === "(") src = destination(text, close + 2);
		else {
			const alt = text.slice(at + 2, close);
			const ref = /^\[([^\]\n]*)\]/.exec(text.slice(close + 1, close + 1 + MAX_ALT))?.[1];
			src = definitions.get(label(ref || alt));
		}
		if (src) out.add(src.replace(/\\([!-/:-@[-`{-~])/g, "$1").replaceAll("&amp;", "&"));
	}
	return [...out];
}

export interface CollectedImages extends DocumentImages {
	/** Why an image was not kept, a line each, for the publisher. */
	problems: string[];
}

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** An image file's bytes and extension, or why it is not kept. `room`: the bytes left for the document. */
async function readImage(path: string, room: number): Promise<{ bytes: Uint8Array; ext: string } | string> {
	const stat = statSync(path);
	if (!stat.isFile()) return "it is not a file";
	const tooLarge = (size: number, svg: boolean): string | undefined => {
		const max = svg ? ARTIFACT_LIMITS.maxTextBytes : ARTIFACT_LIMITS.maxImageBytes;
		if (size > max) return `it is ${mb(size)}; at most ${mb(max)}`;
		if (size > room) return `the document's images are over ${mb(ARTIFACT_LIMITS.maxDocumentImageBytes)} together`;
		return undefined;
	};
	const svg = extname(path).toLowerCase() === ".svg";
	const large = tooLarge(stat.size, svg);
	if (large) return large;
	const bytes = readFileSync(path);
	const grown = tooLarge(bytes.length, svg);
	if (grown) return grown;
	if (svg) return /<svg[\s>]/i.test(bytes.toString("utf8")) ? { bytes, ext: "svg" } : "it has no <svg> element";
	const problem = await imageProblem(bytes);
	const sniffed = sniffImage(bytes);
	if (problem || !sniffed) return `the app cannot show it: ${problem}`;
	return { bytes, ext: IMAGE_EXTENSIONS[sniffed.mimeType] };
}

/**
 * Read the local images `markdown` embeds, found from `base` under the rules of every relative link
 * (`resolveArtifactLink`). Images a version `has` already are left out and count for the limits.
 */
export async function collectImages(
	markdown: string,
	base: ArtifactLinkBase,
	has: { refs: Readonly<Record<string, string>>; bytes: number } = { refs: {}, bytes: 0 },
): Promise<CollectedImages> {
	const refs: Record<string, string> = {};
	const files = new Map<string, Uint8Array>();
	const problems: string[] = [];
	const searched = new Map<string, string[]>();
	let count = Object.keys(has.refs).length;
	let room = ARTIFACT_LIMITS.maxDocumentImageBytes - has.bytes;
	let over = 0;
	for (const src of imageSources(markdown)) {
		// helm://artifact, https:, data:, …: not a file next to the document.
		if (/^[a-z][a-z0-9+.-]*:/i.test(src)) continue;
		try {
			const key = documentImageKey(src);
			if (Object.hasOwn(has.refs, key) || Object.hasOwn(refs, key)) continue;
			if (count >= ARTIFACT_LIMITS.maxDocumentImages) {
				over++;
				continue;
			}
			// One image a turn: a document full of large or missing ones must not hold up helmd.
			await nextTurn();
			const image = await readImage(resolveArtifactLink(base, src, searched).path, room);
			if (typeof image === "string") {
				problems.push(`image not kept: ${src}: ${image}`);
				continue;
			}
			const name = documentImageName(image.bytes, image.ext);
			if (!files.has(name)) room -= image.bytes.length;
			files.set(name, image.bytes);
			refs[key] = name;
			count++;
		} catch (error) {
			problems.push(`image not kept: ${src}: ${errorMessage(error)}`);
		}
	}
	if (problems.length > MAX_PROBLEMS) {
		const more = problems.length - MAX_PROBLEMS;
		problems.splice(MAX_PROBLEMS, more, `${more} more images not kept`);
	}
	if (over > 0) problems.push(`${over} images not kept: a document keeps at most ${ARTIFACT_LIMITS.maxDocumentImages}`);
	return { refs, files, problems };
}

export interface ImageKeeperOptions {
	paths: (agentId: string) => AgentPaths;
	/** Whether this machine may write the agent's Drive (another one may hold it). */
	actsHere: (agentId: string) => boolean;
	baseOf: (agentId: string, version: ArtifactVersion) => ArtifactLinkBase | undefined;
	log: Pick<Logger, "info" | "warn">;
}

/**
 * Copies the images of versions already published, one document at a time in the background: every
 * document of an agent when helmd starts, one when it is opened. Repeating it is safe and cheap: an
 * image kept is not read again, one that is gone costs a lookup, and nothing is written when
 * nothing new was found.
 */
export class ImageKeeper {
	private readonly options: ImageKeeperOptions;
	private readonly queued = new Set<string>();
	private tail: Promise<void> = Promise.resolve();
	private disposed = false;

	constructor(options: ImageKeeperOptions) {
		this.options = options;
	}

	/** Queue one artifact, or all of the agent's. */
	want(agentId: string, id?: string): void {
		const key = `${agentId}/${id ?? ""}`;
		if (this.disposed || this.queued.has(key)) return;
		this.queued.add(key);
		this.tail = this.tail.then(async () => {
			this.queued.delete(key);
			try {
				const cp = this.options.paths(agentId);
				const one = id === undefined ? undefined : readArtifact(cp, id);
				for (const a of id === undefined ? listArtifacts(cp) : one ? [one] : []) await this.keep(agentId, cp, a);
			} catch (error) {
				this.options.log.warn(`could not keep the images of ${key}: ${errorMessage(error)}`);
			}
		});
	}

	dispose(): void {
		this.disposed = true;
	}

	private async keep(agentId: string, cp: AgentPaths, artifact: Artifact): Promise<void> {
		for (const version of artifact.versions) {
			if (version.kind !== "markdown") continue;
			await nextTurn();
			if (this.disposed || !this.options.actsHere(agentId)) return;
			const base = this.options.baseOf(agentId, version);
			const text = base && readArtifactText(cp, artifact, version);
			if (!base || !text) continue;
			const refs = version.images ?? {};
			const dir = artifactImagesDir(cp, artifact.id);
			let bytes = 0;
			for (const name of new Set(Object.values(refs)))
				bytes += statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
			const found = await collectImages(text, base, { refs, bytes });
			const count = Object.keys(found.refs).length;
			// Asked again: the agent may have moved, or helmd stopped, while the files were read.
			if (count === 0 || this.disposed || !this.options.actsHere(agentId)) continue;
			addDocumentImages(cp, artifact.id, version.version, found);
			this.options.log.info(`kept ${count} images of artifact ${artifact.id} v${version.version}`);
		}
	}
}
