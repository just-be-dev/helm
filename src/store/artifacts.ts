/**
 * Published artifacts and the output-file index of an agent (docs/DESIGN.md "Artifacts").
 *
 * - `drive/artifacts/<id>/artifact.json` is the `Artifact` (rewritten on each version), next to
 *   the immutable version files `v<n>.<ext>` and `images/<content hash>.<ext>`, the copies of the
 *   local images its markdown versions embed.
 * - `outputs.json` (in the agent's directory) lists the files the agent's threads produced,
 *   newest last.
 *
 * helmd is the only writer. Functions take the agent's paths so tests need no daemon.
 */

import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import {
	ARTIFACT_HTML_CSP,
	ARTIFACT_LIMITS,
	ARTIFACT_TEXT_EXTENSIONS,
	type Artifact,
	type ArtifactKind,
	type ArtifactLinkBase,
	type ArtifactTextKind,
	type ArtifactVersion,
	type ArtifactVideoInfo,
	type DecisionBlock,
	isArtifactId,
	isArtifactKind,
	isArtifactTextKind,
	type OutputFile,
	type VideoScene,
	type VideoSegment,
} from "../protocol/artifacts.ts";
import { IMAGE_EXTENSIONS, sniffImage } from "../protocol/attachments.ts";
import { ErrorCode, HelmError, invalidParams } from "../protocol/errors.ts";
import { parseDecisionBlocks } from "./decision-blocks.ts";
import { readJson, writeFileAtomic, writeJsonAtomic } from "./fs.ts";
import type { AgentPaths } from "./paths.ts";
import { slugify } from "./store.ts";

export interface PublishInput {
	agentId: string;
	threadId: string;
	id?: string;
	title: string;
	kind: ArtifactKind;
	/** Text kinds: the body. */
	text?: string;
	/** Images (or a text file read as bytes). */
	bytes?: Uint8Array;
	note?: string;
	/** false: open `::decision` blocks add no needs-you item (kept on the version). */
	decisionsNeedYou?: boolean;
	/** Markdown: where the document's relative links point (kept on the version). */
	linkBase?: ArtifactLinkBase;
	/** Markdown: the local images the document embeds, to keep with it. */
	images?: DocumentImages;
	/** Videos: the mp4 to copy (never read into memory) and what helmd found about it. */
	video?: VideoInput;
}

/** Images to store with a markdown version (`src/daemon/supervisor/artifact-images.ts` reads them). */
export interface DocumentImages {
	/** The version's `images`: normalised relative path → file name. */
	refs: Record<string, string>;
	/** File name → bytes. */
	files: Map<string, Uint8Array>;
}

export interface VideoInput {
	/** Absolute path of the mp4. */
	source: string;
	/** The size cap (config `artifacts.maxVideoBytes`). */
	maxBytes: number;
	/** ffprobe's facts (empty without ffprobe). */
	info?: ArtifactVideoInfo;
	/** A poster image to copy next to the version. */
	poster?: string;
	/** The scenes of a valid manifest. */
	scenes?: VideoScene[];
	/** A checked transcript (the manifest's, or a WebVTT/SRT file's), by start time. */
	transcript?: VideoSegment[];
}

export interface Published {
	artifact: Artifact;
	version: ArtifactVersion;
	/** Absolute path of the new version's file. */
	path: string;
}

const TEXT_MIME: Readonly<Record<ArtifactTextKind, string>> = {
	markdown: "text/markdown",
	html: "text/html",
	svg: "image/svg+xml",
	mermaid: "text/vnd.mermaid",
};

export function artifactDir(cp: AgentPaths, id: string): string {
	return join(cp.artifacts, id);
}

/** Where an artifact keeps the images its documents embed. */
export function artifactImagesDir(cp: AgentPaths, id: string): string {
	return join(artifactDir(cp, id), "images");
}

/** A stored image's file name: by content, so versions that show the same picture share one file. */
export function documentImageName(bytes: Uint8Array, ext: string): string {
	return `${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.${ext}`;
}

/** A file name `documentImageName` gives (artifact.json may come from another machine). */
export function isDocumentImageName(name: string): boolean {
	return /^[0-9a-f]{16}\.(?:png|jpg|gif|webp|svg)$/.test(name);
}

