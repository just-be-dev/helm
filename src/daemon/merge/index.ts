/**
 * Merge on pick (docs/DESIGN.md "Merge on pick"): the user picks the merge option of a needs-you
 * item, and helmd merges exactly the commit they were shown, instead of waking the agent for it.
 *
 * - `digest.needsYou` with `merge`: the agent's explicit offer, checked (`checkOffer`) and kept on
 *   the item (`DigestItem.merge`). Nothing is inferred from labels.
 * - `needsYou.answer`: the pick, with `mergeCommit` (what the client showed) and no note, starts it.
 *   Any other answer goes to the agent as before.
 * - The job is in `run/merges.json` from the pick until its end was told, with the merge commit's id
 *   before anything moves, so a restarted helmd goes on or says what happened (`land`, `resumed`).
 * - One merge at a time per repository.
 */

import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../supervisor/util.ts";
import { HelmError, forbidden, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import { type DigestMerge, MERGE_MESSAGE_MAX, type MergeOffer, type MergePhase } from "../../protocol/merge.ts";
import type { DigestNeedsYouResult, NeedsYouAnswerResult } from "../../protocol/methods.ts";
import type { Agent, DigestItem, NeedsYouAnswer } from "../../protocol/model.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import { mainMovesOf } from "../main-moves/index.ts";
import type { HandlerContext } from "../registry.ts";
import { digestsOf } from "../supervisor/digests.ts";
import { checkNeedsYouAnswer } from "../supervisor/handlers.ts";
import { supervisorOf } from "../supervisor/index.ts";
import { Mutex } from "../supervisor/mutex.ts";
import { tasksOf } from "../supervisor/tasks.ts";
import { BranchMoved, build, type Built, checkOffer, commonDir, land, type Landed, MergeStopped } from "./git.ts";

export { type Built, type Landed } from "./git.ts";

/** How a merge ended, written before anyone is told. */
type Outcome = ({ phase: "merged" } & Landed) | { phase: "failed"; reason: string } | { phase: "moved"; head: string };

interface MergeJob {
	id: string;
	agentId: string;
	itemId: string;
	itemText: string;
	merge: DigestMerge;
	/** Set once the merge commit exists. */
	built?: Built;
	outcome?: Outcome;
	/** The queued task started after it, written before it starts. */
	next?: string;
}

export interface MergePluginOptions {
	/** Tests: called at each point a crash could fall on; the job waits for it, or for helmd to stop. */
	at?: (point: "picked" | "built" | "landed" | "settled", job: { itemId: string }) => Promise<void> | void;
}

export function mergesPath(ctx: DaemonContext): string {
	return join(ctx.paths.runDir, "merges.json");
}

const short = (commit: string): string => commit.slice(0, 7);

function checkOfferShape(offer: MergeOffer, item: { options?: readonly { label: string }[] }): void {
	for (const name of ["option", "branch", "commit", "message"] as const) {
		if (typeof offer[name] !== "string" || !offer[name].trim())
			throw invalidParams(`merge.${name} must be a non-empty string`);
	}
	for (const name of ["branch", "commit", "into"] as const) {
		if (offer[name]?.startsWith("-")) throw invalidParams(`merge.${name} must not start with "-"`);
	}
	if (offer.message.length > MERGE_MESSAGE_MAX)
		throw invalidParams(`merge.message is longer than ${MERGE_MESSAGE_MAX} characters`);
	if (!item.options?.some((o) => o.label === offer.option))
		throw invalidParams(`merge.option "${offer.option}" is not the label of one of the item's options`);
}

export function mergePlugin(options: MergePluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const found = { digests: digestsOf(ctx), sup: supervisorOf(ctx), tasks: tasksOf(ctx) };
		if (!found.digests || !found.sup || !found.tasks) {
			ctx.log.warn("merge: no supervisor; merge offers are refused");
			return () => undefined;
		}
		const { digests, sup, tasks } = found as { [K in keyof typeof found]-?: NonNullable<(typeof found)[K]> };
		const store = ctx.store;
		const reg = ctx.handlers;
		const path = mergesPath(ctx);
		const abort = new AbortController();
		const locks = new Map<string, Mutex>();
		const running = new Set<Promise<void>>();

		let jobs: MergeJob[] = [];
		try {
			jobs = readJson<{ jobs: MergeJob[] }>(path)?.jobs ?? [];
		} catch (error) {
			// Kept for a person to look at; `lost` reports what it held.
			ctx.log.error(`merge: ${path} cannot be read; moved to merges.json.broken`, error);
			renameSync(path, `${path}.broken`);
		}
		const save = (): void => writeJsonAtomic(path, { jobs });

		const stopped = new Promise<never>((_, reject) => {
			abort.signal.addEventListener("abort", () => reject(new Error("helmd is stopping")), { once: true });
		});
		stopped.catch(() => undefined);
		const at = async (point: Parameters<NonNullable<MergePluginOptions["at"]>>[0], job: MergeJob): Promise<void> => {
			if (options.at) await Promise.race([options.at(point, job), stopped]);
		};

		const itemOf = (agentId: string, itemId: string): DigestItem | undefined =>
			store.getDigest(agentId).needsYou.find((i) => i.id === itemId);

		// ------------------------------------------------------------ the offer

		const offerFor = async (agent: Agent, offer: MergeOffer): Promise<DigestMerge> => {
			const project = offer.project ?? agent.projectDir;
			if (!project) throw invalidParams("merge.project is required: this agent has no project directory");
			const spec = await checkOffer({
				project,
				branch: offer.branch,
				commit: offer.commit,
				into: offer.into ?? "main",
				push: offer.push ?? true,
				message: offer.message,
			});
			const merge: DigestMerge = { option: offer.option, ...spec };
			const repo = await commonDir(spec.project);
			for (const thread of store.listThreads({ agentId: agent.id, role: "thread" })) {
				if (thread.worktree?.branch !== spec.branch || thread.worktreePending) continue;
				if ((await commonDir(thread.worktree.repo).catch(() => undefined)) === repo) merge.threadId = thread.id;
			}
			const pr = store
				.getDigest(agent.id)
				.pullRequests?.find((p) => p.state === "open" && merge.threadId && p.threadId === merge.threadId);
			if (pr) throw new MergeStopped(`${spec.branch} has an open pull request (${pr.url}); merge it there`);
			return merge;
		};

		const previousNeedsYou = reg.get("digest.needsYou");
		reg.register(
			"digest.needsYou",
			async (params, h) => {
				if (!previousNeedsYou) throw notFound("digest.needsYou");
				const { merge: offer, ...rest } = params;
				if (offer === undefined) return (await previousNeedsYou(params, h)) as DigestNeedsYouResult;
				if (!rest.add) throw invalidParams("merge goes with add");
				const agentId = h.conn.role === "agent" ? h.conn.agentId : params.agentId;
				const agent = agentId ? store.getAgent(agentId) : undefined;
				if (!agent) throw notFound(`agent ${agentId}`);
				checkOfferShape(offer, rest.add);
				let merge: DigestMerge;
				try {
					merge = await offerFor(agent, offer);
				} catch (error) {
					if (!(error instanceof MergeStopped)) throw error;
					throw invalidParams(`helmd could not do this merge: ${error.message}. The item was not added.`);
				}
				if (rest.add.id && itemOf(agent.id, rest.add.id)?.merge?.state === "merging")
					throw invalidState(`item ${rest.add.id} is merging now`);
				const added = (await previousNeedsYou(rest, h)) as DigestNeedsYouResult;
				const set = digests.updateItem(agent.id, added.itemId as string, (item) => {
					// The same words with a new offer are a new question.
					delete item.answer;
					item.merge = merge;
					return item;
				});
				return set ? { ...added, digest: set.digest } : added;
			},
			{ replace: true },
		);

		// ------------------------------------------------------------ the pick

		const previousAnswer = reg.get("needsYou.answer");
		reg.register(
			"needsYou.answer",
			async (params, h) => {
				if (!previousAnswer) throw notFound(`needs-you item ${params.itemId}`);
				const toAgent = async () => (await previousAnswer(params, h)) as NeedsYouAnswerResult;
				const agent = store
					.listAgents()
					.find((a) => (params.agentId ?? a.id) === a.id && itemOf(a.id, params.itemId) !== undefined);
				const item = agent && itemOf(agent.id, params.itemId);
				if (!agent || !item?.merge) return toAgent();
				const { merge } = item;
				const result = (now: DigestItem, messageId: string): NeedsYouAnswerResult => ({
					agentId: agent.id,
					item: now,
					digest: store.getDigest(agent.id),
					send: { agentId: agent.id, threadId: agent.threadId, messageId, delivery: "waiting" },
				});
				if (merge.state === "merging") {
					// The same pick sent again (a dropped connection), or an answer that comes too late.
					if (params.messageId && item.answer?.messageId === params.messageId) return result(item, params.messageId);
					throw invalidState("Helm is merging this now; wait for it to end");
				}
				const note = Boolean(params.text?.trim()) || Boolean(params.images?.length);
				if (merge.state === "failed" || item.answer || params.option !== merge.option || note) return toAgent();
				if (params.mergeCommit === undefined || !actsHere(ctx, agent.id)) return toAgent();
				if (h.conn.role === "agent" || h.conn.role === "thread") throw forbidden("only the user's pick merges");
				if (params.mergeCommit !== merge.commit)
					throw invalidState("The branch changed since you looked at it. Nothing was merged; look at the item again.");

				const messageId = params.messageId || `a-${randomUUID()}`;
				const answer: NeedsYouAnswer = {
					...checkNeedsYouAnswer(item, params.option, params.text),
					answeredAt: new Date(ctx.clock.now()).toISOString(),
					messageId,
				};
				if (h.conn.clientName) answer.by = h.conn.clientName;
				const { state: _state, note: _note, ...offer } = merge;
				const job: MergeJob = {
					id: randomUUID(),
					agentId: agent.id,
					itemId: item.id,
					itemText: item.text,
					merge: offer,
				};
				jobs.push(job);
				try {
					save();
				} catch (error) {
					jobs = jobs.filter((j) => j !== job);
					throw error;
				}
				const marked = digests.updateItem(agent.id, item.id, (it) => {
					delete it.parkedAt;
					return { ...it, answer, merge: { ...offer, state: "merging" } };
				});
				start(job, false);
				return result(marked?.item ?? { ...item, answer }, messageId);
			},
			{ replace: true },
		);

		// ------------------------------------------------------------ the merge

		const start = (job: MergeJob, resumed: boolean): void => {
			const run = work(job, resumed)
				.catch((error: unknown) => {
					// Stopping, or it could not be written or told: the job stays in the file for the next helmd.
					if (!abort.signal.aborted) ctx.log.error(`merge: ${job.itemId} of ${job.agentId} stopped`, error);
				})
				.finally(() => running.delete(run));
			running.add(run);
		};

		const work = async (job: MergeJob, resumed: boolean): Promise<void> => {
			if (!job.outcome) {
				const key = await commonDir(job.merge.project).catch(() => job.merge.project);
				let lock = locks.get(key);
				if (!lock) {
					lock = new Mutex();
					locks.set(key, lock);
				}
				const outcome = await lock.run(() => merge(job, resumed));
				job.outcome = outcome;
				try {
					save();
				} catch (error) {
					ctx.log.error("merge: could not write the outcome; telling it anyway", error);
				}
			}
			await at("settled", job);
			await settle(job, job.outcome);
		};

		const merge = async (job: MergeJob, resumed: boolean): Promise<Outcome> => {
			const { signal } = abort;
			signal.throwIfAborted();
			await at("picked", job);
			try {
				const again = resumed && job.built !== undefined;
				if (!job.built) {
					job.built = await build(job.merge, signal);
					save();
				}
				await at("built", job);
				const landed = await land(job.merge, job.built, again, signal);
				await at("landed", job);
				return { phase: "merged", ...landed };
			} catch (error) {
				signal.throwIfAborted();
				if (error instanceof BranchMoved) return { phase: "moved", head: error.head };
				if (error instanceof MergeStopped) return { phase: "failed", reason: error.message };
				ctx.log.error(`merge: ${job.itemId} failed unexpectedly`, error);
				const check = job.built ? `; look for ${job.built.mergeCommit} in ${job.merge.into} before merging again` : "";
				return { phase: "failed", reason: `unexpected error: ${errorMessage(error)}${check}` };
			}
		};

		// ------------------------------------------------------------ the end

		/** Tell everyone. Each step may run again after a crash; the job goes when all are done. */
		const settle = async (job: MergeJob, outcome: Outcome): Promise<void> => {
			const { merge } = job;
			const lines: string[] = [];
			let userLine: string;
			let wake = false;
			const set = (change: (item: DigestItem) => DigestItem) => digests.updateItem(job.agentId, job.itemId, change);

			if (outcome.phase === "merged") {
				const where = merge.push ? `${merge.into} and pushed it` : merge.into;
				userLine = `Merged ${merge.branch} into ${where} (${short(outcome.mergeCommit)}).`;
				lines.push(
					`The user picked "${merge.option}" on needs-you item \`${job.itemId}\` ("${job.itemText}"). helmd merged ${merge.branch} at ${short(merge.commit)} into ${where}, as ${outcome.mergeCommit}, and resolved the item.`,
				);
				if (outcome.localBehind) {
					userLine += ` Your local ${merge.into} did not follow: ${outcome.localBehind}.`;
					lines.push(
						`The local ${merge.into} did not follow: ${outcome.localBehind}. It needs a \`git pull --ff-only\` once that is sorted out.`,
					);
				}
				digests.closeItem(job.agentId, job.itemId, false);
				wake = await finishTask(job, lines);
				void mainMovesOf(ctx)?.tick();
			} else if (outcome.phase === "moved") {
				const note = `${merge.branch} got new commits after ${short(merge.commit)}, so nothing was merged. Merge now means ${short(outcome.head)}.`;
				userLine = note;
				set((item) => {
					delete item.answer;
					return { ...item, merge: { ...merge, commit: outcome.head, note } };
				});
				lines.push(
					`The user picked "${merge.option}" on needs-you item \`${job.itemId}\`, but ${merge.branch} had moved from ${short(merge.commit)} to ${short(outcome.head)}. Nothing was merged; the item asks them again, for ${short(outcome.head)}. Resolve it if that commit is not ready.`,
				);
			} else {
				userLine = `Could not merge ${merge.branch} into ${merge.into}: ${outcome.reason}.`;
				set((item) => ({ ...item, merge: { ...merge, state: "failed", note: outcome.reason } }));
				wake = true;
				lines.push(
					`The user picked "${merge.option}" on needs-you item \`${job.itemId}\` ("${job.itemText}"): merge ${merge.branch} at ${merge.commit} into ${merge.into}${merge.push ? " and push" : ""}. helmd stopped: ${outcome.reason}.`,
					"helmd forced, stashed and discarded nothing. Fix the cause without discarding anything in the user's checkout. Then merge that commit yourself and resolve the item, or, if the branch had to change, add the item again with a new `merge` offer so the user sees the new commit.",
				);
			}

			const phase: MergePhase = outcome.phase;
			ctx.publish({
				type: "merge.changed",
				phase,
				agentId: job.agentId,
				itemId: job.itemId,
				...(outcome.phase === "merged" ? { commit: outcome.mergeCommit } : {}),
				text: userLine,
			});
			const agent = store.getAgent(job.agentId);
			if (agent && agent.state !== "archived")
				sup.addReport(job.agentId, {
					kind: "merge",
					threadId: agent.threadId,
					name: { merged: "Merged", failed: "The merge stopped", moved: "The branch had moved" }[phase],
					state: phase === "failed" ? "error" : "idle",
					text: lines.join("\n\n"),
					time: new Date(ctx.clock.now()).toISOString(),
					...(wake ? {} : { quiet: true }),
				});
			jobs = jobs.filter((j) => j !== job);
			save();
			ctx.log.info(`merge: ${job.itemId} of ${job.agentId}: ${userLine}`);
		};

		/**
		 * The merged thread's task is done, and the next queued one starts. Returns whether the agent
		 * has something to do about it.
		 */
		const finishTask = async (job: MergeJob, lines: string[]): Promise<boolean> => {
			const { threadId } = job.merge;
			let ready: string[] = [];
			if (threadId) {
				try {
					const done = await tasks.merged(threadId, `Merged into ${job.merge.into}`);
					ready = done.ready;
					if (done.task) lines.push(`Task ${threadId} is done and its thread archived.`);
					else if (done.running) lines.push(`Thread ${threadId} is working again, so its task was left open.`);
				} catch (error) {
					lines.push(`Task ${threadId} could not be marked done (${errorMessage(error)}); do it with task_update.`);
				}
			}
			const next = job.next ?? tasks.nextAutoStart(job.agentId)?.id;
			if (next) {
				if (!job.next) {
					job.next = next;
					save();
				}
				const name = `${next} "${store.getTask(next)?.title ?? next}"`;
				try {
					await reg.dispatch("thread.start", { taskId: next, startId: `merge-${job.id}` }, asAgent(job.agentId));
					lines.push(`Started ${name}, which you had queued (autoStart).`);
					ready = ready.filter((id) => id !== next);
				} catch (error) {
					if (!(error instanceof HelmError)) ctx.log.warn(`merge: could not start ${next}`, error);
					lines.push(`Could not start ${name}, which you had queued (autoStart): ${errorMessage(error)}`);
					ready = [...ready.filter((id) => id !== next), next];
				}
			}
			if (ready.length > 0)
				lines.push(`Ready to start: ${ready.map((id) => `${id} "${store.getTask(id)?.title ?? id}"`).join(", ")}.`);
			return ready.length > 0;
		};

		/** The agent queued the task, so it starts under the agent's own limits and models. */
		const asAgent = (agentId: string): HandlerContext => ({
			conn: { id: `merge-${agentId}`, role: "agent", agentId, threadId: store.getAgent(agentId)?.threadId as string },
			daemon: ctx,
			notify: () => undefined,
			onClose: () => undefined,
			afterResponse: () => undefined,
		});

		/** An item that says it is merging, with no job left for it: say so instead of leaving it there. */
		const lost = (agent: Agent, item: DigestItem): void => {
			if (item.merge?.state !== "merging" || jobs.some((j) => j.agentId === agent.id && j.itemId === item.id)) return;
			const { state: _state, note: _note, ...offer } = item.merge;
			const reason = `helmd lost track of it; look whether ${offer.into} has ${short(offer.commit)} before merging again`;
			const job: MergeJob = {
				id: randomUUID(),
				agentId: agent.id,
				itemId: item.id,
				itemText: item.text,
				merge: offer,
				outcome: { phase: "failed", reason },
			};
			jobs.push(job);
			start(job, true);
		};

		// Merges the last helmd did not finish, once every plugin is up.
		const resume = setImmediate(() => {
			for (const job of [...jobs]) {
				ctx.log.info(`merge: going on with ${job.itemId} of ${job.agentId}`);
				start(job, true);
			}
			for (const agent of store.listAgents()) for (const item of store.getDigest(agent.id).needsYou) lost(agent, item);
		});

		return async () => {
			clearImmediate(resume);
			abort.abort();
			await Promise.allSettled(running);
		};
	};
}

export const defaultMergePlugin: DaemonPlugin = mergePlugin();
