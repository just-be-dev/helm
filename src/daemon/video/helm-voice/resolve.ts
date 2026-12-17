/**
 * Which voice a film is narrated with (`helm-voice`'s half that needs no corte, so Helm's tests run it
 * under Node): the config, the voice's profile and the installed engine. Node built-ins only.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The voice films use when `video.voice` is not set: the user's own clone. */
export const DEFAULT_VOICE = "me";
/** Takes per line when `video.takes` is not set. */
export const DEFAULT_TAKES = 3;
/** The Kokoro voice of the fallback. */
export const FALLBACK_KOKORO_VOICE = "am_michael";
/** Bumped when the engine would say a line differently (part of the cache id). */
export const ENGINE_REVISION = 1;

export interface VoiceProfile {
	engine: "omnivoice" | "kokoro";
	/** omnivoice: the reference clip, relative to the voice's directory. */
	reference?: string;
	/** omnivoice: what the reference says. */
	referenceText?: string;
	/** omnivoice: the language OmniVoice is told (`english`). */
	language?: string;
	/** kokoro: the voice (`am_michael`). */
	voice?: string;
	speed?: number;
}

/** What `resolveVoice` found: what narrates, and why when it is the fallback. */
export type ResolvedVoice =
	| {
			engine: "omnivoice";
			name: string;
			dir: string;
			reference: string;
			referenceText: string | undefined;
			language: string;
			takes: number;
			python: string;
			script: string;
			model: string;
			asr: string;
	  }
	| { engine: "kokoro"; name: string; voice: string; speed: number; warning?: string };

export function helmHome(env: NodeJS.ProcessEnv = process.env): string {
	const h = env.HELM_HOME;
	return h && h.length > 0 ? h : join(homedir(), ".helm");
}

function readJson(path: string): Record<string, unknown> | undefined {
	try {
		const v: unknown = JSON.parse(readFileSync(path, "utf8"));
		return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** The voice films are narrated with, from the config, the profile and the installed engine. */
export function resolveVoice(env: NodeJS.ProcessEnv = process.env): ResolvedVoice {
	const home = helmHome(env);
	const video = (readJson(join(home, "config.json"))?.video ?? {}) as Record<string, unknown>;
	const configured = typeof video.voice === "string" && video.voice.length > 0 ? video.voice : undefined;
	const name = env.HELM_VIDEO_VOICE || configured || DEFAULT_VOICE;
	const takes =
		typeof video.takes === "number" && Number.isFinite(video.takes)
			? Math.min(12, Math.max(1, Math.floor(video.takes)))
			: DEFAULT_TAKES;
	const kokoro = (warning?: string): ResolvedVoice => ({
		engine: "kokoro",
		name: "kokoro",
		voice: FALLBACK_KOKORO_VOICE,
		speed: 1,
		...(warning ? { warning } : {}),
	});
	if (name === "kokoro") return kokoro();
	const dir = join(home, "voices", name);
	const profile = readJson(join(dir, "voice.json")) as VoiceProfile | undefined;
	if (!profile) {
		// No clone set up and none asked for: Kokoro, as before there were clones.
		if (!configured && !env.HELM_VIDEO_VOICE && name === DEFAULT_VOICE) return kokoro();
		return kokoro(`the voice "${name}" is not set up (${dir}/voice.json is missing; \`helm video voice add\`)`);
	}
	if (profile.engine === "kokoro")
		return { engine: "kokoro", name, voice: profile.voice ?? FALLBACK_KOKORO_VOICE, speed: profile.speed ?? 1 };
	if (profile.engine !== "omnivoice") return kokoro(`the voice "${name}" names an unknown engine "${profile.engine}"`);
	const reference = profile.reference
		? isAbsolute(profile.reference)
			? profile.reference
			: join(dir, profile.reference)
		: "";
	if (!reference || !existsSync(reference))
		return kokoro(`the reference clip of the voice "${name}" is missing (${reference || "none named"})`);
	const engineDir = join(home, "tools", "omnivoice");
	const stamp = readJson(join(engineDir, "helm-omnivoice.json"));
	const python = join(engineDir, ".venv", "bin", "python");
	const script = join(engineDir, "helm_omnivoice.py");
	if (!stamp || !existsSync(python) || !existsSync(script))
		return kokoro(
			`the OmniVoice engine for the voice "${name}" is not installed (${engineDir}; \`helm doctor --fix\` installs it)`,
		);
	return {
		engine: "omnivoice",
		name,
		dir,
		reference,
		referenceText: profile.referenceText,
		language: profile.language ?? "english",
		takes,
		python,
		script,
		model: typeof stamp.model === "string" ? stamp.model : "mlx-community/OmniVoice-bf16",
		asr: typeof stamp.asr === "string" ? stamp.asr : "mlx-community/whisper-large-v3-turbo",
	};
}