function storeImageFiles(cp: AgentPaths, id: string, images: DocumentImages): void {
	for (const [name, bytes] of images.files) {
		const path = join(artifactImagesDir(cp, id), name);
		if (statSync(path, { throwIfNoEntry: false })?.size !== bytes.length) writeFileAtomic(path, bytes);
	}
}

/**
 * Add image copies to a version already published. Reads artifact.json again and writes it in one
 * go, so a publish meanwhile is kept; images the version already has stay as they are.
 */
export function addDocumentImages(cp: AgentPaths, id: string, version: number, images: DocumentImages): void {
	const artifact = readArtifact(cp, id);
	const v = artifact?.versions.find((x) => x.version === version);
	if (!artifact || !v || Object.keys(images.refs).length === 0) return;
	storeImageFiles(cp, id, images);
	v.images = { ...images.refs, ...v.images };
	writeJsonAtomic(artifactJson(cp, id), artifact);
}

function artifactJson(cp: AgentPaths, id: string): string {
	return join(artifactDir(cp, id), "artifact.json");
}

/** The artifact, or undefined (also for an id that is not a valid artifact id). */
export function readArtifact(cp: AgentPaths, id: string): Artifact | undefined {
	if (!isArtifactId(id)) return undefined;
	try {
		return readJson<Artifact>(artifactJson(cp, id));
	} catch {
		return undefined;
	}
}

/** Every artifact of the agent, newest change first. */
export function listArtifacts(cp: AgentPaths): Artifact[] {
	let names: string[];
	try {
		names = readdirSync(cp.artifacts);
	} catch {
		return [];
	}
	const out: Artifact[] = [];
	for (const name of names) {
		const a = readArtifact(cp, name);
		if (a) out.push(a);
	}
	return out.sort((a, b) =>
		a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id.localeCompare(b.id),
	);
}

/** Absolute path of a version's file. */
export function artifactVersionPath(cp: AgentPaths, artifact: Artifact, version: ArtifactVersion): string {
	return join(artifactDir(cp, artifact.id), version.file);
}

/**
 * Where an HTML version's rendered preview goes, next to the version file: `v2.preview.png`, and
 * `v2.preview.failed` (empty) when rendering failed, so helmd does not try again.
 */
export function artifactPreviewPaths(versionPath: string): { png: string; failed: string } {
	const base = versionPath.replace(/\.[^./]+$/, "");
	return { png: `${base}.preview.png`, failed: `${base}.preview.failed` };
}

/** Preview state of one version: "ready" (with its path), "failed", or "missing". */
export function artifactPreviewState(
	cp: AgentPaths,
	artifact: Artifact,
	version: ArtifactVersion,
): { state: "ready"; path: string } | { state: "failed" | "missing" } {
	const paths = artifactPreviewPaths(artifactVersionPath(cp, artifact, version));
	if (existsSync(paths.png)) return { state: "ready", path: paths.png };
	return { state: existsSync(paths.failed) ? "failed" : "missing" };
}

/**
 * The artifact for a reply: each HTML version with its `preview` or `previewFailed`. Without a
 * renderer (`canRender` false) a missing preview counts as failed: none is coming.
 */
export function withPreviews(cp: AgentPaths, artifact: Artifact, canRender: boolean): Artifact {
	if (!artifact.versions.some((v) => v.kind === "html")) return artifact;
	return { ...artifact, versions: artifact.versions.map((v) => withPreview(cp, artifact, v, canRender)) };
}

export function withPreview(
	cp: AgentPaths,
	artifact: Artifact,
	version: ArtifactVersion,
	canRender: boolean,
): ArtifactVersion {
	if (version.kind !== "html") return version;
	const p = artifactPreviewState(cp, artifact, version);
	if (p.state === "ready") return { ...version, preview: p.path };
	return p.state === "failed" || !canRender ? { ...version, previewFailed: true } : version;
}

/** A new artifact id from the title: `design-notes`, then `design-notes-2`, … */
export function allocateArtifactId(cp: AgentPaths, title: string): string {
	const base = slugify(title, 48);
	for (let n = 1; ; n++) {
		const id = n === 1 ? base : `${base}-${n}`;
		if (!existsSync(artifactDir(cp, id))) return id;
	}
}

/**
 * Put the network-closing CSP first in an HTML page: after a leading doctype (so the page keeps
 * standards mode), else at the very start. A `<meta>` CSP only governs what follows it, and every
 * policy on a page applies, so the page's own policies can only narrow it.
 */
