/**
 * helmd plugin: the usage ledger and `usage.summary` (the app's Costs view, `helm costs`, the
 * Dispatch's `/costs`). See `ledger.ts` for where the numbers come from.
 *
 * The ledger reads its sources when a summary is asked for, a few seconds after a thread's turn
 * settles, and every few minutes (so Dispatch turns are recorded even when nobody looks). The first
 * read after the ledger is created backfills everything the session files and the routing log
 * still hold.
 */

import { invalidParams } from "../../protocol/errors.ts";
import { isUsageRange } from "../../protocol/usage.ts";
import { readCharters } from "../../store/charters.ts";
import type { DaemonPlugin } from "../context.ts";
import { UsageLedger } from "./ledger.ts";
import { summarize } from "./summary.ts";

export { type OwnedRow, UsageLedger } from "./ledger.ts";
export { roleOf, summarize } from "./summary.ts";

export interface UsagePluginOptions {
	/** Read the sources this long after a turn settles. Default 3 s. */
	settleDelayMs?: number;
	/** Read them at least this often. Default 5 minutes; 0 turns it off. */
	intervalMs?: number;
	/** Rewrite the ledger compactly past this size (tests). */
	compactBytes?: number;
	/** Receives the ledger (tests). */
	onReady?: (ledger: UsageLedger) => void;
}

export function usagePlugin(options: UsagePluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const ledger = new UsageLedger(ctx.paths, {
			threadRole: (_captainId, threadId) => ctx.store.getThread(threadId)?.role,
			log: (message) => ctx.log.warn(message),
			...(options.compactBytes === undefined ? {} : { compactBytes: options.compactBytes }),
		});
		const scan = (): void => {
			try {
				ledger.scan();
			} catch (error) {
				ctx.log.error("usage: scan failed", error);
			}
		};
		let timer: NodeJS.Timeout | undefined;
		const soon = (): void => {
			if (timer) return;
			timer = setTimeout(() => {
				timer = undefined;
				scan();
			}, options.settleDelayMs ?? 3000);
			timer.unref();
		};
		const off = ctx.onEvent((event) => {
			if (event.type === "thread.reply" || event.type === "daemon.started" || event.type === "work.changed") soon();
		});
		const intervalMs = options.intervalMs ?? 5 * 60_000;
		const interval = intervalMs > 0 ? setInterval(scan, intervalMs) : undefined;
		interval?.unref();

		ctx.handlers.register("usage.summary", (params) => {
			const p = params ?? {};
			if (p.range !== undefined && !isUsageRange(p.range)) throw invalidParams("range must be today, 7d, 30d or all");
			if (p.topThreads !== undefined && (!Number.isInteger(p.topThreads) || p.topThreads < 1)) {
				throw invalidParams("topThreads must be a positive integer");
			}
			if (p.captainId !== undefined && typeof p.captainId !== "string")
				throw invalidParams("captainId must be a string");
			scan();
			const result = summarize(ledger.rows(), ctx.store, p);
			const names = new Map(readCharters(ctx.paths).charters.map((c) => [c.id, c.name]));
			for (const row of result.byCharter ?? []) {
				const name = names.get(row.charterId);
				if (name) row.name = name;
			}
			return result;
		});
		options.onReady?.(ledger);
		return () => {
			off();
			if (timer) clearTimeout(timer);
			if (interval) clearInterval(interval);
			scan();
		};
	};
}

export const defaultUsagePlugin: DaemonPlugin = usagePlugin();
