/**
 * The narration voice of Helm's films (docs/DESIGN.md "Corte films", narration voice).
 *
 * - Voice profiles: `~/.helm/voices/<name>/voice.json` and its `reference.wav`, written by
 *   `video.addVoice` (`helm video voice add`). `video.voice` in config.json names the one films use
 *   (default `me`, the user's clone).
 * - The OmniVoice engine: a Python venv (uv) under `~/.helm/tools/omnivoice/` with Helm's engine
 *   script, installed when the configured voice needs it; its models go to Hugging Face's cache.
 * - The `helm-voice` package films import, written into the corte toolchain's `node_modules`.
 *
 * Films read all of this themselves (`helm-voice/index.ts`, under Bun): when the clone cannot be
 * used they are narrated by Kokoro `am_michael`, with a warning in the render result.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HelmConfig } from "../../protocol/config.ts";
import { invalidParams } from "../../protocol/errors.ts";
import { decodeJson } from "../../protocol/schema.ts";
import {
	OMNIVOICE_TOOLCHAIN,
	type OmniVoiceStamp,
	OmniVoiceStamp as OmniVoiceStampSchema,
	omniVoicePin,
	type VideoAddVoiceParams,
	type VideoAddVoiceResult,
	type VideoVoiceStatus,
	VOICE_NAME_RE,
	type VoiceProfile,
	VoiceProfile as VoiceProfileSchema,
} from "../../protocol/video.ts";
import { ensureDir, writeFileAtomic, writeJsonAtomic } from "../../store/fs.ts";
import type { ToolRunner } from "./toolchain.ts";

/** The `helm-voice` package's source, copied into the corte toolchain. */
export const HELM_VOICE_SOURCE = fileURLToPath(new URL("./helm-voice/", import.meta.url));
/** The OmniVoice engine script, copied into `~/.helm/tools/omnivoice/`. */
export const OMNIVOICE_SCRIPT_SOURCE = fileURLToPath(new URL("./omnivoice/helm_omnivoice.py", import.meta.url));
export const OMNIVOICE_SCRIPT = "helm_omnivoice.py";
export const OMNIVOICE_STAMP = "helm-omnivoice.json";
export const VOICE_PROFILE_FILE = "voice.json";
export const REFERENCE_FILE = "reference.wav";

export function voicesDir(home: string): string {
	return join(home, "voices");
}

export function voiceDir(home: string, name: string): string {
	return join(voicesDir(home), name);
}

export function omniVoiceDir(home: string): string {
	return join(home, "tools", "omnivoice");
}

/** A voice's profile, or undefined when it has none (or an unreadable one). */
export function readVoiceProfile(home: string, name: string): VoiceProfile | undefined {
	try {
		const r = decodeJson(
			VoiceProfileSchema,
			JSON.parse(readFileSync(join(voiceDir(home, name), VOICE_PROFILE_FILE), "utf8")),
		);
		return r.ok ? r.value : undefined;
	} catch {
		return undefined;
	}
}

/** The voices set up under `~/.helm/voices/`, by name. */
export function listVoices(home: string): { name: string; profile: VoiceProfile }[] {
	let names: string[];
	try {
		names = readdirSync(voicesDir(home)).sort();
	} catch {
		return [];
	}
	return names.flatMap((name) => {
		const profile = readVoiceProfile(home, name);
		return profile ? [{ name, profile }] : [];
	});
}

function readStamp(home: string): OmniVoiceStamp | undefined {
	try {
		const r = decodeJson(
			OmniVoiceStampSchema,
			JSON.parse(readFileSync(join(omniVoiceDir(home), OMNIVOICE_STAMP), "utf8")),
		);
		return r.ok ? r.value : undefined;
	} catch {
		return undefined;
	}
}

function sameFile(a: string, b: string): boolean {
	try {
		return readFileSync(a).equals(readFileSync(b));
	} catch {
		return false;
	}
}

/** Can this machine run OmniVoice (MLX)? */
export function omniVoiceSupported(platform: string = process.platform, arch: string = process.arch): boolean {
	return platform === "darwin" && arch === "arm64";
}

/** What is missing from the OmniVoice engine (empty: installed at the current pin). */
export function inspectOmniVoice(home: string): string[] {
	const dir = omniVoiceDir(home);
	const stamp = readStamp(home);
	if (!stamp) return [`the OmniVoice engine is not installed (${dir})`];
	if (stamp.pin !== omniVoicePin()) return ["the OmniVoice engine is at an older pin"];
	if (!existsSync(stamp.python)) return [`the OmniVoice engine's Python is gone (${stamp.python})`];
	if (!sameFile(OMNIVOICE_SCRIPT_SOURCE, join(dir, OMNIVOICE_SCRIPT)))
		return ["the OmniVoice engine script is outdated"];
	return [];
}

/**
 * The configured voice (`video.voice`) and whether films can be narrated with it. `needsEngine`
 * says the OmniVoice engine is what is missing (helmd installs it).
 */
