/**
 * `video.ensureCorte`: the corte toolchain helmd installs for video artifacts (docs/DESIGN.md
 * "Artifacts", Corte films). Helm owns one pinned copy under `~/.helm/tools/corte/`; every film
 * links its `node_modules` to it, so the CLI and the film import the same `corte-video`.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/**
 * What the toolchain pins. Bumped on purpose (a new pin reinstalls on the next ensure). The
 * versions of `effect` and `@effect/platform-bun` are corte-video's peer dependencies.
 */
export const CORTE_TOOLCHAIN = {
	corteVideo: "0.2.0",
	effect: "4.2.0",
	effectPlatformBun: "4.2.0",
	onnxruntimeNode: "1.31.1",
	phonemizer: "1.2.1",
	/** The Bun mise installs when none (or one older than corte's minimum) is on PATH. */
	bun: "1.4.5",
	/** corte needs Bun at least this new (corte-video's `engines`). */
	minBun: "1.4.3",
	/** The speech model `corte install speech` fetches (into corte's own cache, `~/.cache/corte`). */
	speechModel: "kokoro",
	/** The Kokoro voice that narrates when no cloned voice is set up, or the clone cannot be used. */
	defaultVoice: "am_michael",
} as const;

/**
 * OmniVoice, the engine that narrates in a cloned voice (MLX: Apple Silicon only). helmd installs
 * it in `~/.helm/tools/omnivoice/` (a Python venv made with uv) when the configured voice needs it;
 * its models go to Hugging Face's own cache, as Kokoro's go to corte's. The pin is these packages,
 * the Python and the models: changing any reinstalls.
 */
export const OMNIVOICE_TOOLCHAIN = {
	python: "3.12",
	/** Pinned to the versions the voice lab chose the clone with. */
	packages: [
		"mlx==0.32.5",
		"mlx-audio==0.6.12",
		"mlx-whisper==0.4.3",
		"transformers==5.27.1",
		"huggingface-hub==2.7.0",
		"numpy==2.5.5",
		"scipy==1.18.1",
		"soundfile==0.14.0",
		"librosa==1.0.1",
		"pyloudnorm==0.2.0",
		"praat-parselmouth==0.4.7",
		"torch==2.15.0",
		"torchaudio==2.11.1",
		"speechbrain==1.1.2",
	],
	/** The voice model (speaks). */
	model: "mlx-community/OmniVoice-bf16",
	/** The transcriber that catches misread words and stalls in a take. */
	asr: "mlx-community/whisper-large-v3-turbo",
	/** The uv mise installs when none is on PATH. */
	uv: "0.13.15",
	/** What a first install costs, for the user. */
	size: "about 1.5 GB of Python packages in ~/.helm/tools/omnivoice and 3.3 GB of models (OmniVoice 1.6 GB, Whisper large-v3-turbo 1.6 GB, ECAPA 80 MB) in Hugging Face's cache; 5 to 15 minutes on a fast connection",
} as const;

/** The pin of the OmniVoice engine (stamped; a different pin reinstalls the venv). */
export function omniVoicePin(pin: typeof OMNIVOICE_TOOLCHAIN = OMNIVOICE_TOOLCHAIN): string {
	return JSON.stringify({ python: pin.python, packages: pin.packages, model: pin.model, asr: pin.asr });
}

/** Defaults of the `video` config section. */
export const VIDEO_VOICE_DEFAULTS = {
	/** The voice profile films are narrated with: the user's own clone, `~/.helm/voices/me/`. */
	voice: "me",
	/** Takes OmniVoice makes of each line; the best is kept. */
	takes: 3,
} as const;

/** A voice name: a slug, the directory under `~/.helm/voices/`. `kokoro` is the built-in Kokoro voice. */
export const VOICE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const VOICE_ENGINES = ["omnivoice", "kokoro"] as const;
export const VoiceEngine = Schema.Literals(VOICE_ENGINES).annotate({ identifier: "VoiceEngine" });
export type VoiceEngine = typeof VoiceEngine.Type;

/** `~/.helm/voices/<name>/voice.json`, written by `video.addVoice`. */
export const VoiceProfile = MutableStruct({
	engine: VoiceEngine,
	/** omnivoice: the reference clip, relative to the voice's directory (`reference.wav`). */
	reference: Schema.optionalKey(Schema.String),
	/** omnivoice: what the reference clip says (OmniVoice reads it with the clip). */
	referenceText: Schema.optionalKey(Schema.String),
	/** omnivoice: the language it is told (`english`). */
	language: Schema.optionalKey(Schema.String),
	/** kokoro: the voice (`am_michael`). */
	voice: Schema.optionalKey(Schema.String),
	/** The file the reference was copied from (for the user's information). */
	source: Schema.optionalKey(Schema.String),
	createdAt: Schema.String,
}).annotate({ identifier: "VoiceProfile" });
export interface VoiceProfile extends Schema.Schema.Type<typeof VoiceProfile> {}

/** What narrates films: the configured voice and whether it can be used. */
export const VideoVoiceStatus = MutableStruct({
	/** The configured voice (`video.voice`). */
	name: Schema.String,
	/** What narrates: the voice's own engine, or `kokoro` when it falls back. */
	engine: VoiceEngine,
	/** The configured voice can narrate (false: films fall back to Kokoro `am_michael`). */
	ready: Schema.Boolean,
	/** The OmniVoice engine is being installed. */
	installing: Schema.optionalKey(Schema.Boolean),
	/** Why it cannot narrate, or a note (e.g. no clone set up). */
	problems: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** The voice's directory (`~/.helm/voices/<name>`), when it has a profile. */
	dir: Schema.optionalKey(Schema.String),
	/** Takes per line (omnivoice). */
	takes: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "VideoVoiceStatus" });