export function withArtifactCsp(html: string): string {
	const meta = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP}">`;
	const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
	if (doctype) return `${doctype[0]}\n${meta}\n${html.slice(doctype[0].length).replace(/^\n/, "")}`;
	return `${meta}\n${html}`;
}

function cleanTitle(title: unknown): string {
	if (typeof title !== "string" || title.trim().length === 0) throw invalidParams("title is required");
	return title.replace(/\s+/g, " ").trim().slice(0, ARTIFACT_LIMITS.maxTitleChars);
}

/** Store a new version (a new artifact when `id` is absent or names none yet). */
export function publishArtifact(cp: AgentPaths, input: PublishInput, now = new Date()): Published {
	const title = cleanTitle(input.title);
	if (!isArtifactKind(input.kind))
		throw invalidParams(`kind must be one of markdown, html, svg, mermaid, image, video`);
	if (input.id !== undefined && !isArtifactId(input.id)) {
		throw invalidParams(
			"id must be lowercase letters, digits and hyphens (at most 64), starting with a letter or digit",
		);
	}
	const note =
		typeof input.note === "string" && input.note.trim()
			? input.note.trim().slice(0, ARTIFACT_LIMITS.maxNoteChars)
			: undefined;

	let data: string | Uint8Array;
	let ext: string;
	let mimeType: string;
	let bytes: number;
	let decisions: DecisionBlock[] = [];
	let video: { info: ArtifactVideoInfo; source: string; poster?: { from: string; ext: string } } | undefined;
	if (input.kind === "video") {
		const v = input.video;
		if (!v) throw invalidParams("a video artifact needs a file (path, an mp4)");
		const checked = checkVideo(v);
		bytes = checked.bytes;
		data = "";
		mimeType = "video/mp4";
		ext = "mp4";
		const info: ArtifactVideoInfo = { ...(v.info ?? {}) };
		if (v.scenes && v.scenes.length > 0) info.scenes = v.scenes;
		if (v.transcript && v.transcript.length > 0) info.transcript = checkSegments(v.transcript, v.scenes ?? []);
		video = { info, source: v.source, ...(checked.poster ? { poster: checked.poster } : {}) };
	} else if (input.kind === "image") {
		const raw = input.bytes;
		if (!raw || raw.length === 0) throw invalidParams("an image artifact needs a file (path)");
		if (raw.length > ARTIFACT_LIMITS.maxImageBytes)
			limitThrow(`image is ${raw.length} bytes; at most ${ARTIFACT_LIMITS.maxImageBytes}`);
		const sniffed = sniffImage(raw);
		if (!sniffed) throw invalidParams("not a PNG, JPEG, GIF or WebP image (for SVG use kind svg)");
		data = raw;
		mimeType = sniffed.mimeType;
		ext = IMAGE_EXTENSIONS[sniffed.mimeType];
		bytes = raw.length;
	} else {
		if (!isArtifactTextKind(input.kind)) throw invalidParams(`kind ${input.kind} needs a file`);
		let text = input.text ?? (input.bytes ? Buffer.from(input.bytes).toString("utf8") : undefined);
		if (text === undefined || text.trim().length === 0) throw invalidParams("body (or path) is required");
		if (input.kind === "svg" && !/<svg[\s>]/i.test(text))
			throw invalidParams("an svg artifact must contain an <svg> element");
		if (input.kind === "html") text = withArtifactCsp(text);
		bytes = Buffer.byteLength(text, "utf8");
		if (bytes > ARTIFACT_LIMITS.maxTextBytes)
			limitThrow(`body is ${bytes} bytes; at most ${ARTIFACT_LIMITS.maxTextBytes}`);
		if (input.kind === "markdown") {
			const parsed = parseDecisionBlocks(text);
			if (parsed.errors.length > 0)
				throw invalidParams(
					`the ::decision blocks have errors (fix them and publish again):\n${parsed.errors.map((e) => `- ${e}`).join("\n")}`,
				);
			decisions = parsed.blocks;
		}
		data = text;
		mimeType = TEXT_MIME[input.kind];
		ext = ARTIFACT_TEXT_EXTENSIONS[input.kind];
	}

	const id = input.id ?? allocateArtifactId(cp, title);
	const existing = readArtifact(cp, id);
	if (existing && existing.agentId !== input.agentId) throw invalidParams(`artifact ${id} belongs to another agent`);
	const number = (existing?.version ?? 0) + 1;
	if (number > ARTIFACT_LIMITS.maxVersions)
		limitThrow(`artifact ${id} has ${ARTIFACT_LIMITS.maxVersions} versions; publish a new one`);
	const time = now.toISOString();
	const version: ArtifactVersion = {
		version: number,
		threadId: input.threadId,
		title,
		kind: input.kind,
		file: `v${number}.${ext}`,
		bytes,
		mimeType,
		createdAt: time,
		...(note ? { note } : {}),
		...(decisions.length > 0 ? { decisions } : {}),
		...(decisions.length > 0 && input.decisionsNeedYou === false ? { decisionsNeedYou: false } : {}),
		...(input.kind === "markdown" && input.linkBase ? { linkBase: input.linkBase } : {}),
		...(input.kind === "markdown" && input.images && Object.keys(input.images.refs).length > 0
			? { images: input.images.refs }
			: {}),
	};
	if (video) {
		if (video.poster) video.info.poster = `v${number}.poster.${video.poster.ext}`;
		if (video.info.scenes || video.info.transcript) video.info.manifest = `v${number}.scenes.json`;
		version.video = video.info;
	}
	const artifact: Artifact = {
		id,
		agentId: input.agentId,
		threadId: existing?.threadId ?? input.threadId,
		title,
		kind: input.kind,
		version: number,
		createdAt: existing?.createdAt ?? time,
		updatedAt: time,
		versions: [...(existing?.versions ?? []), version],
	};
	const path = join(artifactDir(cp, id), version.file);
	// The files first: artifact.json never names a file that is not there.
	if (version.images && input.images) storeImageFiles(cp, id, input.images);
	if (video) {
		const dir = artifactDir(cp, id);
		copyAtomic(video.source, path);
		if (video.poster && video.info.poster) copyAtomic(video.poster.from, join(dir, video.info.poster));
		if (video.info.manifest)
			writeJsonAtomic(join(dir, video.info.manifest), {
				scenes: video.info.scenes ?? [],
				...(video.info.transcript ? { transcript: video.info.transcript } : {}),
			});
	} else writeFileAtomic(path, data);
	writeJsonAtomic(artifactJson(cp, id), artifact);
	return { artifact, version, path };
}

