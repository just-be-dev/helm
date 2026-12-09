/**
 * Video artifacts (docs/DESIGN.md "Artifacts", Video): what helmd learns about an mp4 at publish
 * with ffprobe, the poster it makes with ffmpeg, and the scene manifest check. Both tools are
 * optional: without them a video publishes with fewer facts and no poster, plus a warning.
 */

import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { ARTIFACT_LIMITS, type ArtifactVideoInfo, type VideoScene } from "../../protocol/artifacts.ts";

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
 * The scenes of a manifest file (`{ "scenes": [{ id, name, start, end, source?: { file, line? } }] }`),
 * or a warning saying why it is ignored.
 */
export function readManifest(path: string): { scenes?: VideoScene[]; warning?: string } {
	const bad = (why: string) => ({ warning: `scene manifest ignored: ${why}` });
	let data: unknown;
	try {
		if (statSync(path).size > ARTIFACT_LIMITS.maxManifestBytes)
			return bad(`larger than ${ARTIFACT_LIMITS.maxManifestBytes} bytes`);
		data = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return bad(error instanceof SyntaxError ? "not JSON" : "could not be read");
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
	return { scenes };
}
