/**
 * Video artifacts (docs/DESIGN.md "Artifacts", Video): what helmd learns about an mp4 at publish
 * with ffprobe, the poster it makes with ffmpeg, and the scene manifest check. Both tools are
 * optional: without them a video publishes with fewer facts and no poster, plus a warning.
 */

import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import {
	ARTIFACT_LIMITS,
	type ArtifactVideoInfo,
	VIDEO_SEGMENT_KINDS,
	type VideoScene,
	type VideoSegment,
	type VideoSegmentKind,
} from "../../protocol/artifacts.ts";

export interface VideoTools {
	/** Command names or paths; `null` turns the tool off. */
	ffprobe: string | null;
	ffmpeg: string | null;
	/** Per call. Default 30 s. */
	timeoutMs?: number;
}

export const DEFAULT_VIDEO_TOOLS: VideoTools = { ffprobe: "ffprobe", ffmpeg: "ffmpeg" };

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
			if (error) reject(error);
			else resolve(stdout);
		});
	});
}

/** `30000/1001` → 29.97 (rounded to 3 places); undefined for 0/0 and junk. */
export function parseRate(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const [n, d = "1"] = value.split("/");
	const fps = Number(n) / Number(d);
	return Number.isFinite(fps) && fps > 0 ? Math.round(fps * 1000) / 1000 : undefined;
}

/** The facts of ffprobe's `-show_format -show_streams` JSON output. */
export function parseProbe(
	json: string,
): Pick<ArtifactVideoInfo, "durationSeconds" | "fps" | "width" | "height" | "codec"> {
	const data = JSON.parse(json) as {
		format?: { duration?: string };
		streams?: Array<{
			codec_type?: string;
			codec_name?: string;
			width?: number;
			height?: number;
			avg_frame_rate?: string;
			r_frame_rate?: string;
			duration?: string;
		}>;
	};
	const stream = data.streams?.find((s) => s.codec_type === "video");
	const out: ArtifactVideoInfo = {};
	const duration = Number(data.format?.duration ?? stream?.duration);
	if (Number.isFinite(duration) && duration > 0) out.durationSeconds = duration;
	const fps = parseRate(stream?.avg_frame_rate) ?? parseRate(stream?.r_frame_rate);
	if (fps !== undefined) out.fps = fps;
	if (typeof stream?.width === "number") out.width = stream.width;
	if (typeof stream?.height === "number") out.height = stream.height;
	if (typeof stream?.codec_name === "string") out.codec = stream.codec_name;
	return out;
}

