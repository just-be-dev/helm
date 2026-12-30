/**
 * Pull request tracking in helmd (docs/DESIGN.md "Pull requests"): agents and threads register
 * the PRs they open (`digest.pullRequest`, the `pull_request` tool), the `gh pr create` detector
 * catches the ones they forget, and this poller keeps `Digest.pullRequests` current with one
 * batched `gh api graphql` call.
 *
 * - Only on the machine that acts for the agent (`actsHere`), never for archived agents.
 * - Every minute it polls the PRs that are due: a PR registered in the last 10 minutes every
 *   minute, one with no GitHub activity for 3 days every 30 minutes, else every 5 minutes. Merged
 *   and closed ones are not polled.
 * - A poll that changes nothing writes nothing (no `digest.changed`).
 * - A commit whose CI fails wakes the agent once (`PullRequest.ciFailedCommits` remembers which).
 * - When `gh` is missing or logged out, the PRs say so (`PullRequest.error`) and polling backs off.
 */

import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { PullRequestRef } from "../../protocol/pull-requests.ts";
import { isClosedPullRequest, pullRequestKey } from "../../protocol/pull-requests.ts";
import { newDigestItemId } from "../../store/digest.ts";
import type { ClockTimer } from "../clock.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import { digestsOf } from "../supervisor/digests.ts";
import { supervisorOf } from "../supervisor/index.ts";
import { applyPoll, type CiFailure, type PullNote } from "./apply.ts";
import { PrCreateDetector } from "./detect.ts";
import { type GhClient, type GhPull, ghCli } from "./gh.ts";

const MINUTE = 60_000;
export const PULLS_TICK_MS = MINUTE;
const BURST_MS = 10 * MINUTE;
const NORMAL_MS = 5 * MINUTE;
const QUIET_MS = 30 * MINUTE;
const QUIET_AFTER_MS = 3 * 24 * 60 * MINUTE;
/** After a failed batch: a missing or logged-out `gh` waits longer than a network blip. */
const FAIL_BACKOFF_MS = { setup: QUIET_MS, other: NORMAL_MS };
/** A new registration is checked this soon (title, state) instead of at the next tick. */
const SOON_MS = 2_000;
const BATCH_MAX = 40;

/** A running poller, for tests: poll now (`all`: every open PR, due or not), feed the detector. */
export interface Pulls {
	poll(all?: boolean): Promise<void>;
	detector: PrCreateDetector;
}

const byDaemon = new WeakMap<DaemonContext, Pulls>();

export function pullsOf(ctx: DaemonContext): Pulls | undefined {
	return byDaemon.get(ctx);
}

export interface PullsOptions {
	gh?: GhClient;
}

