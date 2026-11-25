/**
 * A helmd plugin that serves fixture captains, digests, threads and transcripts, standing in for
 * the supervisor (WP2) at the protocol boundary. Used by the ui tests and by the manual TUI
 * check (`fixture-helmd.ts`).
 */

import type { DaemonContext, DaemonPlugin } from "../../src/daemon/context.ts";
import { ACTIVITY_NOTIFICATION, type ThreadActivity } from "../../src/protocol/activity.ts";
import { notFound } from "../../src/protocol/errors.ts";
import type { HelmEventInput } from "../../src/protocol/events.ts";
import type { StatusResult } from "../../src/protocol/methods.ts";
import type { CaptainDigest, Thread, TranscriptItem } from "../../src/protocol/model.ts";
import { renderCaptainDigest, renderGlobalDigest } from "../../src/store/digest.ts";

export interface FixtureWorld {
	captains: CaptainDigest[];
	threads: Thread[];
	transcripts: Record<string, TranscriptItem[]>;
	/** Requests the handlers received, newest last ("method:json"). */
	calls: string[];
	headSeqBump?: number;
	/** Served by `activity.*` when set (otherwise the methods stay "not implemented", like an old helmd). */
	activity?: ThreadActivity[];
}

export interface FixtureDaemon {
	plugin: DaemonPlugin;
	world: FixtureWorld;
	/** Publish an event through the running daemon (after it started). */
	publish(event: HelmEventInput): void;
	ctx(): DaemonContext;
	/** Replace the activity picture and push it to subscribers. */
	setActivity(threads: ThreadActivity[]): void;
}

function recount(world: FixtureWorld): void {
	for (const c of world.captains) {
		const mine = world.threads.filter((t) => t.captainId === c.captainId && t.state !== "archived");
		c.running = mine.filter((t) => t.state === "running").length;
		c.needsInput = mine.filter((t) => t.state === "needs_input").length;
		const own = mine.find((t) => t.role === "captain");
		if (own) c.captainThreadState = own.state;
	}
}

