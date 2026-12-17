/**
 * helmd plugin: `video.ensureCorte`, the corte toolchain for video artifacts (`toolchain.ts`), and
 * the narration voice (`voice.ts`): `video.addVoice`, and the OmniVoice engine when the configured
 * voice needs it.
 *
 * One install at a time: a caller that comes while one runs joins it, so two agents publishing a
 * film at once install once. A call waits at most `VIDEO_ENSURE_WAIT_MS` (requests time out after
 * 30 s) and then answers `installing: true`; calling again keeps waiting for the same install. A
 * ready toolchain answers from its stamp without running anything.
 *
 * The voice engine is installed after corte, in the same job, the first time a film (or `helm
 * doctor --fix`) needs it. A failed voice install does not make corte unready (films fall back to
 * Kokoro, with a warning) and is not retried until `retryVoice` (`helm doctor --fix`) or a restart.
 */

import { decodeJson } from "../../protocol/schema.ts";
import { invalidParams } from "../../protocol/errors.ts";
import {
	VIDEO_ENSURE_WAIT_MS,
	VideoAddVoiceParams,
	type VideoEnsureCorteResult,
	type VideoVoiceStatus,
} from "../../protocol/video.ts";
import type { DaemonPlugin } from "../context.ts";
import { inspectCorteToolchain, installCorteToolchain, runTool, type ToolRunner } from "./toolchain.ts";
import { addVoice, installOmniVoice, voiceStatus } from "./voice.ts";

export interface VideoPluginOptions {
	/** Default: run the commands. Tests pass a fake. */
	run?: ToolRunner;
	/** Base environment for Bun, mise and corte. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** How long one call waits for an install. Default `VIDEO_ENSURE_WAIT_MS`. */
	waitMs?: number;
	/** The machine, for "can it run OmniVoice". Default `process.platform` / `process.arch`. */
	platform?: string;
	arch?: string;
}

export function videoPlugin(options: VideoPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const run = options.run ?? runTool;
		const waitMs = options.waitMs ?? VIDEO_ENSURE_WAIT_MS;
		const machine = {
			...(options.platform ? { platform: options.platform } : {}),
			...(options.arch ? { arch: options.arch } : {}),
		};
		let running: Promise<VideoEnsureCorteResult> | undefined;
		/** A voice engine install failed in this helmd: its problems (not retried without `retryVoice`). */
		let voiceFailed: string[] | undefined;

		const voice = (installing = false): VideoVoiceStatus & { needsEngine?: boolean } => {
			const status = voiceStatus(ctx.paths.home, ctx.config(), { ...machine, installing });
			if (voiceFailed && !status.ready && status.needsEngine)
				return { ...status, needsEngine: false, problems: [...voiceFailed, ...(status.problems ?? [])] };
			return status;
		};
		const publicVoice = (s: VideoVoiceStatus & { needsEngine?: boolean }): VideoVoiceStatus => {
			const { needsEngine: _, ...rest } = s;
			return rest;
		};
		const inspect = (installing = false): VideoEnsureCorteResult => ({
			...inspectCorteToolchain(ctx.paths.home, env),
			voice: publicVoice(voice(installing)),
		});

		const install = (): Promise<VideoEnsureCorteResult> => {
			if (running) return running;
			const started = (async (): Promise<VideoEnsureCorteResult> => {
				let corte = inspectCorteToolchain(ctx.paths.home, env);
				if (!corte.ready) {
					ctx.log.info(`video.ensureCorte: installing the corte toolchain in ${corte.dir}`);
					corte = await installCorteToolchain(ctx.paths.home, { env, run });
					if (corte.ready) ctx.log.info(`video.ensureCorte: corte-video ${corte.version} is ready`);
					else {
						ctx.log.warn(`video.ensureCorte: ${(corte.problems ?? []).join("; ")}`);
						return { ...corte, voice: publicVoice(voice()) };
					}
				}
				if (voice().needsEngine) {
					ctx.log.info("video.ensureCorte: installing the OmniVoice engine for the narration voice");
					const left = await installOmniVoice(ctx.paths.home, {
						run,
						env,
						log: (line) => ctx.log.info(`video.ensureCorte: ${line}`),
					});
					if (left.length > 0) {
						voiceFailed = left;
						ctx.log.warn(`video.ensureCorte: OmniVoice: ${left.join("; ")}`);
					} else {
						voiceFailed = undefined;
						ctx.log.info("video.ensureCorte: the OmniVoice engine is ready");
					}
				}
				return { ...corte, voice: publicVoice(voice()) };
			})().finally(() => {
				if (running === started) running = undefined;
			});
			running = started;
			return started;
		};

		ctx.handlers.register("video.ensureCorte", async (params) => {
			const p = params ?? {};
			if (p.checkOnly !== undefined && typeof p.checkOnly !== "boolean")
				throw invalidParams("checkOnly must be a boolean");
			if (p.retryVoice !== undefined && typeof p.retryVoice !== "boolean")
				throw invalidParams("retryVoice must be a boolean");
			if (p.retryVoice === true && !running) voiceFailed = undefined;
			if (p.checkOnly === true) return running ? { ...inspect(true), installing: true } : inspect();
			const now = inspect();
			if (now.ready && !voice().needsEngine && !running) return now;
			const job = install();
			let timer: NodeJS.Timeout | undefined;
			const timeout = new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), waitMs);
				timer.unref();
			});
			const done = await Promise.race([job, timeout]);
			clearTimeout(timer);
			return done ?? { ...inspect(true), installing: true };
		});

		ctx.handlers.register("video.addVoice", async (params) => {
			const decoded = decodeJson(VideoAddVoiceParams, params ?? {});
			if (!decoded.ok) throw invalidParams(`video.addVoice: ${decoded.error}`);
			const result = await addVoice(ctx.paths.home, decoded.value, { run, env });
			ctx.log.info(`video.addVoice: the voice "${result.name}" is set up in ${result.dir}`);
			return result;
		});
	};
}

export const defaultVideoPlugin: DaemonPlugin = videoPlugin();
