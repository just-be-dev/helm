/**
 * How the supervisor's handlers and the mail plugin find each other per daemon context, without
 * importing each other (the handover gate does the same for leases, `lease/gate.ts`).
 */

import type { DaemonContext } from "../context.ts";
import type { ForwardedMessage, MailService } from "./service.ts";

const services = new WeakMap<DaemonContext, MailService>();
const deliverers = new WeakMap<DaemonContext, (message: ForwardedMessage) => Promise<void>>();

/** The mail service of a running helmd; undefined without the mail plugin (nothing is forwarded). */
export function mailService(ctx: DaemonContext): MailService | undefined {
	return services.get(ctx);
}

export function setMailService(ctx: DaemonContext, service: MailService | undefined): void {
	if (service) services.set(ctx, service);
	else services.delete(ctx);
}

/** The supervisor's handlers: how a forwarded message is delivered on this machine. */
export function setMailDeliverer(ctx: DaemonContext, deliver: (message: ForwardedMessage) => Promise<void>): void {
	deliverers.set(ctx, deliver);
}

export function mailDeliverer(ctx: DaemonContext): ((message: ForwardedMessage) => Promise<void>) | undefined {
	return deliverers.get(ctx);
}
