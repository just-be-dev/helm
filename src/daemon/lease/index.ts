/**
 * helmd plugin: agent leases (portable agents design §2, P0-10). `lease.status/acquire/release/
 * heartbeat`, the heartbeat timer (armed when helmd starts, after the leases of the last fetch are
 * loaded), and the viewer check the supervisor runs before `agent.send` (`gate.ts`).
 *
 * Inert without a state repo remote: every agent is then held here (`mode: "local"`).
 */

import { forbidden, notFound } from "../../protocol/errors.ts";
import type { LeaseView } from "../../protocol/lease.ts";
import { ensureMachine } from "../../store/machine.ts";
import type { DaemonPlugin } from "../context.ts";
import type { HandlerContext } from "../registry.ts";
import { setLeaseService } from "./gate.ts";
import { LeaseService } from "./service.ts";

export interface LeasePluginOptions {
	/** Environment for git (default `process.env`). */
	env?: NodeJS.ProcessEnv;
	heartbeatMs?: number;
	ttlMs?: number;
}

export function leasePlugin(options: LeasePluginOptions = {}): DaemonPlugin {
	return async (ctx) => {
		const log = ctx.log.child("lease");
		const service = new LeaseService({
			home: ctx.paths.home,
			env: options.env ?? process.env,
			machine: ensureMachine(ctx.paths.machine),
			clock: ctx.clock,
			onChange: (view) => ctx.publish({ type: "lease.changed", agentId: view.agentId, lease: view }),
			log,
			...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
			...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
		});
		setLeaseService(ctx, service);

		/** An agent connection acts on its own agent only; others may name any agent. */
		const scoped = (h: HandlerContext, agentId: string | undefined): string | undefined => {
			if (h.conn.role !== "agent") return agentId;
			if (agentId !== undefined && agentId !== h.conn.agentId) throw forbidden("an agent sees only its own lease");
			return h.conn.agentId;
		};

		ctx.handlers.register("lease.status", async (params, h) => {
			const agentId = scoped(h, params.agentId);
			const refreshed = params.fetch === false ? { mode: service.getMode() } : await service.refresh();
			const ids = agentId
				? [agentId]
				: [...new Set([...ctx.store.listAgents().map((a) => a.id), ...service.knownAgents()])].sort();
			const leases: LeaseView[] = ids.map((id) => service.view(id));
			return {
				machine: service.machine.id,
				mode: refreshed.mode,
				leases,
				...("fetchError" in refreshed && refreshed.fetchError ? { fetchError: refreshed.fetchError } : {}),
			};
		});

		ctx.handlers.register("lease.acquire", async (params) => {
			if (!ctx.store.getAgent(params.agentId)) {
				await service.refresh();
				if (!service.knownAgents().includes(params.agentId)) throw notFound(`agent ${params.agentId}`);
			}
			const { view, tookOverFrom } = await service.acquire(params.agentId, { force: params.force === true });
			return { lease: view, ...(tookOverFrom ? { tookOverFrom } : {}) };
		});

		ctx.handlers.register("lease.release", async (params) => ({ lease: await service.release(params.agentId) }));

		ctx.handlers.register("lease.heartbeat", async (params) => {
			if (params.agentId === undefined) return service.heartbeatAll();
			// A stale holder (another machine or epoch took over) is refused with InvalidState.
			return { leases: [await service.heartbeat(params.agentId)], lost: [] };
		});

		// helmd's start: what the last fetch said (no network), then the timer. The first tick fetches.
		try {
			const mode = await service.load();
			log.info(`leases: ${mode}${mode === "shared" ? `, holding ${service.heldAgents().join(", ") || "none"}` : ""}`);
		} catch (error) {
			log.warn(`could not read leases: ${(error as Error).message}`);
		}
		service.start();
		if (service.getMode() === "shared") void service.tick();

		return async () => {
			setLeaseService(ctx, undefined);
			await service.stop();
		};
	};
}

export const defaultLeasePlugin: DaemonPlugin = leasePlugin();