export function voiceStatus(
	home: string,
	config: Pick<HelmConfig, "video">,
	options: { platform?: string; arch?: string; installing?: boolean } = {},
): VideoVoiceStatus & { needsEngine?: boolean } {
	const name = config.video.voice;
	if (name === "kokoro") return { name, engine: "kokoro", ready: true };
	const dir = voiceDir(home, name);
	const profile = readVoiceProfile(home, name);
	if (!profile)
		return {
			name,
			engine: "kokoro",
			ready: false,
			problems: [
				`the voice "${name}" is not set up (helm video voice add ${name} --reference <clip.wav> --text "<what it says>"); films are narrated by Kokoro am_michael`,
			],
		};
	if (profile.engine === "kokoro") return { name, engine: "kokoro", ready: true, dir };
	const problems: string[] = [];
	const reference = profile.reference ? join(dir, profile.reference) : undefined;
	if (!reference || !existsSync(reference)) problems.push(`the reference clip of "${name}" is missing (${dir})`);
	let needsEngine = false;
	if (!omniVoiceSupported(options.platform, options.arch))
		problems.push("OmniVoice runs on Apple Silicon Macs only (MLX)");
	else {
		const engine = inspectOmniVoice(home);
		needsEngine = engine.length > 0;
		problems.push(...engine);
	}
	if (problems.length === 0) return { name, engine: "omnivoice", ready: true, dir, takes: config.video.takes };
	return {
		name,
		engine: "kokoro",
		ready: false,
		dir,
		takes: config.video.takes,
		problems: problems.map((p) => `${p}; films are narrated by Kokoro am_michael until it is`),
		...(options.installing ? { installing: true } : {}),
		...(needsEngine && problems.length === 1 ? { needsEngine: true } : {}),
	};
}

/** A uv: the one on PATH, else mise's pinned one (installed when missing). */
export async function resolveUv(run: ToolRunner, env: NodeJS.ProcessEnv): Promise<{ uv: string } | { error: string }> {
	const onPath = await run("uv", ["--version"], { env, timeoutMs: 30_000 });
	if (onPath.code === 0) return { uv: "uv" };
	const spec = `uv@${OMNIVOICE_TOOLCHAIN.uv}`;
	let where = await run("mise", ["where", spec], { env, timeoutMs: 30_000 });
	if (where.code !== 0) {
		if (where.code === 127)
			return {
				error: "the OmniVoice engine needs uv and neither it nor mise is on PATH (install one: `brew install uv`)",
			};
		const installed = await run("mise", ["install", spec], { env, timeoutMs: 10 * 60_000 });
		if (installed.code !== 0) return { error: `mise install ${spec} failed: ${installed.stderr.trim()}` };
		where = await run("mise", ["where", spec], { env, timeoutMs: 30_000 });
		if (where.code !== 0) return { error: `mise where ${spec} failed: ${where.stderr.trim()}` };
	}
	return { uv: join(where.stdout.trim(), "uv") };
}

/**
 * Install the OmniVoice engine: a Python venv with the pinned packages, Helm's engine script and
 * the models (downloaded once into Hugging Face's cache). Returns the problems left (none: ready).
 * Idempotent; a current venv is kept and only the script refreshed.
 */
export async function installOmniVoice(
	home: string,
	options: { run: ToolRunner; env: NodeJS.ProcessEnv; now?: () => Date; log?: (line: string) => void },
): Promise<string[]> {
	const { run, env } = options;
	const dir = omniVoiceDir(home);
	const python = join(dir, ".venv", "bin", "python");
	const pin = omniVoicePin();
	const stamp = readStamp(home);
	ensureDir(dir);
	writeFileAtomic(join(dir, OMNIVOICE_SCRIPT), readFileSync(OMNIVOICE_SCRIPT_SOURCE));
	if (stamp && stamp.pin === pin && existsSync(stamp.python)) return inspectOmniVoice(home);

	const uv = await resolveUv(run, env);
	if ("error" in uv) return [uv.error];
	options.log?.(`OmniVoice: making the Python ${OMNIVOICE_TOOLCHAIN.python} venv in ${dir}`);
	const venv = await run(
		uv.uv,
		["venv", "--allow-existing", "--python", OMNIVOICE_TOOLCHAIN.python, join(dir, ".venv")],
		{
			cwd: dir,
			env,
			timeoutMs: 10 * 60_000,
		},
	);
	if (venv.code !== 0) return [`uv venv failed: ${lastLines(venv.stderr)}`];
	options.log?.(`OmniVoice: installing ${OMNIVOICE_TOOLCHAIN.packages.length} pinned packages`);
	const pip = await run(uv.uv, ["pip", "install", "--python", python, ...OMNIVOICE_TOOLCHAIN.packages], {
		cwd: dir,
		env,
		timeoutMs: 30 * 60_000,
	});
	if (pip.code !== 0) return [`uv pip install failed: ${lastLines(pip.stderr)}`];
	options.log?.(`OmniVoice: downloading the models (${OMNIVOICE_TOOLCHAIN.model}, ${OMNIVOICE_TOOLCHAIN.asr}, ECAPA)`);
	const models = await run(
		python,
		[join(dir, OMNIVOICE_SCRIPT), "--prefetch", OMNIVOICE_TOOLCHAIN.model, OMNIVOICE_TOOLCHAIN.asr],
		{ cwd: dir, env, timeoutMs: 60 * 60_000 },
	);
	if (models.code !== 0) return [`downloading the OmniVoice models failed: ${lastLines(models.stderr)}`];
	const next: OmniVoiceStamp = {
		pin,
		python,
		model: OMNIVOICE_TOOLCHAIN.model,
		asr: OMNIVOICE_TOOLCHAIN.asr,
		installedAt: (options.now ?? (() => new Date()))().toISOString(),
	};
	writeJsonAtomic(join(dir, OMNIVOICE_STAMP), next);
	return inspectOmniVoice(home);
}

