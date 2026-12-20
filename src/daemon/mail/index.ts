/**
 * helmd plugin: forwarded messages (`service.ts`). A send to an agent another machine holds goes to
 * that agent's inbox on the state remote; the holder delivers it and relays the reply back.
 *
 * The supervisor's handlers register how a forwarded message is delivered (`setMailDeliverer`) and
 * ask `mailService(ctx)` where to forward; both are looked up when used, so plugin order does not
 * matter. Handover requests ("Switch here" on a viewer) use the handover plugin's release and
 * acquire (`setHandoverMoves`) the same way. Inert without a state remote (the lease plugin's `local` mode).
 */

import { join } from "node:path";
import { ensureMachine } from "../../store/machine.ts";
import type { DaemonPlugin } from "../context.ts";
import { leaseService } from "../lease/gate.ts";
import { supervisorOf } from "../supervisor/index.ts";
import { remoteDrive } from "../transfer/gate.ts";
import { handoverMoves, mailDeliverer, setMailService } from "./gate.ts";
import { MailService } from "./service.ts";

export { mailService, setHandoverMoves, setMailDeliverer } from "./gate.ts";
export type { DeliveredEntry, ForwardedMessage } from "./service.ts";

export interface MailPluginOptions {
	/** Environment for git (default `process.env`). */
	env?: NodeJS.ProcessEnv;
	/** How often the mailboxes are polled (default `DEFAULT_MAIL_POLL_MS`). */
	pollMs?: number;
}

export function mailPlugin(options: MailPluginOptions = {}): DaemonPlugin {
	return async (ctx) => {
		const service = new MailService({
			state: { home: ctx.paths.home, env: options.env ?? process.env, machine: ensureMachine(ctx.paths.machine) },
			ledgerPath: join(ctx.paths.runDir, "mail.json"),
			clock: ctx.clock,
			log: ctx.log.child("mail"),
			...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
			leases: () => leaseService(ctx),
			runsHere: (agentId) => supervisorOf(ctx)?.runsHere(agentId) ?? false,
			deliver: () => mailDeliverer(ctx),
			handover: () => {
				const moves = handoverMoves(ctx);
				const supervisor = supervisorOf(ctx);
				if (!moves || !supervisor) return undefined;
				return { ...moves, idle: (agentId) => supervisor.isAgentIdle(agentId) };
			},
			publish: (event) => {
				ctx.publish(event);
			},
			serveDrive: () => {
				const drive = remoteDrive(ctx);
				return drive ? (agentId, path, node) => drive.serve(agentId, path, node) : undefined;
			},
		});
		setMailService(ctx, service);
		const off = ctx.onEvent((event) => service.onEvent(event));
		service.start();
		service.poke();
		return async () => {
			off();
			setMailService(ctx, undefined);
			await service.stop();
		};
	};
}

export const defaultMailPlugin: DaemonPlugin = mailPlugin();
