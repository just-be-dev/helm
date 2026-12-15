/**
 * The corte adapter: a film's `corte timeline --json` into Helm's video manifest (docs/DESIGN.md
 * "Artifacts", Corte films). Pure apart from `sourceFiles`, which reads the film's `.ts` files.
 *
 * - One scene per shot: `id` is the slug of the shot's key (stable across versions, so comments
 *   keep their scene), `name` the key, times from the timeline, `source` the `Film.shot(` call
 *   with that key, else the shot's first spoken line.
 * - One `voiceover` segment per dialogue line, the speaker the voice's name (`demo/Narrator` →
 *   `Narrator`). Captions are phrase cuts of the same lines, so they are not added again.
 * - Where a line is in the source: a text search for it as a string literal in the project's
 *   `.ts` files (not `node_modules`), hits taken in film order. A computed line has no hit and no
 *   source. (corte records no call sites yet; an upstream `at` would replace the search.)
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { VideoManifest, VideoScene, VideoSegment } from "../../../protocol/artifacts.ts";

/** The parts of `corte timeline --json` the adapter reads (corte-video 0.2.0). */
export interface CorteTimeline {
	ok?: boolean;
	video: { width: number; height: number; fps: number; durationInFrames: number };
	shots: Array<{ key: string; view?: string; startSeconds: number; endSeconds: number }>;
	sounds: Array<{
		role: string;
		source?: string;
		caption?: string;
		text?: string;
		speaker?: string;
		startSeconds: number;
		endSeconds: number;
	}>;
	warnings?: unknown[];
}

/** A `.ts` file of the film, as text, by path relative to the film's directory. */
export interface SourceFile {
	file: string;
	text: string;
}

/** Is this a usable timeline (the shape `timelineToManifest` reads)? */
export function isCorteTimeline(value: unknown): value is CorteTimeline {
	const t = value as Partial<CorteTimeline> | null;
	return (
		typeof t === "object" &&
		t !== null &&
		typeof t.video?.fps === "number" &&
		Array.isArray(t.shots) &&
		Array.isArray(t.sounds) &&
		t.shots.every((s) => typeof s?.key === "string" && typeof s.startSeconds === "number")
	);
}

/** The `.ts` files under `dir`, skipping `node_modules`, `out` and dot directories (at most 200). */
export function sourceFiles(dir: string, max = 200): SourceFile[] {
	const found: SourceFile[] = [];
	const walk = (at: string) => {
		let names: string[];
		try {
			names = readdirSync(at).sort();
		} catch {
			return;
		}
		for (const name of names) {
			if (found.length >= max) return;
			if (name.startsWith(".") || name === "node_modules" || name === "out") continue;
			const path = join(at, name);
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(path);
			} catch {
				continue;
			}
			if (st.isDirectory()) walk(path);
			else if (name.endsWith(".ts") && !name.endsWith(".d.ts") && st.size <= 2 * 1024 * 1024)
				found.push({ file: relative(dir, path), text: readFileSync(path, "utf8") });
		}
	};
	walk(dir);
	return found;
}

/** The slug of a shot key: lowercase letters, digits and hyphens. */
export function sceneId(key: string): string {
	const slug = key
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug.length > 0 ? slug : "shot";
}

/** The voice's name for a dialogue source (`demo/Narrator` → `Narrator`). */
export function speakerName(source: string | undefined): string | undefined {
	if (!source) return undefined;
	const name = source.split("/").pop()?.trim();
	return name && name.length > 0 ? name : undefined;
}