/** Duration, fps, size and codec, or a warning when ffprobe is missing or fails. */
export async function probeVideo(
	tools: VideoTools,
	path: string,
): Promise<{ info: ArtifactVideoInfo; warning?: string }> {
	if (!tools.ffprobe) return { info: {}, warning: "ffprobe is not available: no duration, fps, size or codec" };
	try {
		const out = await run(
			tools.ffprobe,
			["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
			tools.timeoutMs ?? 30_000,
		);
		const info = parseProbe(out);
		if (info.codec === undefined) return { info, warning: "ffprobe found no video stream in the file" };
		return { info };
	} catch (error) {
		const why = (error as NodeJS.ErrnoException).code === "ENOENT" ? "is not installed" : "failed";
		return { info: {}, warning: `ffprobe ${why}: no duration, fps, size or codec` };
	}
}

/** Write a JPEG of the frame at `atSeconds` to `out`; false when ffmpeg is missing or fails. */
export async function makePoster(tools: VideoTools, path: string, out: string, atSeconds: number): Promise<boolean> {
	if (!tools.ffmpeg) return false;
	try {
		await run(
			tools.ffmpeg,
			["-v", "error", "-y", "-ss", String(atSeconds), "-i", path, "-frames:v", "1", "-q:v", "3", "-f", "image2", out],
			tools.timeoutMs ?? 30_000,
		);
		return statSync(out).size > 0;
	} catch {
		return false;
	}
}

/**
 * The scenes of a manifest file (`{ "scenes": [{ id, name, start, end, source?: { file, line? } }],
 * "transcript"?: [{ start, end, text, kind?, scene?, speaker? }] }`), or a warning saying why it is
 * ignored. A bad transcript drops only the transcript (its own warning); the scenes stay.
 */
export function readManifest(path: string): {
	scenes?: VideoScene[];
	transcript?: VideoSegment[];
	warning?: string;
	transcriptWarning?: string;
} {
	const bad = (why: string) => ({ warning: `scene manifest ignored: ${why}` });
	let text: string;
	try {
		if (statSync(path).size > ARTIFACT_LIMITS.maxManifestBytes)
			return bad(`larger than ${ARTIFACT_LIMITS.maxManifestBytes} bytes`);
		text = readFileSync(path, "utf8");
	} catch {
		return bad("could not be read");
	}
	return parseManifest(text);
}

/** Is a `manifest` parameter the manifest itself (inline JSON) rather than a file path? */
export function isInlineManifest(value: unknown): value is string {
	return typeof value === "string" && value.trimStart().startsWith("{");
}

/** `readManifest` for the JSON text itself (an inline `manifest`). */
export function parseManifest(text: string): {
	scenes?: VideoScene[];
	transcript?: VideoSegment[];
	warning?: string;
	transcriptWarning?: string;
} {
	const bad = (why: string) => ({ warning: `scene manifest ignored: ${why}` });
	if (Buffer.byteLength(text, "utf8") > ARTIFACT_LIMITS.maxManifestBytes)
		return bad(`larger than ${ARTIFACT_LIMITS.maxManifestBytes} bytes`);
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return bad("not JSON");
	}
	const list = (data as { scenes?: unknown } | null)?.scenes;
	if (!Array.isArray(list)) return bad('expected { "scenes": [...] }');
	if (list.length > ARTIFACT_LIMITS.maxScenes) return bad(`more than ${ARTIFACT_LIMITS.maxScenes} scenes`);
	const scenes: VideoScene[] = [];
	const ids = new Set<string>();
	for (const [i, raw] of list.entries()) {
		const s = raw as Record<string, unknown> | null;
		const at = `scenes[${i}]`;
		if (typeof s?.id !== "string" || !s.id) return bad(`${at}.id must be a string`);
		if (ids.has(s.id)) return bad(`${at}: duplicate id ${s.id}`);
		ids.add(s.id);
		const start = s.start;
		const end = s.end;
		if (typeof start !== "number" || typeof end !== "number" || !(start >= 0) || !(end >= start))
			return bad(`${at}: start and end must be seconds with 0 <= start <= end`);
		const scene: VideoScene = { id: s.id, name: typeof s.name === "string" && s.name ? s.name : s.id, start, end };
		const src = s.source as Record<string, unknown> | undefined;
		if (src !== undefined) {
			if (typeof src?.file !== "string" || !src.file) return bad(`${at}.source.file must be a string`);
			scene.source = { file: src.file };
			if (typeof src.line === "number" && Number.isInteger(src.line) && src.line > 0) scene.source.line = src.line;
		}
		scenes.push(scene);
	}
	const raw = (data as { transcript?: unknown }).transcript;
	if (raw === undefined || raw === null) return { scenes };
	const t = checkTranscript(raw, scenes);
	return t.warning ? { scenes, transcriptWarning: t.warning } : { scenes, transcript: t.segments };
}

/**
 * A transcript's segments, checked: each `{ start, end, text, kind?, scene?, speaker? }` with
 * 0 <= start <= end and some text; a `scene` must be one of `scenes`, and a segment without one
 * gets the scene its middle falls in. Sorted by start (stable). A warning instead when bad.
 */
