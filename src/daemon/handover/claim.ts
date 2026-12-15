/**
 * `lease.claim` (`helm lease claim`, `helm state init`): take the free leases of agents this
 * machine already runs. A plain lease take: no worktree moves and no resume from a handover (that
 * is `handover.acquire`). An agent this machine had left alone while it was free (a shared home)
 * gets what helmd's start skipped for it (`Supervisor.afterClaim`).
 */

import { ErrorCode, HelmError, invalidParams } from "../../protocol/errors.ts";
import type { LeaseClaim, LeaseClaimParams, LeaseClaimResult } from "../../protocol/lease.ts";
import type { DaemonContext } from "../context.ts";
import { leaseService } from "../lease/gate.ts";
import type { Supervisor } from "../supervisor/supervisor.ts";

export async function claimLeases(
	ctx: DaemonContext,
	supervisor: Supervisor | undefined,
	params: LeaseClaimParams,
): Promise<LeaseClaimResult> {
	const leases = leaseService(ctx);
	if (!leases) throw new HelmError(ErrorCode.Unavailable, "leases are not loaded in this helmd");
	const named = params.agentIds ?? [];
	if (params.all === true && named.length > 0) throw invalidParams("pass agentIds or all, not both");
	if (params.all !== true && named.length === 0) throw invalidParams("name the agents to claim, or pass all");
	const ids =
		params.all === true
			? ctx.store
					.listAgents({ includeArchived: true })
					.map((a) => a.id)
					.sort()
			: named;
	for (const id of ids) if (!ctx.store.getAgent(id)) throw invalidParams(`no agent ${id} on this machine`);

	const { mode } = await leases.refresh();
	const claims: LeaseClaim[] = [];
	for (const agentId of ids) {
		const before = leases.view(agentId);
		const ranHere = leases.actsHere(agentId);
		try {
			const lease = await leases.claim(agentId);
			const outcome = mode === "local" || before.role === "holder" ? "held" : "claimed";
			claims.push({ agentId, outcome, lease });
			if (outcome === "claimed" && !ranHere) supervisor?.afterClaim(agentId);
		} catch (error) {
			const view = leases.view(agentId);
			claims.push({ agentId, outcome: "refused", lease: view, error: (error as Error).message });
		}
	}
	return { machine: leases.machine.id, mode, claims };
}