export interface VideoVoiceStatus extends Schema.Schema.Type<typeof VideoVoiceStatus> {}

/** The stamp of an OmniVoice install (`~/.helm/tools/omnivoice/helm-omnivoice.json`). */
export const OmniVoiceStamp = MutableStruct({
	pin: Schema.String,
	python: Schema.String,
	model: Schema.String,
	asr: Schema.String,
	installedAt: Schema.String,
}).annotate({ identifier: "OmniVoiceStamp" });
export interface OmniVoiceStamp extends Schema.Schema.Type<typeof OmniVoiceStamp> {}

export const VideoAddVoiceParams = MutableStruct({
	/** The voice's name (`me`): a slug, its directory under `~/.helm/voices/`. */
	name: Schema.String,
	/** Absolute path of the reference clip (WAV, about 10 to 20 s of clean speech). */
	reference: Schema.String,
	/** What the clip says, word for word. */
	referenceText: Schema.String,
	/** The language OmniVoice is told. Default `english`. */
	language: Schema.optionalKey(Schema.String),
	/** Replace a voice of that name. */
	replace: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "VideoAddVoiceParams" });
export interface VideoAddVoiceParams extends Schema.Schema.Type<typeof VideoAddVoiceParams> {}

export const VideoAddVoiceResult = MutableStruct({
	name: Schema.String,
	/** `~/.helm/voices/<name>`. */
	dir: Schema.String,
	profile: VoiceProfile,
	/** Seconds of the reference clip. */
	referenceSeconds: Schema.Finite,
	/** Notes, e.g. a clip longer than OmniVoice reads well. */
	warnings: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "VideoAddVoiceResult" });
export interface VideoAddVoiceResult extends Schema.Schema.Type<typeof VideoAddVoiceResult> {}

/** The `package.json` of the toolchain directory, for a pin. */
export function corteToolchainPackageJson(pin: typeof CORTE_TOOLCHAIN = CORTE_TOOLCHAIN): string {
	return `${JSON.stringify(
		{
			name: "helm-corte-toolchain",
			private: true,
			type: "module",
			dependencies: {
				"corte-video": pin.corteVideo,
				effect: pin.effect,
				"@effect/platform-bun": pin.effectPlatformBun,
				"onnxruntime-node": pin.onnxruntimeNode,
				phonemizer: pin.phonemizer,
			},
			trustedDependencies: ["onnxruntime-node"],
		},
		null,
		2,
	)}\n`;
}

/** How long one `video.ensureCorte` call waits for an install before answering `installing` (under the client's 30 s request timeout). */
export const VIDEO_ENSURE_WAIT_MS = 20_000;

export const VideoEnsureCorteParams = MutableStruct({
	/** Report the state without installing anything. */
	checkOnly: Schema.optionalKey(Schema.Boolean),
	/**
	 * Install the configured voice's engine even after an install of it failed in this helmd
	 * (`helm doctor --fix`). Without it a failed voice install is not retried until helmd restarts.
	 */
	retryVoice: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "VideoEnsureCorteParams" });
export interface VideoEnsureCorteParams extends Schema.Schema.Type<typeof VideoEnsureCorteParams> {}

export const VideoEnsureCorteResult = MutableStruct({
	/** The toolchain is installed at the current pin (after this call). */
	ready: Schema.Boolean,
	/** This call installed it (false when it was ready already, or with `checkOnly`). */
	installed: Schema.Boolean,
	/**
	 * An install is still running (a first install downloads for minutes; one call waits at most
	 * `VIDEO_ENSURE_WAIT_MS`): call again to keep waiting for the same install.
	 */
	installing: Schema.optionalKey(Schema.Boolean),
	/** `~/.helm/tools/corte`. */
	dir: Schema.String,
	/** The pinned corte-video version. */
	version: Schema.String,
	/** Absolute path of the Bun that runs corte (when ready). */
	bun: Schema.optionalKey(Schema.String),
	/** Absolute path of corte's CLI script, run as `<bun> <corte> …` (when ready). */
	corte: Schema.optionalKey(Schema.String),
	/**
	 * Absolute path of a shell script that runs corte with that Bun (`<command> timeline Film.ts`),
	 * for previews while making a film (when ready).
	 */
	command: Schema.optionalKey(Schema.String),
	/** The toolchain's `node_modules`: films link theirs here. */
	nodeModules: Schema.String,
	/** corte's own agent skills (`corte`, `corte-director`), from the installed package. */
	skills: Schema.String,
	/** What is missing when not ready (e.g. "the corte toolchain is not installed"). */
	problems: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
	/** The narration voice films get (`video.voice`); not ready means they fall back to Kokoro. */
	voice: Schema.optionalKey(VideoVoiceStatus),
}).annotate({ identifier: "VideoEnsureCorteResult" });
export interface VideoEnsureCorteResult extends Schema.Schema.Type<typeof VideoEnsureCorteResult> {}

/** The stamp helmd writes after a successful install (`helm-toolchain.json`). */
export const CorteToolchainStamp = MutableStruct({
	/** The `package.json` text installed (the pin, so a new pin reinstalls). */
	pin: Schema.String,
	bun: Schema.String,
	bunVersion: Schema.String,
	installedAt: Schema.String,
}).annotate({ identifier: "CorteToolchainStamp" });
export interface CorteToolchainStamp extends Schema.Schema.Type<typeof CorteToolchainStamp> {}
