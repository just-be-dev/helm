/**
 * `artifact_publish` with `film`: a corte project into a video artifact (docs/DESIGN.md
 * "Artifacts", Corte films). Runs in the agent's or thread's process:
 *
 * 1. `video.ensureCorte` (helmd installs Helm's pinned corte the first time).
 * 2. A directory without `Film.ts` gets Helm's starter instead of a publish.
 * 3. The film's `node_modules` links to the toolchain's, so the CLI and the film import the same
 *    `corte-video` (two copies break fonts).
 * 4. `corte render --incremental` into `out/film.mp4`, streaming progress; `corte timeline --json`
 *    into `out/manifest.helm.json` through the adapter (`corte.ts`).
 * 5. What narrated it: `helm-voice` (the package films cast their narrator with) writes
 *    `out/voice.helm.json`; its fallback to Kokoro becomes a warning, its new lines a note.
 *
 * The caller then publishes `out/film.mp4` with that manifest through the usual `artifact.publish`:
 * helmd's publish code does not know about corte.
 */

import { spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { VideoEnsureCorteResult } from "../../../protocol/video.ts";
import { isCorteTimeline, sourceFiles, timelineToManifest } from "./corte.ts";

/** Helm's starter film (`Film.ts`, `tsconfig.json`), next to the `helm-video` skill. */
export const STARTER_DIR = fileURLToPath(new URL("../../skills/helm-video/starter/", import.meta.url));
/** The directory of Helm's skills (`resources_discover`). */
export const HELM_SKILLS_DIR = fileURLToPath(new URL("../../skills/", import.meta.url));

export const FILM_ENTRY = "Film.ts";
/** How long a render may take inside the tool call (a cloned voice says new lines first: 10 to 20 s each). */
export const RENDER_TIMEOUT_MS = 30 * 60_000;
/** Written by `helm-voice` in the film's directory: what narrated the film. */
export const VOICE_REPORT = join("out", "voice.helm.json");
/** How long the tool waits for helmd to install the toolchain. */
export const ENSURE_TIMEOUT_MS = 20 * 60_000;

export interface RunOutput {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs a command; `onLine` gets each stderr line as it comes (corte reports progress there). */
export type FilmRunner = (
	command: string,
	args: readonly string[],
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeoutMs: number;
		signal?: AbortSignal;
		onLine?: (line: string) => void;
	},
) => Promise<RunOutput>;

export const spawnRunner: FilmRunner = (command, args, options) =>
	new Promise((done) => {
		let stdout = "";
		let stderr = "";
		let partial = "";
		const child = spawn(command, [...args], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			...(options.signal ? { signal: options.signal } : {}),
		});
		const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
		timer.unref();
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			stderr += text;
			partial += text;
			const lines = partial.split(/\r?\n|\r/);
			partial = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) options.onLine?.(line.trim());
		});
		const finish = (code: number, extra = "") => {
			clearTimeout(timer);
			done({ code, stdout, stderr: stderr + extra });
		};
		child.on("error", (error: NodeJS.ErrnoException) =>
			finish(error.code === "ENOENT" ? 127 : 1, `\n${error.message}`),
		);
		child.on("close", (code, signal) => finish(code ?? 1, signal ? `\nkilled by ${signal}` : ""));
	});

/** Ask helmd for the toolchain until it is ready, failed or `ENSURE_TIMEOUT_MS` passed. */
export async function ensureCorte(
	ensure: () => Promise<VideoEnsureCorteResult>,
	options: { onWait?: () => void; timeoutMs?: number; now?: () => number } = {},
): Promise<VideoEnsureCorteResult> {
	const now = options.now ?? Date.now;
	const deadline = now() + (options.timeoutMs ?? ENSURE_TIMEOUT_MS);
	for (;;) {
		const result = await ensure();
		if (!result.installing || now() > deadline) return result;
		options.onWait?.();
	}
}

