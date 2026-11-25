/**
 * helmd plugin: the bridge host (WP10). Registers the `bridge.*` methods.
 */

import { BRIDGE_EVENT_NOTIFICATION, type BridgeEventNotificationParams } from "../../protocol/bridge.ts";
import type { DaemonPlugin } from "../context.ts";
import { BridgeHost, type BridgeHostOptions } from "./host.ts";

export { BridgeHost, type BridgeHostOptions } from "./host.ts";
export { readBridgeTranscript, toBridgeItem } from "./transcript.ts";

export function bridgeHostPlugin(options: BridgeHostOptions = {}): DaemonPlugin {
	return (ctx) => {
		const host = new BridgeHost(ctx, options);
		const h = ctx.handlers;
		h.register("bridge.state", () => ({ state: host.state() }));
		h.register("bridge.open", async () => ({ state: await host.open() }));
		h.register("bridge.send", async (params) => ({
			disposition: await host.send(params.text, params.behavior, params.images),
		}));
		h.register("bridge.read", (params) => host.read(params ?? {}));
		h.register("bridge.abort", async () => ({ aborted: await host.abort() }));
		h.register("bridge.respond", (params) => ({ ok: host.respond(params.dialogId, params.answer) }));
		h.register("bridge.new", () => host.newSession());
		h.register("bridge.stop", async () => ({ stopped: await host.stop() }));
		h.register("bridge.subscribe", (_params, hctx) => {
			let ready = false;
			const buffered: BridgeEventNotificationParams[] = [];
			const { subscriptionId, cancel } = host.subscribe(hctx.conn.id, (event) => {
				const payload: BridgeEventNotificationParams = { subscriptionId, event };
				if (ready) hctx.notify(BRIDGE_EVENT_NOTIFICATION, payload);
				else buffered.push(payload);
			});
			hctx.onClose(cancel);
			// Events raised before the response is written follow it, in order.
			hctx.afterResponse(() => {
				ready = true;
				for (const payload of buffered.splice(0)) hctx.notify(BRIDGE_EVENT_NOTIFICATION, payload);
			});
			return { subscriptionId, state: host.state() };
		});
		h.register("bridge.unsubscribe", (params, hctx) => ({
			unsubscribed: host.unsubscribe(params.subscriptionId, hctx.conn.id),
		}));
		const offBusy = ctx.lifecycle.addBusyCheck("bridge host", () => (host.isBusy() ? ["bridge"] : []));
		const offRecycle = ctx.lifecycle.addRecycler(() => host.recycle());
		return (shutdown) => {
			offBusy();
			offRecycle();
			return host.dispose(shutdown.force === true);
		};
	};
}

export const defaultBridgeHostPlugin: DaemonPlugin = bridgeHostPlugin();
