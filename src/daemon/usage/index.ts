/**
 * helmd plugin: the usage ledger and `usage.summary` (the app's Costs view, `helm costs`, the
 * Orchestrator's `/costs`). See `ledger.ts` for where the numbers come from.
 *
 * The ledger reads its sources when a summary is asked for, a few seconds after a thread's turn
 * settles, and every few minutes (so Orchestrator turns are recorded even when nobody looks). The first
 * read after the ledger is created backfills everything the session files and the routing log
 * still hold.
 *
 * The same interval reads the Claude limits when they are due (`extra.ts`), so extra usage has a
 * history and its warnings (`usage.notice`) come without a costs view open.
 */

import { invalidParams } from "../../protocol/errors.ts";
import { isUsageRange } from "../../protocol/usage.ts";
import { readProfiles } from "../../store/profiles.ts";
import type { DaemonPlugin } from "../context.ts";
import { BillingResolver } from "./billing.ts";
import { ExtraUsageSampler, ExtraUsageStore } from "./extra.ts";
import { type SourceOwner, UsageLedger } from "./ledger.ts";
import { type FetchLike, SubscriptionLimitsReader } from "./limits.ts";
import { authHealthFor } from "../profiles/auth-health.ts";
import { piRenewer, type RenewLogin } from "./renew.ts";
import { summarize } from "./summary.ts";
import { LoginUse } from "./use.ts";

export { type OwnedRow, UsageLedger } from "./ledger.ts";
export { roleOf, summarize } from "./summary.ts";

export interface UsagePluginOptions {
	/** Read the sources this long after a turn settles. Default 3 s. */
	settleDelayMs?: number;
	/** Read them at least this often. Default 5 minutes; 0 turns it off. */
	intervalMs?: number;
	/** Rewrite the ledger compactly past this size (tests). */
	compactBytes?: number;
	/** Environment for Pi's agent directory (`PI_CODING_AGENT_DIR`). Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** HTTP for `usage.limits` (tests). Default: global `fetch`. */
	fetch?: FetchLike;
	/** Renews a login whose token is past its time (tests). Default: through Pi (`renew.ts`). */
	renew?: RenewLogin;
	/** Time source of the limits and extra-usage sampling (tests). Default `Date.now`. */
	now?: () => number;
	/** Receives the ledger, and what the interval runs: a scan, then the limit reads that are due (tests). */
	onReady?: (ledger: UsageLedger, tick: () => Promise<void>) => void;
}

/**
 * The login a source's new rows ran on: the profile its thread's Pi was started on (recorded on the
 * thread; a run on the old login may end after the agent moved), else its agent's profile when the
 * rows are read (moments after the calls). Rows keep it if the agent moves later.
 */
export function sourceProfile(
	owner: SourceOwner,
	store: { getThread(id: string): { profile?: string } | undefined },
	resolver: { profile(agentId: string | undefined): string },
): string {
	const recorded = owner.threadId !== undefined ? store.getThread(owner.threadId)?.profile : undefined;
	return recorded ?? resolver.profile(owner.agentId);
}

export function usagePlugin(options: UsagePluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const env = options.env ?? process.env;
		const resolver = new BillingResolver(ctx.paths, env, (agentId) => ctx.store.getAgent(agentId)?.profile);
		const ledger = new UsageLedger(ctx.paths, {
			threadRole: (_agentId, threadId) => ctx.store.getThread(threadId)?.role,
			billing: (agentId, model, profileId) => resolver.billing(agentId, model, profileId),
			profile: (owner) => sourceProfile(owner, ctx.store, resolver),
			log: (message) => ctx.log.warn(message),
			...(options.compactBytes === undefined ? {} : { compactBytes: options.compactBytes }),
		});
		const now = options.now ?? Date.now;
		const use = new LoginUse(ctx.store, now);
		const scan = (): void => {
			try {
				ledger.scan();
				use.look(limits.logins(), ledger.rows());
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
		const extra = new ExtraUsageStore(ctx.paths.extraUsage, (message, error) => ctx.log.warn(message, error));
		const limits = new SubscriptionLimitsReader(ctx.paths, {
			env,
			now,
			log: ctx.log,
			renew: options.renew ?? piRenewer(ctx.paths, env),
			busy: (login) => use.busy(login),
			onNetworkError: (error) => void ctx.network.report(error),
			// Settings and the profile dropdown say "sign in again" from the same fact as the usage card.
			onLogin: ({ profileId, provider }, refused) => {
				const health = authHealthFor(ctx);
				if (refused) health.report(profileId, provider, "The login was refused: token expired");
				else health.succeed(profileId, provider);
			},
			onRead: (read) => {
				try {
					for (const notice of extra.record(read)) ctx.publish({ type: "usage.notice", ...notice });
					sampler.onRead(read);
				} catch (error) {
					ctx.log.error("usage: could not record extra usage", error);
				}
			},
			...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		});
		const sampler = new ExtraUsageSampler({
			store: extra,
			logins: () => limits.logins(),
			read: (login) => limits.one(login),
			rows: () => ledger.rows(),
			lookup: ctx.store,
			offline: () => ctx.network.status().state === "offline",
			now,
		});
		const tick = async (): Promise<void> => {
			scan();
			try {
				await sampler.tick();
			} catch (error) {
				ctx.log.error("usage: could not sample extra usage", error);
			}
		};
		const intervalMs = options.intervalMs ?? 5 * 60_000;
		const interval = intervalMs > 0 ? setInterval(() => void tick(), intervalMs) : undefined;
		interval?.unref();
		ctx.handlers.register("usage.limits", async (params) => {
			const p = params ?? {};
			if (p.refresh !== undefined && typeof p.refresh !== "boolean") throw invalidParams("refresh must be a boolean");
			if (p.look !== undefined && typeof p.look !== "boolean") throw invalidParams("look must be a boolean");
			return limits.read({ refresh: p.refresh === true, look: p.look === true });
		});
		ctx.handlers.register("usage.summary", (params) => {
			const p = params ?? {};
			if (p.range !== undefined && !isUsageRange(p.range)) throw invalidParams("range must be today, 7d, 30d or all");
			if (p.topThreads !== undefined && (!Number.isInteger(p.topThreads) || p.topThreads < 1)) {
				throw invalidParams("topThreads must be a positive integer");
			}
			if (p.agentId !== undefined && typeof p.agentId !== "string") throw invalidParams("agentId must be a string");
			if (p.profileId !== undefined && typeof p.profileId !== "string")
				throw invalidParams("profileId must be a string");
			scan();
			const result = summarize(ledger.rows(), ctx.store, p, now());
			const names = new Map(readProfiles(ctx.paths).profiles.map((c) => [c.id, c.name]));
			for (const row of result.byProfile ?? []) {
				const name = names.get(row.profileId);
				if (name) row.name = name;
			}
			if (p.agentId === undefined) {
				const range = { range: result.range, ...(p.profileId === undefined ? {} : { profileId: p.profileId }) };
				const history = extra.history(ledger.rows(), ctx.store, range, now());
				for (const h of history) {
					const name = names.get(h.profileId);
					if (name) h.profileName = name;
				}
				if (history.length > 0) result.extraUsage = history;
			}
			return result;
		});
		options.onReady?.(ledger, tick);
		return () => {
			off();
			if (timer) clearTimeout(timer);
			if (interval) clearInterval(interval);
			scan();
			extra.flush();
		};
	};
}

export const defaultUsagePlugin: DaemonPlugin = usagePlugin();
