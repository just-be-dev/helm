/**
 * Handlers the skeleton implements itself: status, config.get, shutdown, events.subscribe,
 * events.unsubscribe. (`hello` is handled by the server because it identifies the connection.)
 */

import { randomUUID } from "node:crypto";
import { invalidParams } from "../protocol/errors.ts";
import type { HelmEvent } from "../protocol/events.ts";
import { EVENT_NOTIFICATION, type EventNotificationParams, type EventsSubscribeParams } from "../protocol/methods.ts";
import type { DaemonContext } from "./context.ts";
import type { HandlerRegistry } from "./registry.ts";

/** Replay batches larger than this are streamed from the file in one go anyway; it only bounds memory per read. */
const MAX_REPLAY = 100_000;

function matches(event: HelmEvent, params: EventsSubscribeParams): boolean {
	if (params.types && !params.types.includes(event.type)) return false;
	if (params.captainId && event.captainId !== undefined && event.captainId !== params.captainId) return false;
	return true;
}

export function registerCoreHandlers(registry: HandlerRegistry, daemon: DaemonContext): void {
	registry.register("status", (params) => {
		const threads = daemon.store.listThreads();
		const captains = daemon.store.captainDigests({ includeArchived: params.includeArchived === true });
		const stats = daemon.runtimeStats();
		const started = Date.parse(daemon.info.startedAt);
		return {
			daemon: { ...daemon.info, uptimeSeconds: Math.round((Date.now() - started) / 1000) },
			headSeq: daemon.events.headSeq,
			counts: {
				captains: daemon.store.listCaptains().length,
				threads: threads.length,
				running: threads.filter((t) => t.state === "running").length,
				needsInput: threads.filter((t) => t.state === "needs_input").length,
				waiting: stats.waiting,
				processes: stats.processes,
			},
			captains,
		};
	});

	registry.register("config.get", () => ({
		config: daemon.config(),
		path: daemon.paths.config,
		warnings: daemon.configWarnings(),
	}));

	registry.register("shutdown", (_params, ctx) => {
		ctx.afterResponse(() => {
			void daemon.shutdown(`shutdown requested by ${ctx.conn.role}`);
		});
		return { ok: true };
	});

	// Subscriptions of each connection, so events.unsubscribe can find them.
	const subscriptions = new Map<string, () => void>();

	registry.register("events.subscribe", (params, ctx) => {
		if (params.sinceSeq !== undefined && (!Number.isInteger(params.sinceSeq) || params.sinceSeq < 0)) {
			throw invalidParams("sinceSeq must be a non-negative integer");
		}
		const subscriptionId = randomUUID();
		const headSeq = daemon.events.headSeq;
		const replay =
			params.sinceSeq === undefined
				? []
				: daemon.events.readSince(params.sinceSeq, MAX_REPLAY).filter((e) => matches(e, params));

		// Live events are buffered until the response and the replay have been written, so the
		// client sees: response, replayed events (seq <= headSeq), live events (seq > headSeq).
		let ready = false;
		const buffered: HelmEvent[] = [];
		const push = (event: HelmEvent): void => {
			const payload: EventNotificationParams = { subscriptionId, event };
			ctx.notify(EVENT_NOTIFICATION, payload);
		};
		const unsubscribe = daemon.onEvent((event) => {
			if (event.seq <= headSeq || !matches(event, params)) return;
			if (ready) push(event);
			else buffered.push(event);
		});
		const cancel = (): void => {
			unsubscribe();
			subscriptions.delete(subscriptionId);
		};
		subscriptions.set(subscriptionId, cancel);
		ctx.onClose(cancel);
		ctx.afterResponse(() => {
			for (const event of replay) push(event);
			for (const event of buffered.splice(0)) push(event);
			ready = true;
		});
		return { subscriptionId, headSeq, replayCount: replay.length };
	});

	registry.register("events.unsubscribe", (params) => {
		const cancel = subscriptions.get(params.subscriptionId);
		cancel?.();
		return { unsubscribed: cancel !== undefined };
	});
}
