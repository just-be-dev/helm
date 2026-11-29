/**
 * Handlers the skeleton implements itself: status, config.get, shutdown, events.subscribe,
 * events.unsubscribe, routing.log, routing.recent, network.report. (`hello` is handled by the server because it
 * identifies the connection.)
 */

import { randomUUID } from "node:crypto";
import { invalidParams } from "../protocol/errors.ts";
import type { HelmEvent } from "../protocol/events.ts";
import {
	EVENT_NOTIFICATION,
	type EventNotificationParams,
	type EventsSubscribeParams,
	type StatusResult,
} from "../protocol/methods.ts";
import type { RoutingDecisionRecord, ThreadUsage } from "../protocol/model.ts";
import { emptyUsage } from "../store/store.ts";
import type { DaemonContext } from "./context.ts";
import { MAX_SCHEDULE_MS } from "./lifecycle.ts";
import type { HandlerContext, HandlerRegistry } from "./registry.ts";

function matches(event: HelmEvent, params: EventsSubscribeParams): boolean {
	if (params.types && !params.types.includes(event.type)) return false;
	if (params.captainId && event.captainId !== undefined && event.captainId !== params.captainId) return false;
	return true;
}

function totalUsage(daemon: DaemonContext): ThreadUsage {
	const usage = emptyUsage();
	for (const t of daemon.store.listThreads({ includeArchived: true })) {
		usage.turns += t.usage.turns;
		usage.inputTokens += t.usage.inputTokens;
		usage.outputTokens += t.usage.outputTokens;
		usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (t.usage.cacheReadTokens ?? 0);
		usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (t.usage.cacheWriteTokens ?? 0);
		usage.costUsd += t.usage.costUsd;
		if (t.usage.subscriptionUsd) usage.subscriptionUsd = (usage.subscriptionUsd ?? 0) + t.usage.subscriptionUsd;
	}
	return usage;
}

/** `onlyCaptainId`: a crew connection sees only its own captain's digest entry. */
function status(daemon: DaemonContext, includeArchived: boolean, onlyCaptainId?: string): StatusResult {
	const threads = daemon.store.listThreads();
	const stats = daemon.runtimeStats();
	const started = Date.parse(daemon.info.startedAt);
	const pendingRestart = daemon.lifecycle.pendingRestart();
	return {
		daemon: {
			...daemon.info,
			...(pendingRestart ? { pendingRestart } : {}),
			network: daemon.network.status(),
			uptimeSeconds: Math.round((Date.now() - started) / 1000),
		},
		headSeq: daemon.events.headSeq,
		oldestSeq: daemon.events.oldestSeq,
		counts: {
			captains: daemon.store.listCaptains().length,
			threads: threads.length,
			running: threads.filter((t) => t.state === "running").length,
			needsInput: threads.filter((t) => t.state === "needs_input").length,
			waiting: stats.waiting,
			processes: stats.processes,
		},
		usage: totalUsage(daemon),
		captains: daemon.store
			.captainDigests({ includeArchived })
			.filter((c) => onlyCaptainId === undefined || c.captainId === onlyCaptainId),
	};
}

/** events.subscribe: replay from `sinceSeq`, then live events, in seq order without gaps. */
function subscribe(
	daemon: DaemonContext,
	subscriptions: Map<string, { connId: string; cancel: () => void }>,
	requested: EventsSubscribeParams,
	ctx: HandlerContext,
) {
	if (requested.sinceSeq !== undefined && (!Number.isInteger(requested.sinceSeq) || requested.sinceSeq < 0)) {
		throw invalidParams("sinceSeq must be a non-negative integer");
	}
	// Children only see their own captain's events (and events without a captainId).
	const params: EventsSubscribeParams =
		ctx.conn.role === "captain" || ctx.conn.role === "crew"
			? { ...requested, captainId: ctx.conn.captainId }
			: requested;
	const subscriptionId = randomUUID();
	const headSeq = daemon.events.headSeq;
	const replay =
		params.sinceSeq === undefined ? [] : daemon.events.readSince(params.sinceSeq).filter((e) => matches(e, params));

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
	subscriptions.set(subscriptionId, { connId: ctx.conn.id, cancel });
	ctx.onClose(cancel);
	ctx.afterResponse(() => {
		for (const event of replay) push(event);
		for (const event of buffered.splice(0)) push(event);
		ready = true;
	});
	return { subscriptionId, headSeq, replayCount: replay.length, oldestSeq: daemon.events.oldestSeq };
}