/** Why the toolchain is not usable, as a tool error. */
export function corteNotReadyMessage(result: VideoEnsureCorteResult): string {
	if (result.installing)
		return "Helm is still installing corte or the narration voice (a first install downloads the speech models); try again in a few minutes.";
	return `Helm could not install corte: ${(result.problems ?? ["unknown problem"]).join("; ")}. The user can run \`helm doctor --fix\` (suggest it with propose_command).`;
}

/** Copy the starter into `dir` (made when missing). */
export function scaffoldFilm(dir: string, starter = STARTER_DIR): void {
	mkdirSync(dir, { recursive: true });
	cpSync(starter, dir, { recursive: true, errorOnExist: false, force: false });
}

/**
 * `dir/node_modules` → the toolchain's. A link elsewhere is replaced; a real directory stays
 * (the film manages its own packages), with a warning, since a second corte-video breaks fonts.
 */
export function linkToolchain(dir: string, nodeModules: string): string | undefined {
	const link = join(dir, "node_modules");
	let st: ReturnType<typeof lstatSync> | undefined;
	try {
		st = lstatSync(link);
	} catch {
		st = undefined;
	}
	if (st?.isSymbolicLink()) {
		if (resolve(dir, readlinkSync(link)) === resolve(nodeModules)) return undefined;
		// Replace a stale link (an older toolchain, or someone's own corte install).
		symlinkReplace(link, nodeModules);
		return undefined;
	}
	if (st)
		return `${link} is a directory of its own, not Helm's corte (${nodeModules}); a second corte-video can break fonts`;
	symlinkSync(nodeModules, link, "dir");
	return undefined;
}

/** Point a symlink elsewhere: a new link renamed over the old one. */
function symlinkReplace(link: string, target: string): void {
	const tmp = `${link}.helm-${process.pid}`;
	rmSync(tmp, { force: true });
	symlinkSync(target, tmp, "dir");
	try {
		renameSync(tmp, link);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

export interface RenderedFilm {
	video: string;
	manifestPath: string;
	scenes: number;
	lines: number;
	warnings: string[];
	/** What narrated the film (from `out/voice.helm.json`), when the film uses `helm-voice`. */
	voice?: FilmVoice;
}

/** What narrated a film: the voice, its engine, and the lines it said new in this render. */
export interface FilmVoice {
	name: string;
	engine: string;
	takes?: number;
	warning?: string;
	/** Lines said new in this render (the rest came from corte's cache). */
	newLines: number;
	/** Seconds the new lines took, all takes included. */
	seconds: number;
	/** Mean speaker likeness of the kept takes (cosine to the reference). */
	likeness?: number;
}

/** Read `out/voice.helm.json`; undefined when the film does not use `helm-voice`. */
export function readFilmVoice(dir: string): FilmVoice | undefined {
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(join(dir, VOICE_REPORT), "utf8"));
	} catch {
		return undefined;
	}
	if (data === null || typeof data !== "object") return undefined;
	const r = data as Record<string, unknown>;
	if (typeof r.voice !== "string" || typeof r.engine !== "string") return undefined;
	const generated = Array.isArray(r.generated) ? (r.generated as Record<string, unknown>[]) : [];
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	const likeness = generated.map((g) => num(g.similarity));
	return {
		name: r.voice,
		engine: r.engine,
		...(typeof r.takes === "number" ? { takes: r.takes } : {}),
		...(typeof r.warning === "string" ? { warning: r.warning } : {}),
		newLines: generated.length,
		seconds: Math.round(generated.reduce((sum, g) => sum + num(g.seconds), 0) * 10) / 10,
		...(likeness.length > 0
			? { likeness: Math.round((likeness.reduce((a, b) => a + b, 0) / likeness.length) * 1000) / 1000 }
			: {}),
	};
}

