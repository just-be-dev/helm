/**
 * helmd plugin: handover of an agent between machines (portable agents design §2).
 * `handover.release` (P0-11, `release.ts`), `handover.acquire` (P0-14, `acquire.ts`), and `lease.claim`
 * (`claim.ts`: a plain lease take, which needs the supervisor for what the start skipped). Needs the lease and supervisor plugins loaded before it.
 *
 * `handover.acquire` of an agent another machine holds with a live lease does not take it: it asks
 * the holder to hand it over (a mail, `mail/service.ts`) and waits for the release; an expired
 * lease is taken over directly (`force`). A live lease is never taken.
 */

/** How long `handover.acquire` waits for the holder to release after asking it. */
export const DEFAULT_HANDOVER_WAIT_MS = 60_000;

import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { HandoverAcquireParams, HandoverAcquireResult } from "../../protocol/handover.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { leaseService } from "../lease/gate.ts";
import { mailService, setHandoverMoves } from "../mail/gate.ts";
import { type Supervisor, supervisorOf } from "../supervisor/index.ts";
import { stateSync } from "../../state/git.ts";
import { acquireAgent, assertMayAcquire } from "./acquire.ts";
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
		const env = options.env ?? process.env;
		const supervisorHere = (): Supervisor => {
			const supervisor = supervisorOf(ctx);
			if (!supervisor) throw new HelmError(ErrorCode.Unavailable, "the supervisor is not loaded in this helmd");
			return supervisor;
		};
		ctx.handlers.register("handover.acquire", async (params) => {
			const supervisor = supervisorHere();
			const asked = await askHolder(ctx, env, params);
			if (asked) return asked;
			// `takeOver` of a lease that expired (or of a free agent): nothing to wait for.
			return acquireAgent({ ctx, supervisor, env }, params.takeOver ? { ...params, force: true } : params);
		});
		ctx.handlers.register("lease.claim", async (params) => claimLeases(ctx, supervisorOf(ctx), params));
		setHandoverMoves(ctx, {
			release: async (agentId, to) => {
				await releaseAgent({ ctx, supervisor: supervisorHere(), env }, { agentId, to });
			},
			acquire: (agentId, force) =>
				acquireAgent({ ctx, supervisor: supervisorHere(), env }, { agentId, ...(force ? { force: true } : {}) }),
		});
		return async () => {
			setHandoverMoves(ctx, undefined);
		};
	};
}

export const defaultHandoverPlugin: DaemonPlugin = handoverPlugin();

/**
 * Another machine holds `agentId` with a live lease: ask it to hand the agent over and wait for this
 * machine to acquire it. Undefined when there is nobody to ask (free, held here, an expired lease, no
 * mail): the plain acquire runs then (an expired lease needs `force` or `takeOver`).
 */
async function askHolder(
	ctx: DaemonContext,
	env: NodeJS.ProcessEnv,
	params: HandoverAcquireParams,
): Promise<HandoverAcquireResult | undefined> {
	const leases = leaseService(ctx);
	const mail = mailService(ctx);
	if (!leases || !mail || leases.getMode() !== "shared") return undefined;
	await leases.refresh().catch(() => undefined);
	const view = leases.view(params.agentId);
	const lease = view.lease;
	if (view.role !== "viewer" || !lease || lease.released || lease.holder === leases.machine.id) return undefined;
	if (view.expired) return undefined;
	// Refuse here, before anything is asked of the holder (the policy, this machine's readiness).
	const pulled = await stateSync(
		{ home: ctx.paths.home, env, machine: leases.machine },
		{ message: `helm acquire ${params.agentId}: pull on ${leases.machine.id}` },
	);
	await assertMayAcquire(ctx, env, params.agentId, pulled.exclusions.agents);
	const untilExpiry = view.expiresAt ? Date.parse(view.expiresAt) - ctx.clock.now() + 2 * mail.pollMs : 0;
	const waitMs =
		params.waitMs ?? (params.takeOver ? Math.max(DEFAULT_HANDOVER_WAIT_MS, untilExpiry) : DEFAULT_HANDOVER_WAIT_MS);
	return mail.askHandover(params.agentId, lease.holder, {
		waitMs,
		...(params.takeOver ? { takeOver: true } : {}),
	});
}
