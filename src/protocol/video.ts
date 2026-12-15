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
	/** The narration voice films use unless the agent's AGENTS.md names another. */
	defaultVoice: "am_michael",
} as const;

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
