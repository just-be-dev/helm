/**
 * How other plugins (the supervisor) ask the lease plugin whether this machine may run an agent,
 * without depending on plugin order: the lease plugin registers its service for the daemon
 * context, and the check looks it up when called. No lease plugin (tests that do not load it):
 * nothing is fenced.
 */

import type { DaemonContext } from "../context.ts";
import type { LeaseService } from "./service.ts";

const services = new WeakMap<DaemonContext, LeaseService>();

export function setLeaseService(ctx: DaemonContext, service: LeaseService | undefined): void {
	if (service) services.set(ctx, service);
	else services.delete(ctx);
}

export function leaseService(ctx: DaemonContext): LeaseService | undefined {
	return services.get(ctx);
}

/** Throws `InvalidState` (data `{ reason: "lease", holder, epoch }`) when another machine holds `agentId`. */
export function assertNotViewer(ctx: DaemonContext, agentId: string, what?: string): void {
	services.get(ctx)?.assertNotViewer(agentId, what);
}