/**
 * A video's transcript as the version keeps it: at most `maxSegments`, each with seconds
 * 0 <= start <= end, text of at most `maxSegmentChars`, and a scene of the manifest when it names
 * one; sorted by start. helmd checked the publisher's file already (`checkTranscript`): this
 * refuses what no publish should store.
 */
export function checkSegments(list: readonly VideoSegment[], scenes: readonly VideoScene[]): VideoSegment[] {
	const L = ARTIFACT_LIMITS;
	if (list.length > L.maxSegments) throw invalidParams(`a transcript has at most ${L.maxSegments} segments`);
	const ids = new Set(scenes.map((s) => s.id));
	list.forEach((s, i) => {
		if (!(s.start >= 0) || !(s.end >= s.start) || !Number.isFinite(s.end))
			throw invalidParams(`transcript[${i}]: start and end must be seconds with 0 <= start <= end`);
		if (typeof s.text !== "string" || !s.text.trim() || s.text.length > L.maxSegmentChars)
			throw invalidParams(`transcript[${i}].text must be 1 to ${L.maxSegmentChars} characters`);
		if (s.scene !== undefined && !ids.has(s.scene)) throw invalidParams(`transcript[${i}].scene is not a scene`);
	});
	return [...list].sort((a, b) => a.start - b.start);
}

/** Size cap, mp4 header and poster checks of a video, before anything is written. */
function checkVideo(v: VideoInput): { bytes: number; poster?: { from: string; ext: string } } {
	let size: number;
	try {
		size = statSync(v.source).size;
	} catch {
		throw invalidParams(`cannot read ${v.source}`);
	}
	if (size === 0) throw invalidParams("the video file is empty");
	if (size > v.maxBytes)
		limitThrow(
			`video is ${size} bytes (${mib(size)}); at most ${v.maxBytes} (${mib(v.maxBytes)}, config artifacts.maxVideoBytes). Re-encode it smaller (lower bitrate or resolution) or raise the limit`,
		);
	if (!looksLikeMp4File(v.source)) throw invalidParams("not an mp4 file (no ftyp box); render or remux to .mp4");
	if (!v.poster) return { bytes: size };
	let head: Uint8Array;
	try {
		if (statSync(v.poster).size > ARTIFACT_LIMITS.maxPosterBytes)
			limitThrow(`poster is larger than ${ARTIFACT_LIMITS.maxPosterBytes} bytes`);
		head = readFileSync(v.poster);
	} catch (error) {
		if (error instanceof HelmError) throw error;
		throw invalidParams(`cannot read poster ${v.poster}`);
	}
	const sniffed = sniffImage(head);
	if (!sniffed) throw invalidParams("poster is not a PNG, JPEG, GIF or WebP image");
	return { bytes: size, poster: { from: v.poster, ext: IMAGE_EXTENSIONS[sniffed.mimeType] } };
}