export function checkTranscript(
	list: unknown,
	scenes: readonly VideoScene[] = [],
): { segments?: VideoSegment[]; warning?: string } {
	const bad = (why: string) => ({ warning: `transcript ignored: ${why}` });
	if (!Array.isArray(list)) return bad("expected a list of segments");
	if (list.length > ARTIFACT_LIMITS.maxSegments) return bad(`more than ${ARTIFACT_LIMITS.maxSegments} segments`);
	const ids = new Set(scenes.map((s) => s.id));
	const segments: VideoSegment[] = [];
	for (const [i, raw] of list.entries()) {
		const s = raw as Record<string, unknown> | null;
		const at = `transcript[${i}]`;
		const { start, end } = s ?? {};
		if (typeof start !== "number" || typeof end !== "number" || !(start >= 0) || !(end >= start))
			return bad(`${at}: start and end must be seconds with 0 <= start <= end`);
		if (typeof s?.text !== "string" || !s.text.trim()) return bad(`${at}.text must be a non-empty string`);
		if (s.text.length > ARTIFACT_LIMITS.maxSegmentChars)
			return bad(`${at}.text is longer than ${ARTIFACT_LIMITS.maxSegmentChars} characters`);
		const seg: VideoSegment = { start, end, text: s.text.trim() };
		if (s.kind !== undefined && s.kind !== null) {
			if (!(VIDEO_SEGMENT_KINDS as readonly unknown[]).includes(s.kind))
				return bad(`${at}.kind must be one of ${VIDEO_SEGMENT_KINDS.join(", ")}`);
			seg.kind = s.kind as VideoSegmentKind;
		}
		if (s.scene !== undefined && s.scene !== null) {
			if (typeof s.scene !== "string" || !ids.has(s.scene)) return bad(`${at}.scene is not a scene of the manifest`);
			seg.scene = s.scene;
		} else {
			const mid = (start + end) / 2;
			const scene =
				scenes.find((sc) => sc.start <= mid && mid < sc.end) ??
				scenes.find((sc) => sc.start <= start && start < sc.end);
			if (scene) seg.scene = scene.id;
		}
		if (typeof s.speaker === "string" && s.speaker.trim()) seg.speaker = s.speaker.trim();
		segments.push(seg);
	}
	segments.sort((a, b) => a.start - b.start);
	return { segments };
}

/** `00:01:02.500`, `01:02,5`, `1:02.500` → seconds; undefined when not a timestamp. */
function cueTime(value: string): number | undefined {
	const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(value.trim());
	if (!m) return undefined;
	const [, h = "0", min = "0", sec = "0", frac = "0"] = m;
	return Number(h) * 3600 + Number(min) * 60 + Number(sec) + Number(frac.padEnd(3, "0")) / 1000;
}

/**
 * The cues of a WebVTT or SRT file as raw segments (for {@link checkTranscript}): a cue with a
 * `<v Name>` voice is voiceover by that speaker, others captions. Tags are dropped; a cue's lines
 * join with a space. Notes, styles and regions are skipped.
 */
export function parseCues(text: string): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = [];
	const blocks = text
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split(/\n{2,}/);
	for (const block of blocks) {
		const lines = block.split("\n").filter((l) => l.trim() !== "");
		const at = lines.findIndex((l) => l.includes("-->"));
		if (at < 0) continue;
		const [from = "", rest = ""] = (lines[at] as string).split("-->");
		const start = cueTime(from);
		const end = cueTime(rest.trim().split(/\s+/)[0] ?? "");
		if (start === undefined || end === undefined) continue;
		const body = lines.slice(at + 1).join(" ");
		const voice = /<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(body)?.[1]?.trim();
		const words = body
			.replace(/<[^>]*>/g, "")
			.replace(/&amp;/g, "&")
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&nbsp;/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		if (!words) continue;
		out.push({ start, end, text: words, kind: voice ? "voiceover" : "caption", ...(voice ? { speaker: voice } : {}) });
	}
	return out;
}

/** A WebVTT/SRT sidecar's transcript (scenes from the manifest, when given), or a warning. */
export function readTranscriptFile(
	path: string,
	scenes: readonly VideoScene[] = [],
): { segments?: VideoSegment[]; warning?: string } {
	let text: string;
	try {
		if (statSync(path).size > ARTIFACT_LIMITS.maxManifestBytes)
			return { warning: `transcript ignored: larger than ${ARTIFACT_LIMITS.maxManifestBytes} bytes` };
		text = readFileSync(path, "utf8");
	} catch {
		return { warning: "transcript ignored: could not be read" };
	}
	const cues = parseCues(text);
	if (cues.length === 0) return { warning: "transcript ignored: no WebVTT or SRT cues in the file" };
	return checkTranscript(cues, scenes);
}
