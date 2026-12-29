/**
 * `activity.get`, `activity.subscribe`, `activity.unsubscribe`: the protocol face of the
 * `ActivityTracker`. Subscribers get the whole picture of running threads, at most once per
 * `ACTIVITY_THROTTLE_MS`, and only when it changed.
 */

import { randomUUID } from "node:crypto";
import {
	ACTIVITY_NOTIFICATION,
	ACTIVITY_THROTTLE_MS,
	type ActivityNotificationParams,
	type ThreadActivity,
} from "../../protocol/activity.ts";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { DaemonContext } from "../context.ts";
import { type ActivityTracker, Throttle, type ThrottleTimers } from "./activity.ts";

export interface ActivityHandlerOptions {
	throttleMs?: number;
	timers?: ThrottleTimers;
}

interface Subscriber {
	connId: string;
	cancel: () => void;
}

export function registerActivityHandlers(
	ctx: DaemonContext,
	tracker: ActivityTracker,
	options: ActivityHandlerOptions = {},
): () => void {
	const subscribers = new Map<string, Subscriber>();
	const h = ctx.handlers;

	// Thread states and names change outside Pi's stream (queued, stopped, archived, renamed).
	const offEvents = ctx.onEvent((event) => {
		if (event.type === "thread.state") tracker.onThreadState(event.threadId, event.state);
		else if (event.type === "thread.archived") tracker.forget(event.threadId);
		else if (event.type === "agent.changed" && event.change === "updated") tracker.refresh();
		else if (event.type === "thread.progress" || event.type === "thread.background") tracker.refresh();
	});

	h.register("activity.get", (params) => {
		const p = params ?? {};
		if (p.threadId) {
			const one = tracker.get(p.threadId);
			if (!one) throw new HelmError(ErrorCode.NotFound, `no thread ${p.threadId}`);
			return { threads: [one] };
		}
		return { threads: tracker.snapshot(p.agentId ? { agentId: p.agentId } : {}) };
	});

	h.register("activity.subscribe", (params, hctx) => {
		const filter = params?.agentId ? { agentId: params.agentId } : {};
		const subscriptionId = `act-${randomUUID()}`;
		let ready = false;
		let lastSent = "";
		const initial = tracker.snapshot(filter);
		lastSent = JSON.stringify(initial);
		const send = (): void => {
			if (!ready) return;
			const threads: ThreadActivity[] = tracker.snapshot(filter);
			const key = JSON.stringify(threads);
			if (key === lastSent) return;
			lastSent = key;
			const payload: ActivityNotificationParams = { subscriptionId, threads };
			hctx.notify(ACTIVITY_NOTIFICATION, payload);
		};
		const throttle = new Throttle(send, options.throttleMs ?? ACTIVITY_THROTTLE_MS, options.timers);
		const off = tracker.onChange(() => throttle.trigger());
		const cancel = (): void => {
			off();
			throttle.dispose();
			subscribers.delete(subscriptionId);
		};
		subscribers.set(subscriptionId, { connId: hctx.conn.id, cancel });
		hctx.onClose(cancel);
		hctx.afterResponse(() => {
			ready = true;
			send(); // anything that changed before the response was written
		});
		return { subscriptionId, threads: initial };
	});

	h.register("activity.unsubscribe", (params, hctx) => {
		const sub = subscribers.get(params.subscriptionId);
		if (!sub || sub.connId !== hctx.conn.id) return { unsubscribed: false };
		sub.cancel();
		return { unsubscribed: true };
	});

	return () => {
		offEvents();
		for (const sub of [...subscribers.values()]) sub.cancel();
	};
}
