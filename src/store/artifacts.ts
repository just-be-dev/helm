/**
 * Published artifacts and the output-file index of an agent (docs/DESIGN.md "Artifacts").
 *
 * - `drive/artifacts/<id>/artifact.json` is the `Artifact` (rewritten on each version), next to
 *   the immutable version files `v<n>.<ext>`.
 * - `outputs.json` (in the agent's directory) lists the files the agent's threads produced,
 *   newest last.
 *
 * helmd is the only writer. Functions take the agent's paths so tests need no daemon.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	ARTIFACT_HTML_CSP,
	ARTIFACT_LIMITS,
	ARTIFACT_TEXT_EXTENSIONS,
	type Artifact,
	type ArtifactKind,
	type ArtifactLinkBase,
	type ArtifactVersion,
	type DecisionBlock,
	isArtifactId,
	isArtifactKind,
	type OutputFile,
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
}

export interface Published {
	artifact: Artifact;
	version: ArtifactVersion;
	/** Absolute path of the new version's file. */
	path: string;
}

const TEXT_MIME: Readonly<Record<Exclude<ArtifactKind, "image">, string>> = {
	markdown: "text/markdown",
	html: "text/html",
	svg: "image/svg+xml",
	mermaid: "text/vnd.mermaid",
};

export function artifactDir(cp: AgentPaths, id: string): string {
	return join(cp.artifacts, id);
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
	if (!isArtifactKind(input.kind)) throw invalidParams(`kind must be one of markdown, html, svg, mermaid, image`);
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
	if (input.kind === "image") {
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
	};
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
	// The version file first: artifact.json never names a file that is not there.
	writeFileAtomic(path, data);
	writeJsonAtomic(artifactJson(cp, id), artifact);
	return { artifact, version, path };
}

function limitThrow(what: string): never {
	throw new HelmError(ErrorCode.LimitReached, what);
}

/** The body of a text version, or undefined for images and missing files. */
export function readArtifactText(cp: AgentPaths, artifact: Artifact, version: ArtifactVersion): string | undefined {
	if (version.kind === "image") return undefined;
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
