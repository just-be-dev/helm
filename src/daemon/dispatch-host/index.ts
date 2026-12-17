/**
 * helmd plugin: the Orchestrator host (WP10). Registers the `dispatch.*` methods.
 */

import {
	DISPATCH_EVENT_NOTIFICATION,
	type DispatchEventNotificationParams,
	LEGACY_DISPATCH_EVENT_NOTIFICATION,
} from "../../protocol/dispatch.ts";
import { markDispatchSeen, readDispatchSeen } from "../../store/dispatch-session.ts";
import type { DaemonPlugin } from "../context.ts";
import { DispatchHost, type DispatchHostOptions } from "./host.ts";

export { DispatchHost, type DispatchHostOptions } from "./host.ts";
export { readDispatchTranscript, toDispatchItem } from "./transcript.ts";

export function dispatchHostPlugin(options: DispatchHostOptions = {}): DaemonPlugin {
	return (ctx) => {
		const host = new DispatchHost(ctx, options);
		const h = ctx.handlers;
		h.register("dispatch.state", () => ({ state: host.state() }));
		h.register("dispatch.open", async () => ({ state: await host.open() }));
		h.register("dispatch.send", async (params) => ({
			disposition: await host.send(params.text, params.behavior, params.images, params.replyTo, params.messageId),
		}));
		h.register("dispatch.read", (params) => host.read(params ?? {}));
		h.register("dispatch.abort", async () => ({ aborted: await host.abort() }));
		h.register("dispatch.respond", (params) => ({ ok: host.respond(params.dialogId, params.answer) }));
		h.register("dispatch.new", () => host.newSession());
		h.register("dispatch.stop", async () => ({ stopped: await host.stop() }));
		h.register("dispatch.seen", (params) => {
			const seen =
				params?.until === undefined ? readDispatchSeen(ctx.paths) : markDispatchSeen(ctx.paths, params.until);
			return seen ? { seen } : {};
		});
		h.register("dispatch.subscribe", (_params, hctx) => {
			// A client from before the rename subscribed with `bridge.subscribe` and listens for `bridge.event`.
			const notification = hctx.calledAs?.startsWith("bridge.")
				? LEGACY_DISPATCH_EVENT_NOTIFICATION
				: DISPATCH_EVENT_NOTIFICATION;
			let ready = false;
			const buffered: DispatchEventNotificationParams[] = [];
			const { subscriptionId, cancel } = host.subscribe(hctx.conn.id, (event) => {
				const payload: DispatchEventNotificationParams = { subscriptionId, event };
				if (ready) hctx.notify(notification, payload);
				else buffered.push(payload);
			});
			hctx.onClose(cancel);
			// Events raised before the response is written follow it, in order.
			hctx.afterResponse(() => {
				ready = true;
				for (const payload of buffered.splice(0)) hctx.notify(notification, payload);
			});
			return { subscriptionId, state: host.state() };
		});
		h.register("dispatch.unsubscribe", (params, hctx) => ({
			unsubscribed: host.unsubscribe(params.subscriptionId, hctx.conn.id),
		}));
		const offBusy = ctx.lifecycle.addBusyCheck("Orchestrator host", () => (host.isBusy() ? ["dispatch"] : []));
		const offRecycle = ctx.lifecycle.addRecycler(() => host.recycle());
		return (shutdown) => {
			offBusy();
			offRecycle();
			return host.dispose(shutdown.force === true);
		};
	};
}

export const defaultDispatchHostPlugin: DaemonPlugin = dispatchHostPlugin();