export function registerCoreHandlers(registry: HandlerRegistry, daemon: DaemonContext): void {
	registry.register("status", (params, ctx) =>
		status(daemon, params.includeArchived === true, ctx.conn.role === "crew" ? (ctx.conn.captainId ?? "") : undefined),
	);

	// A Pi process's model call failed on what looks like a network error: check the network now.
	registry.register("network.report", async (params) => {
		const error = typeof params?.error === "string" ? params.error.slice(0, 500) : "network error";
		return { network: await daemon.network.report(error) };
	});

	registry.register("config.get", () => ({
		config: daemon.config(),
		path: daemon.paths.config,
		warnings: daemon.configWarnings(),
	}));

	registry.register("shutdown", (params, ctx) => {
		const force = params?.force === true;
		ctx.afterResponse(() => {
			void daemon.shutdown(`shutdown requested by ${ctx.conn.role}`, { force });
		});
		return { ok: true };
	});

	registry.register("daemon.restart", (params, ctx) => {
		if (params?.cancel === true) return { restarting: false, cancelled: daemon.lifecycle.cancelRestart() };
		const reason =
			typeof params?.reason === "string" && params.reason.trim()
				? params.reason.trim()
				: `requested by ${ctx.conn.role}`;
		let at: number | undefined;
		if (params?.at !== undefined) {
			at = typeof params.at === "string" ? Date.parse(params.at) : Number.NaN;
			if (!Number.isFinite(at)) throw invalidParams("at must be an ISO 8601 time");
			if (at - Date.now() > MAX_SCHEDULE_MS) throw invalidParams("at must be within 24 days");
		}
		const grace = params?.graceMinutes;
		if (grace !== undefined && (typeof grace !== "number" || !Number.isFinite(grace) || grace < 0))
			throw invalidParams("graceMinutes must be a number ≥ 0");
		if (params?.drain === true || params?.whenIdle === true || at !== undefined) {
			return daemon.lifecycle.restart(reason, {
				...(params?.drain === true ? { drain: true } : params?.whenIdle === true ? { whenIdle: true } : {}),
				...(at !== undefined ? { at } : {}),
				...(grace !== undefined ? { graceMs: grace * 60 * 1000 } : {}),
			});
		}
		// Answer first, then go down.
		ctx.afterResponse(() => {
			daemon.lifecycle.restart(reason);
		});
		return { restarting: true };
	});

	const subscriptions = new Map<string, { connId: string; cancel: () => void }>();
	registry.register("events.subscribe", (params, ctx) => subscribe(daemon, subscriptions, params, ctx));
	registry.register("events.unsubscribe", (params, ctx) => {
		const sub = subscriptions.get(params.subscriptionId);
		if (!sub || sub.connId !== ctx.conn.id) return { unsubscribed: false };
		sub.cancel();
		return { unsubscribed: true };
	});

	registry.register("routing.log", (params) => {
		const input = params.record;
		if (!input || typeof input.messageId !== "string" || typeof input.text !== "string" || !input.step) {
			throw invalidParams("record needs messageId, text, and step");
		}
		const record: RoutingDecisionRecord = { ...input, kind: "decision", time: input.time ?? new Date().toISOString() };
		return { record: daemon.routing.append(record) };
	});

	registry.register("routing.recent", (params) => ({
		records: daemon.routing.recent(params.limit ?? 50, params.kind),
	}));
}