/** One sentence on what narrated the film, for the tool's answer. */
export function filmVoiceNote(voice: FilmVoice): string {
	if (voice.engine !== "omnivoice")
		return voice.warning ? " Narrated by Kokoro am_michael (the fallback; see the warning)." : " Narrated by Kokoro.";
	const fresh =
		voice.newLines > 0
			? `${voice.newLines} new line(s) in ${voice.seconds} s (${(voice.seconds / voice.newLines).toFixed(1)} s a line, best of ${voice.takes ?? "?"} takes${voice.likeness !== undefined ? `, likeness ${voice.likeness}` : ""}), the rest from the cache`
			: "every line from the cache";
	return ` Narrated in the cloned voice "${voice.name}" (OmniVoice): ${fresh}.`;
}

/** Render a film and write its manifest. Throws an Error a model can act on. */
export async function renderFilm(opts: {
	dir: string;
	corte: VideoEnsureCorteResult;
	run?: FilmRunner;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	onProgress?: (line: string) => void;
}): Promise<RenderedFilm> {
	const run = opts.run ?? spawnRunner;
	const env = opts.env ?? process.env;
	const command = opts.corte.command;
	if (!command) throw new Error(corteNotReadyMessage(opts.corte));
	const warnings: string[] = [];
	const linked = linkToolchain(opts.dir, opts.corte.nodeModules);
	if (linked) warnings.push(linked);

	const ffmpeg = await run("ffmpeg", ["-version"], { cwd: opts.dir, env, timeoutMs: 30_000 });
	if (ffmpeg.code !== 0)
		throw new Error(
			"FFmpeg is not installed; corte needs it to encode the film. Ask the user to install it with propose_command: `brew install ffmpeg`.",
		);

	const out = join(opts.dir, "out");
	mkdirSync(out, { recursive: true });
	rmSync(join(opts.dir, VOICE_REPORT), { force: true });
	const video = join(out, "film.mp4");
	const rendered = await run(
		command,
		["render", FILM_ENTRY, "--output", "out/film.mp4", "--loudness", "-14", "--incremental"],
		{
			cwd: opts.dir,
			env,
			timeoutMs: RENDER_TIMEOUT_MS,
			...(opts.signal ? { signal: opts.signal } : {}),
			...(opts.onProgress ? { onLine: opts.onProgress } : {}),
		},
	);
	if (rendered.code !== 0)
		throw new Error(`corte render failed (exit ${rendered.code}):\n${tail(rendered.stderr || rendered.stdout)}`);
	if (!existsSync(video)) throw new Error(`corte render finished but ${video} is missing`);
	// Before `timeline`, whose own run of the film rewrites the report (with every line cached).
	const voice = readFilmVoice(opts.dir);

	const timeline = await run(command, ["timeline", FILM_ENTRY, "--json"], {
		cwd: opts.dir,
		env,
		timeoutMs: 5 * 60_000,
	});
	let data: unknown;
	try {
		data = JSON.parse(timeline.stdout);
	} catch {
		data = undefined;
	}
	if (timeline.code !== 0 || !isCorteTimeline(data))
		throw new Error(
			`corte timeline --json failed (exit ${timeline.code}):\n${tail(timeline.stderr || timeline.stdout)}`,
		);
	const manifest = timelineToManifest(data, sourceFiles(opts.dir));
	const manifestPath = join(out, "manifest.helm.json");
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	const corteWarnings = (data.warnings ?? []).map((w) => (typeof w === "string" ? w : JSON.stringify(w)));
	warnings.push(...corteWarnings.map((w) => `corte: ${w}`));
	if (voice?.warning) warnings.push(`voice: ${voice.warning}; narrated with Kokoro am_michael instead`);
	return {
		video,
		manifestPath,
		scenes: manifest.scenes.length,
		lines: manifest.transcript?.length ?? 0,
		warnings,
		...(voice ? { voice } : {}),
	};
}

function tail(text: string, n = 30): string {
	return text.trim().split("\n").slice(-n).join("\n");
}