/** A string as it is written in source, in each quote style corte films use. */
function literals(text: string): string[] {
	const esc = (q: string) => text.replace(/\\/g, "\\\\").replaceAll(q, `\\${q}`);
	return [`"${esc('"')}"`, `'${esc("'")}'`, `\`${esc("`")}\``];
}

type Hit = { file: string; line: number };

/** Every line (1-based) where `needle` occurs, in file order. */
function findAll(files: SourceFile[], needles: string[]): Hit[] {
	const hits: Hit[] = [];
	for (const f of files) {
		const lines = f.text.split("\n");
		for (const [i, line] of lines.entries()) {
			if (needles.some((n) => line.includes(n))) hits.push({ file: f.file, line: i + 1 });
		}
	}
	return hits;
}

/**
 * Where each line is said: the spoken text as a string literal, hits taken in film order (the
 * second time a sentence is said takes its second hit). Undefined where there is no hit.
 */
export function lineSources(texts: string[], files: SourceFile[]): Array<Hit | undefined> {
	const used = new Map<string, number>();
	const cache = new Map<string, Hit[]>();
	return texts.map((text) => {
		if (text.trim().length === 0) return undefined;
		let hits = cache.get(text);
		if (!hits) {
			hits = findAll(files, literals(text));
			cache.set(text, hits);
		}
		const n = used.get(text) ?? 0;
		used.set(text, n + 1);
		return hits[Math.min(n, hits.length - 1)];
	});
}

/** The `Film.shot(` call of a shot: the line with `Film.shot(` and the key quoted, else with the view name. */
export function shotSource(key: string, view: string | undefined, files: SourceFile[]): Hit | undefined {
	for (const f of files) {
		const lines = f.text.split("\n");
		for (const [i, line] of lines.entries()) {
			if (line.includes("Film.shot(") && literals(key).some((l) => line.includes(l)))
				return { file: f.file, line: i + 1 };
		}
	}
	// A shot without a key is named after its view: `Film.shot(View, …)`.
	if (view && view === key) {
		const call = new RegExp(`Film\\.shot\\(\\s*${view.replace(/[^A-Za-z0-9_$]/g, "")}\\b`);
		for (const f of files) {
			const lines = f.text.split("\n");
			for (const [i, line] of lines.entries()) if (call.test(line)) return { file: f.file, line: i + 1 };
		}
	}
	return undefined;
}

/** The manifest for a film's timeline: scenes from its shots, the transcript from its dialogue. */
export function timelineToManifest(timeline: CorteTimeline, files: SourceFile[] = []): VideoManifest {
	const round = (s: number) => Math.round(s * 1000) / 1000;
	const dialogue = timeline.sounds.filter((s) => s.role === "dialogue");
	const spoken = dialogue.map((s) => s.text ?? s.caption ?? "");
	const lines = lineSources(spoken, files);
	const ids = new Set<string>();
	const scenes: VideoScene[] = timeline.shots.map((shot) => {
		let id = sceneId(shot.key);
		for (let n = 2; ids.has(id); n++) id = `${sceneId(shot.key)}-${n}`;
		ids.add(id);
		const start = round(shot.startSeconds);
		const end = Math.max(start, round(shot.endSeconds));
		const scene: VideoScene = { id, name: shot.key, start, end };
		let source = shotSource(shot.key, shot.view, files);
		if (!source) {
			const first = dialogue.findIndex((d) => d.startSeconds >= shot.startSeconds && d.startSeconds < shot.endSeconds);
			source = first >= 0 ? lines[first] : undefined;
		}
		if (source) scene.source = source;
		return scene;
	});
	const sceneAt = (t: number): string | undefined => {
		// The shot a line starts in; with transitions shots overlap, and the later shot wins.
		let found: string | undefined;
		for (const [i, shot] of timeline.shots.entries())
			if (t >= shot.startSeconds && t < shot.endSeconds) found = scenes[i]?.id;
		return found;
	};
	const transcript: VideoSegment[] = dialogue
		.map((d, i): VideoSegment | undefined => {
			const text = (spoken[i] ?? "").trim();
			if (text.length === 0) return undefined;
			const start = round(d.startSeconds);
			const segment: VideoSegment = { start, end: Math.max(start, round(d.endSeconds)), text, kind: "voiceover" };
			const scene = sceneAt(d.startSeconds);
			if (scene) segment.scene = scene;
			const speaker = speakerName(d.source) ?? d.speaker;
			if (speaker) segment.speaker = speaker;
			return segment;
		})
		.filter((s): s is VideoSegment => s !== undefined)
		.sort((a, b) => a.start - b.start);
	return transcript.length > 0 ? { scenes, transcript } : { scenes };
}
