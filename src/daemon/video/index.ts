/**
 * helmd plugin: `video.ensureCorte`, the corte toolchain for video artifacts (`toolchain.ts`).
 *
 * One install at a time: a caller that comes while one runs joins it, so two agents publishing a
 * film at once install once. A call waits at most `VIDEO_ENSURE_WAIT_MS` (requests time out after
 * 30 s) and then answers `installing: true`; calling again keeps waiting for the same install. A
 * ready toolchain answers from its stamp without running anything.
 */

import { invalidParams } from "../../protocol/errors.ts";
import { VIDEO_ENSURE_WAIT_MS, type VideoEnsureCorteResult } from "../../protocol/video.ts";
import type { DaemonPlugin } from "../context.ts";
import { inspectCorteToolchain, installCorteToolchain, type ToolRunner } from "./toolchain.ts";

export interface VideoPluginOptions {
	/** Default: run the commands. Tests pass a fake. */
	run?: ToolRunner;
	/** Base environment for Bun, mise and corte. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** How long one call waits for an install. Default `VIDEO_ENSURE_WAIT_MS`. */
	waitMs?: number;
}

export function videoPlugin(options: VideoPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const waitMs = options.waitMs ?? VIDEO_ENSURE_WAIT_MS;
		let running: Promise<VideoEnsureCorteResult> | undefined;

		const install = (): Promise<VideoEnsureCorteResult> => {
			if (running) return running;
			const dir = inspectCorteToolchain(ctx.paths.home, env).dir;
			ctx.log.info(`video.ensureCorte: installing the corte toolchain in ${dir}`);
			const started = installCorteToolchain(ctx.paths.home, { env, ...(options.run ? { run: options.run } : {}) })
				.then((result) => {
					if (result.ready) ctx.log.info(`video.ensureCorte: corte-video ${result.version} is ready`);
					else ctx.log.warn(`video.ensureCorte: ${(result.problems ?? []).join("; ")}`);
					return result;
				})
				.finally(() => {
					if (running === started) running = undefined;
				});
			running = started;
			return started;
		};

		ctx.handlers.register("video.ensureCorte", async (params) => {
			const p = params ?? {};
			if (p.checkOnly !== undefined && typeof p.checkOnly !== "boolean")
				throw invalidParams("checkOnly must be a boolean");
			const now = inspectCorteToolchain(ctx.paths.home, env);
			if (p.checkOnly === true) return running ? { ...now, installing: true } : now;
			if (now.ready && !running) return now;
			const job = install();
			let timer: NodeJS.Timeout | undefined;
			const timeout = new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), waitMs);
				timer.unref();
			});
			const done = await Promise.race([job, timeout]);
			clearTimeout(timer);
			return done ?? { ...inspectCorteToolchain(ctx.paths.home, env), installing: true };
		});
	};
}

export const defaultVideoPlugin: DaemonPlugin = videoPlugin();