function mib(n: number): string {
	return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

function looksLikeMp4File(path: string): boolean {
	const fd = openSync(path, "r");
	try {
		const head = Buffer.alloc(12);
		const n = readSync(fd, head, 0, 12, 0);
		return n === 12 && head.subarray(4, 8).toString("latin1") === "ftyp";
	} finally {
		closeSync(fd);
	}
}

/** Copy a (possibly large) file into place via a temp name, so a reader never sees half of it. */
function copyAtomic(from: string, to: string): void {
	mkdirSync(join(to, ".."), { recursive: true });
	const tmp = `${to}.${process.pid}.tmp`;
	try {
		copyFileSync(from, tmp);
		renameSync(tmp, to);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

function limitThrow(what: string): never {
	throw new HelmError(ErrorCode.LimitReached, what);
}

/** The body of a text version, or undefined for images and missing files. */
export function readArtifactText(cp: AgentPaths, artifact: Artifact, version: ArtifactVersion): string | undefined {
	if (!isArtifactTextKind(version.kind)) return undefined;
	try {
		return readFileSync(artifactVersionPath(cp, artifact, version), "utf8");
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------- output files

export function readOutputs(cp: AgentPaths): OutputFile[] {
	try {
		const list = readJson<OutputFile[]>(cp.outputsJson);
		return Array.isArray(list)
			? list.filter((f) => f && typeof f.path === "string" && typeof f.threadId === "string")
			: [];
	} catch {
		return [];
	}
}

/**
 * Add an entry (newest last). The same path, or the same artifact, moves to the end instead of
 * repeating; the oldest entries beyond the limit drop.
 */
export function addOutput(cp: AgentPaths, file: OutputFile): OutputFile {
	const clean: OutputFile = { ...file };
	delete clean.bytes;
	delete clean.missing;
	const list = readOutputs(cp).filter(
		(f) => f.path !== clean.path && !(clean.artifactId && f.kind === "artifact" && f.artifactId === clean.artifactId),
	);
	list.push(clean);
	writeJsonAtomic(cp.outputsJson, list.slice(-ARTIFACT_LIMITS.maxOutputs));
	return clean;
}

/**
 * Reports in `drive/reports/` that the index does not list (written before it existed): the
 * thread id is in each report's header.
 */
export function legacyReports(cp: AgentPaths, known: ReadonlySet<string>): OutputFile[] {
	let names: string[];
	try {
		names = readdirSync(cp.reports);
	} catch {
		return [];
	}
	const out: OutputFile[] = [];
	for (const name of names) {
		if (!name.endsWith(".md")) continue;
		const path = join(cp.reports, name);
		if (known.has(path)) continue;
		let head: string;
		let time: string;
		try {
			const st = statSync(path);
			if (!st.isFile()) continue;
			time = st.mtime.toISOString();
			head = readFileSync(path, "utf8").slice(0, 600);
		} catch {
			continue;
		}
		const threadId = /^Thread: `([^`]+)`/m.exec(head)?.[1];
		if (!threadId) continue;
		const title = /^# (.+)$/m.exec(head)?.[1]?.trim();
		const stamped = /^Time: (\S+)/m.exec(head)?.[1];
		out.push({ path, threadId, kind: "report", ...(title ? { title } : {}), time: stamped ?? time });
	}
	return out;
}

/** The size of each file now, or `missing`. */
export function withFileState(files: OutputFile[]): OutputFile[] {
	return files.map((f) => {
		try {
			const st = statSync(f.path);
			return { ...f, bytes: st.size };
		} catch {
			return { ...f, missing: true };
		}
	});
}