export function pullsPlugin(options: PullsOptions = {}): DaemonPlugin {
	return (ctx: DaemonContext) => {
		const digests = digestsOf(ctx);
		const supervisor = supervisorOf(ctx);
		if (!digests || !supervisor) {
			ctx.log.warn("pulls: no supervisor; pull requests are not tracked");
			return () => undefined;
		}
		const gh = options.gh ?? ghCli();
		/** When each agent's PR was last polled, by "agentId pr-key" (in memory: a restart polls all once). */
		const lastPolled = new Map<string, number>();
		let failUntil = 0;
		let lastError = "";
		let running: Promise<void> | undefined;
		let soon: ClockTimer | undefined;
		let closed = false;

		const interval = (p: { registeredAt: string; ghUpdatedAt?: string }, now: number): number => {
			if (now - Date.parse(p.registeredAt) < BURST_MS) return MINUTE;
			if (p.ghUpdatedAt && now - Date.parse(p.ghUpdatedAt) > QUIET_AFTER_MS) return QUIET_MS;
			return NORMAL_MS;
		};

		/** The agents to poll now, each with the keys of its due PRs. */
		const due = (now: number, all: boolean): Map<string, PullRequestRef[]> => {
			const out = new Map<string, PullRequestRef[]>();
			for (const agent of ctx.store.listAgents()) {
				if (agent.state === "archived" || !actsHere(ctx, agent.id)) continue;
				for (const p of ctx.store.getDigest(agent.id).pullRequests ?? []) {
					if (isClosedPullRequest(p)) continue;
					const last = lastPolled.get(`${agent.id} ${pullRequestKey(p)}`);
					if (!all && last !== undefined && now - last < interval(p, now) - 1_000) continue;
					const refs = out.get(agent.id) ?? [];
					refs.push({ repo: p.repo, number: p.number, url: p.url });
					out.set(agent.id, refs);
				}
			}
			return out;
		};

		/** Wake the agent for a failed commit, with whatever else its wake window collects. */
		const tellCiFailed = (agentId: string, threadId: string, failure: CiFailure): void => {
			ctx.log.info(`pulls: ${agentId}: CI failed on ${failure.key} at ${failure.commit}`);
			// The commit is recorded already: a crash in between must not send it twice.
			supervisor.deliver(threadId, { text: failure.text, source: "system", hold: true }).catch((error: unknown) => {
				ctx.log.warn(`pulls: could not tell ${agentId} about failing CI: ${String(error)}`);
				// helmd was stopping and kept nothing: forget the commit, so the next start sends it.
				if (error instanceof HelmError && error.code === ErrorCode.Unavailable) forget(agentId, failure);
			});
		};

		const forget = (agentId: string, failure: CiFailure): void => {
			digests.updatePullRequests(agentId, (digest) => {
				const p = digest.pullRequests?.find((x) => pullRequestKey(x) === failure.key);
				if (!p?.ciFailedCommits) return undefined;
				p.ciFailedCommits = p.ciFailedCommits.filter((c) => c !== failure.commit);
				return { digest };
			});
		};

		const pollOnce = async (all = false): Promise<void> => {
			const now = ctx.clock.now();
			if (now < failUntil) return;
			const byAgent = due(now, all);
			if (byAgent.size === 0) return;
			const refs = new Map<string, PullRequestRef>();
			for (const list of byAgent.values()) for (const r of list) refs.set(pullRequestKey(r), r);
			const results = new Map<string, GhPull | { error: string }>();
			const unique = [...refs.values()];
			for (let i = 0; i < unique.length; i += BATCH_MAX) {
				const batch = unique.slice(i, i + BATCH_MAX);
				const got = await gh.pulls(batch);
				if (closed) return;
				if (!got.ok) {
					const setup = /not installed|not logged in/.test(got.error);
					failUntil = ctx.clock.now() + (setup ? FAIL_BACKOFF_MS.setup : FAIL_BACKOFF_MS.other);
					if (got.error !== lastError) ctx.log.warn(`pulls: ${got.error}; pull requests are not refreshed`);
					lastError = got.error;
					for (const r of batch) results.set(pullRequestKey(r), { error: got.error });
					continue;
				}
				lastError = "";
				for (const [key, pull] of got.pulls) results.set(key, pull);
			}
			const at = ctx.clock.now();
			for (const [agentId, list] of byAgent) {
				for (const r of list) lastPolled.set(`${agentId} ${pullRequestKey(r)}`, at);
				const agent = ctx.store.getAgent(agentId);
				// GitHub took a while: the agent may be archived or act on another machine by now.
				if (!agent || agent.state === "archived" || !actsHere(ctx, agentId)) continue;
				const mine = new Map(list.map((r) => [pullRequestKey(r), results.get(pullRequestKey(r))!] as const));
				let notes: PullNote[] = [];
				let failures: CiFailure[] = [];
				digests.updatePullRequests(agentId, (digest) => {
					const outcome = applyPoll(digest, mine, { now: at, agentName: agent.name, newItemId: newDigestItemId });
					if (!outcome) return undefined;
					notes = outcome.notes;
					failures = outcome.failures;
					return { digest: outcome.digest, dropped: outcome.dropped };
				});
				for (const note of notes) {
					supervisor
						.noteForNextRun(agent.threadId, note.text, note.closes)
						.catch((error: unknown) => ctx.log.warn(`pulls: could not tell ${agentId}: ${String(error)}`));
				}
				for (const failure of failures) tellCiFailed(agentId, agent.threadId, failure);
			}
		};

		/** Run a poll unless one is running (then the next tick picks the rest up). */
		const poll = (all = false): Promise<void> => {
			if (running || closed) return running ?? Promise.resolve();
			running = pollOnce(all)
				.catch((error: unknown) => ctx.log.error("pulls: poll failed", error))
				.finally(() => {
					running = undefined;
				});
			return running;
		};

		const pollSoon = () => {
			if (soon || closed) return;
			soon = ctx.clock.setTimeout(() => {
				soon = undefined;
				void poll();
			}, SOON_MS);
		};

		const detector = new PrCreateDetector((threadId, pr) => {
			const thread = ctx.store.getThread(threadId);
			if (!thread) return;
			try {
				digests.pullRequest(thread.agentId, { set: { url: pr.url } }, { via: "detected", threadId });
				ctx.log.info(`pulls: ${thread.agentId}: detected ${pr.repo}#${pr.number} from ${threadId}`);
			} catch (error) {
				ctx.log.warn(`pulls: could not register ${pr.url}: ${String(error)}`);
			}
		});
		const offChildren = supervisor.watchChildren((threadId, event) => detector.onEvent(threadId, event));

		const offEvents = ctx.onEvent((event) => {
			if (event.type !== "digest.changed") return;
			const fresh = (event.digest.pullRequests ?? []).some(
				(p) => !isClosedPullRequest(p) && !lastPolled.has(`${event.agentId} ${pullRequestKey(p)}`),
			);
			if (fresh) pollSoon();
		});

		const tick = ctx.clock.setInterval(() => void poll(), PULLS_TICK_MS);
		const first = ctx.clock.setTimeout(() => void poll(), SOON_MS * 5);
		byDaemon.set(ctx, { poll, detector });

		return () => {
			closed = true;
			byDaemon.delete(ctx);
			tick.clear();
			first.clear();
			soon?.clear();
			offChildren();
			offEvents();
		};
	};
}

export const defaultPullsPlugin: DaemonPlugin = pullsPlugin();