/** The `helm-voice` package in the toolchain's `node_modules` is missing or not this Helm's. */
export function helmVoiceModuleProblems(nodeModules: string): string[] {
	const target = join(nodeModules, "helm-voice");
	for (const file of readdirSync(HELM_VOICE_SOURCE))
		if (!sameFile(join(HELM_VOICE_SOURCE, file), join(target, file)))
			return [`the helm-voice package in ${target} is missing or outdated`];
	return [];
}

/** Write the `helm-voice` package into the toolchain's `node_modules`. */
export function writeHelmVoiceModule(nodeModules: string): void {
	const target = join(nodeModules, "helm-voice");
	ensureDir(target);
	for (const file of readdirSync(HELM_VOICE_SOURCE))
		writeFileAtomic(join(target, file), readFileSync(join(HELM_VOICE_SOURCE, file)));
}

/** Seconds of a PCM WAV from its header, or undefined when it is not one. */
export function wavSeconds(bytes: Uint8Array): number | undefined {
	const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (b.length < 44 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") return undefined;
	let byteRate = 0;
	for (let at = 12; at + 8 <= b.length; ) {
		const id = b.toString("ascii", at, at + 4);
		const size = b.readUInt32LE(at + 4);
		if (id === "fmt ") byteRate = b.readUInt32LE(at + 16);
		if (id === "data") return byteRate > 0 ? Math.min(size, b.length - at - 8) / byteRate : undefined;
		at += 8 + size + (size % 2);
	}
	return undefined;
}

/**
 * `video.addVoice`: copy a reference clip into `~/.helm/voices/<name>/reference.wav` (converted to
 * 24 kHz mono WAV with FFmpeg when it is another format) and write the profile.
 */
export async function addVoice(
	home: string,
	params: VideoAddVoiceParams,
	options: { run: ToolRunner; env: NodeJS.ProcessEnv; now?: () => Date },
): Promise<VideoAddVoiceResult> {
	const name = params.name;
	if (!VOICE_NAME_RE.test(name) || name === "kokoro")
		throw invalidParams(`a voice name is a slug (a-z, 0-9, -) and not "kokoro": ${JSON.stringify(name)}`);
	const text = params.referenceText.trim();
	if (text.length === 0) throw invalidParams("referenceText: say what the clip says, word for word");
	if (!existsSync(params.reference) || !statSync(params.reference).isFile())
		throw invalidParams(`no such file: ${params.reference}`);
	const dir = voiceDir(home, name);
	if (readVoiceProfile(home, name) && params.replace !== true)
		throw invalidParams(`the voice "${name}" exists (${dir}); pass replace to set it up again`);

	let bytes: Uint8Array = readFileSync(params.reference);
	if (wavSeconds(bytes) === undefined) {
		const tmp = join(tmpdir(), `helm-voice-${process.pid}-${Date.now()}.wav`);
		const converted = await options.run(
			"ffmpeg",
			["-y", "-v", "error", "-i", params.reference, "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", tmp],
			{ env: options.env, timeoutMs: 120_000 },
		);
		if (converted.code !== 0 || !existsSync(tmp))
			throw invalidParams(
				`${params.reference} is not a WAV and FFmpeg could not convert it: ${lastLines(converted.stderr, 3)}`,
			);
		bytes = readFileSync(tmp);
	}
	const seconds = wavSeconds(bytes);
	if (seconds === undefined) throw invalidParams(`${params.reference}: not a PCM WAV`);
	const warnings: string[] = [];
	if (seconds < 5)
		warnings.push(`the clip is ${seconds.toFixed(1)} s; 10 to 20 s of clean speech copies a voice better`);
	if (seconds > 25)
		warnings.push(
			`the clip is ${seconds.toFixed(1)} s; past about 25 s OmniVoice starts reading the clip's own words aloud (18 s worked best)`,
		);
	ensureDir(dir);
	writeFileAtomic(join(dir, REFERENCE_FILE), bytes);
	const profile: VoiceProfile = {
		engine: "omnivoice",
		reference: REFERENCE_FILE,
		referenceText: text,
		language: params.language ?? "english",
		source: params.reference,
		createdAt: (options.now ?? (() => new Date()))().toISOString(),
	};
	writeJsonAtomic(join(dir, VOICE_PROFILE_FILE), profile);
	return {
		name,
		dir,
		profile,
		referenceSeconds: Math.round(seconds * 100) / 100,
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

function lastLines(text: string, n = 8): string {
	return text.trim().split("\n").slice(-n).join("\n");
}