export function fixtureDaemon(world: FixtureWorld): FixtureDaemon {
	let daemon: DaemonContext | undefined;
	const activitySubs = new Map<string, (threads: ThreadActivity[]) => void>();
	const plugin: DaemonPlugin = (ctx) => {
		daemon = ctx;
		const h = ctx.handlers;
		const log = (method: string, params: unknown) => world.calls.push(`${method}:${JSON.stringify(params)}`);
		const findThread = (id: string): Thread => {
			const t = world.threads.find((x) => x.id === id);
			if (!t) throw notFound(`thread ${id}`);
			return t;
		};
		h.register(
			"status",
			(): StatusResult => {
				recount(world);
				const live = world.threads.filter((t) => t.state !== "archived");
				return {
					daemon: { ...ctx.info, uptimeSeconds: 1 },
					headSeq: ctx.events.headSeq,
					counts: {
						captains: world.captains.length,
						threads: live.length,
						running: live.filter((t) => t.state === "running").length,
						needsInput: live.filter((t) => t.state === "needs_input").length,
						waiting: live.filter((t) => t.queuedSince).length,
						processes: 0,
					},
					usage: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
					captains: structuredClone(world.captains),
				};
			},
			{ replace: true },
		);
		h.register("thread.list", (params) => {
			const list = world.threads.filter(
				(t) =>
					(params.includeArchived || t.state !== "archived") && (!params.captainId || t.captainId === params.captainId),
			);
			return { threads: structuredClone(list) };
		});
		h.register("thread.get", (params) => ({ thread: structuredClone(findThread(params.threadId ?? "")) }));
		h.register("thread.read", (params) => {
			log("thread.read", params);
			const thread = structuredClone(findThread(params.threadId));
			if (!params.transcript) return { thread };
			const all = world.transcripts[params.threadId] ?? [];
			const limit = params.limit ?? 50;
			const items = all.slice(-limit);
			const result: {
				thread: Thread;
				transcript: { items: TranscriptItem[]; lastEntryId?: string; truncated?: boolean };
			} = {
				thread,
				transcript: { items },
			};
			const last = items.at(-1)?.entryId;
			if (last) result.transcript.lastEntryId = last;
			if (all.length > items.length) result.transcript.truncated = true;
			return result;
		});
		h.register("digest.get", (params) => {
			log("digest.get", params);
			recount(world);
			if (params.captainId) {
				const c = world.captains.find((x) => x.captainId === params.captainId);
				if (!c) throw notFound(`captain ${params.captainId}`);
				return { captains: [structuredClone(c)], markdown: renderCaptainDigest(c.name, c.digest) };
			}
			return { captains: structuredClone(world.captains), markdown: renderGlobalDigest(world.captains, "fixture") };
		});
		h.register("captain.send", (params) => {
			log("captain.send", params);
			const c = world.captains.find((x) => x.captainId === params.captainId);
			if (!c) throw notFound(`captain ${params.captainId}`);
			return {
				captainId: c.captainId,
				threadId: `${c.captainId}-captain`,
				messageId: params.messageId ?? "m-1",
				delivery: "started",
			};
		});
		h.register("needsYou.answer", (params) => {
			log("needsYou.answer", params);
			const c = world.captains.find((x) => x.captainId === params.captainId);
			const item = c?.digest.needsYou.find((i) => i.id === params.itemId);
			if (!c || !item) throw notFound(`needs-you item ${params.itemId}`);
			const answer: NonNullable<typeof item.answer> = { answeredAt: new Date().toISOString(), messageId: "a-1" };
			if (params.option) answer.option = params.option;
			if (params.text) answer.text = params.text;
			item.answer = answer;
			ctx.publish({
				type: "digest.changed",
				captainId: c.captainId,
				digest: structuredClone(c.digest),
				needsYouChanged: false,
			});
			const send = {
				captainId: c.captainId,
				threadId: `${c.captainId}-captain`,
				messageId: "a-1",
				delivery: "started" as const,
			};
			return { captainId: c.captainId, item: structuredClone(item), digest: structuredClone(c.digest), send };
		});
		h.register("thread.send", (params) => {
			log("thread.send", params);
			findThread(params.threadId);
			return { threadId: params.threadId, delivery: "queued" };
		});
		h.register("thread.stop", (params) => {
			log("thread.stop", params);
			const t = findThread(params.threadId);
			const prev = t.state;
			t.state = "stopped";
			ctx.publish({ type: "thread.state", captainId: t.captainId, threadId: t.id, state: "stopped", prev });
			return { thread: structuredClone(t) };
		});
		h.register("thread.archive", (params) => {
			log("thread.archive", params);
			const t = findThread(params.threadId);
			t.state = "archived";
			ctx.publish({ type: "thread.archived", captainId: t.captainId, threadId: t.id, thread: structuredClone(t) });
			return { thread: structuredClone(t) };
		});
		if (world.activity) {
			h.register("activity.get", (params) => ({
				threads: structuredClone(
					(world.activity ?? []).filter((a) => !params.threadId || a.threadId === params.threadId),
				),
			}));
			h.register("activity.subscribe", (_params, hctx) => {
				const subscriptionId = `act-${activitySubs.size + 1}`;
				activitySubs.set(subscriptionId, (threads) =>
					hctx.notify(ACTIVITY_NOTIFICATION, { subscriptionId, threads: structuredClone(threads) }),
				);
				hctx.onClose(() => activitySubs.delete(subscriptionId));
				return { subscriptionId, threads: structuredClone(world.activity ?? []) };
			});
			h.register("activity.unsubscribe", (params) => ({ unsubscribed: activitySubs.delete(params.subscriptionId) }));
		}
		return undefined;
	};
	return {
		plugin,
		world,
		setActivity(threads) {
			world.activity = threads;
			for (const send of activitySubs.values()) send(threads);
		},
		publish(event) {
			if (!daemon) throw new Error("daemon not started");
			daemon.publish(event);
		},
		ctx() {
			if (!daemon) throw new Error("daemon not started");
			return daemon;
		},
	};
}
