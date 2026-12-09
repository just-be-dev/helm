/**
 * How the ui module (WP4) sends a user message through the Orchestrator module's router (WP3) without
 * importing it: Orchestrator registers a link for its `HelmExtension` (both modules get the same
 * object), and the ui module looks it up when the user messages an agent from the `/helm`
 * dashboard. Sending through Orchestrator gives one routed item in the thread, a `routing.log`
 * decision, and makes the message the one `/reroute` moves.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DeliveryMode, DeliveryOutcome } from "../../protocol/model.ts";

export interface RouterLink {
	/** Send `text` to an agent as the user (routing step "command"). Throws when it was not sent. */
	sendUserMessage(
		ctx: ExtensionContext,
		req: { agentId: string; text: string; mode?: DeliveryMode; note?: string },
	): Promise<{ agentId: string; messageId: string; delivery: DeliveryOutcome; duplicate?: boolean; kept?: string }>;
}

const links = new WeakMap<WeakKey, RouterLink>();

export function setRouterLink(owner: WeakKey, link: RouterLink | undefined): void {
	if (link) links.set(owner, link);
	else links.delete(owner);
}

export function routerLink(owner: WeakKey): RouterLink | undefined {
	return links.get(owner);
}
