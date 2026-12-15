/**
 * helmd plugin: handover of an agent between machines (portable agents design §2).
 * `handover.release` (P0-11, `release.ts`), `handover.acquire` (P0-14, `acquire.ts`), and `lease.claim`
 * (`claim.ts`: a plain lease take, which needs the supervisor for what the start skipped). Needs the lease and supervisor plugins loaded before it.
 */

import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { DaemonPlugin } from "../context.ts";
import { supervisorOf } from "../supervisor/index.ts";
import { acquireAgent } from "./acquire.ts";
import { claimLeases } from "./claim.ts";
import { releaseAgent } from "./release.ts";

export interface HandoverPluginOptions {
	/** Environment for git (default `process.env`). */
	env?: NodeJS.ProcessEnv;
}

export function handoverPlugin(options: HandoverPluginOptions = {}): DaemonPlugin {
	return async (ctx) => {
		ctx.handlers.register("handover.release", async (params) => {
			const supervisor = supervisorOf(ctx);
			if (!supervisor) throw new HelmError(ErrorCode.Unavailable, "the supervisor is not loaded in this helmd");
			return releaseAgent({ ctx, supervisor, env: options.env ?? process.env }, params);
		});
		ctx.handlers.register("handover.acquire", async (params) => {
			const supervisor = supervisorOf(ctx);
			if (!supervisor) throw new HelmError(ErrorCode.Unavailable, "the supervisor is not loaded in this helmd");
			return acquireAgent({ ctx, supervisor, env: options.env ?? process.env }, params);
		});
		ctx.handlers.register("lease.claim", async (params) => claimLeases(ctx, supervisorOf(ctx), params));
		return async () => {};
	};
}

export const defaultHandoverPlugin: DaemonPlugin = handoverPlugin();
