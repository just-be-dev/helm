/**
 * Quiet threads (docs/DESIGN.md "Quiet threads"): a work thread that runs (or was interrupted)
 * and shows no activity for `limits.quietAfterMinutes` is quiet. helmd marks it (`Thread.quiet`,
 * which the app's quiet-work line reads through `AgentDigest.quietThreads`), sends it one status
 * check, and raises a needs-you item on its agent when it does not answer within another window
 * or answers that it is stuck.
 *
 * - The check goes to the thread itself, as a `[helm]` message (steered into a running turn,
 *   starting a run for an interrupted thread); its agent is not woken for it.
 * - One check per quiet spell: the spell, and whether its check went out, is stored on the thread,
 *   so a restart does not send it again. Activity ends the spell.
 * - Never a thread that waits on the user or its agent (`needs_input`), is paused, held, waits
 *   for the network or a slot, is idle because it finished, or is archived.
 * - Only on the machine that acts for the agent (`actsHere`). `limits.statusChecks` (config, and
 *   per agent) turns the checks off; quiet threads still show.
 */

import { ErrorCode, HelmError, invalidState, notFound } from "../../protocol/errors.ts";
import type { Agent, Thread, ThreadQuiet } from "../../protocol/model.ts";
import { newDigestItemId } from "../../store/digest.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere, assertNotViewer } from "../lease/gate.ts";
import { digestsOf } from "../supervisor/digests.ts";
import { supervisorOf } from "../supervisor/index.ts";

const MINUTE = 60_000;
export const QUIET_TICK_MS = MINUTE;
/** A thread quiet longer than this many windows when helmd first notices it gets no automatic check. */
const NUDGE_WITHIN_WINDOWS = 2;
/** A reply to the check that starts with this word says the thread is stuck. */
const STUCK = /^\W*stuck\b/i;

/** A running quiet watcher, for tests: check every thread now. */
export interface Quiet {
	tick(): Promise<void>;
}

const byDaemon = new WeakMap<DaemonContext, Quiet>();

export function quietOf(ctx: DaemonContext): Quiet | undefined {
	return byDaemon.get(ctx);
}

/** "2h", "2h 5m", "45m", "3d 4h". */
export function quietAge(ms: number): string {
	const minutes = Math.max(0, Math.floor(ms / MINUTE));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const mins = minutes % 60;
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
	return `${mins}m`;
}

/** The status check a quiet thread gets. */
export function statusCheckText(agentName: string, quietMs: number): string {
	return (
		`[helm] Status check from ${agentName}: you have shown no activity for ${quietAge(quietMs)}. ` +
		"Answer in one line where you are: start it with WORKING if you are making progress, or STUCK " +
		"if you cannot go on (and why). If you wait on a decision from the user or your agent, ask it " +
		"with ask_agent instead."
	);
}

/**
 * Whether a thread can be quiet: it runs, or a run of it ended without finishing (interrupted, or
 * failed, the turn timeout included), and nothing else explains its silence.
 */
function counts(thread: Thread): boolean {
	if (thread.role !== "thread") return false;
	if (thread.state !== "running" && thread.state !== "interrupted" && thread.state !== "error") return false;
	// It sleeps until its background command ends, which has a deadline.
	if (thread.state !== "running" && thread.background?.length) return false;
	return !thread.pause && !thread.waitingForNetwork && !thread.heldBy && !thread.queuedSince;
}

/** A thread that said it is stuck and then ended its run keeps its spell (and item) until it is active again. */
function keepsStuck(thread: Thread): boolean {
	return thread.quiet?.graduatedAt !== undefined && (thread.state === "idle" || thread.state === "stopped");
}

function ms(iso: string | undefined): number {
	if (!iso) return 0;
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : 0;
}

export function quietPlugin(): DaemonPlugin {
	return (ctx: DaemonContext) => {
		const digests = digestsOf(ctx);
		const supervisor = supervisorOf(ctx);
		if (!digests || !supervisor) {
			ctx.log.warn("quiet: no supervisor; quiet threads are not watched");
			return () => undefined;
		}
		/** The last event each thread's Pi child sent (in memory: tool calls and streaming do not touch the thread). */
		const lastSeen = new Map<string, number>();
		let closed = false;

		const windowMs = () => Math.max(1, ctx.config().limits.quietAfterMinutes) * MINUTE;
		const checksOn = (agent: Agent) => agent.limits?.statusChecks ?? ctx.config().limits.statusChecks;
		const iso = (t: number) => new Date(t).toISOString();

		/**
		 * The thread's own latest activity. While a spell is open only what the thread does counts
		 * (its Pi child's events, a progress line): helmd touches `updatedAt` and `lastTurnAt` too (a
		 * restart marking it interrupted, the turn timeout aborting its run, the check starting one).
		 */
		const activity = (thread: Thread): number => {
			const own = Math.max(ms(thread.progress?.at), lastSeen.get(thread.id) ?? 0);
			if (thread.quiet) return Math.max(ms(thread.quiet.since), own);
			return Math.max(own, ms(thread.createdAt), ms(thread.lastTurnAt), ms(thread.updatedAt));
		};

		const save = (thread: Thread, quiet: ThreadQuiet | undefined): void => {
			if (JSON.stringify(thread.quiet) === JSON.stringify(quiet)) return;
			ctx.store.setThreadQuiet(thread.id, quiet);
			const event = { type: "thread.quiet" as const, agentId: thread.agentId, threadId: thread.id };
			ctx.publish(quiet ? { ...event, quiet } : event);
		};

		/** End the spell; a needs-you item it raised is resolved (the thread is active again). */
		const end = (thread: Thread): void => {
			const itemId = thread.quiet?.itemId;
			if (itemId) digests.closeItem(thread.agentId, itemId, false);
			save(thread, undefined);
		};

		const graduate = (agent: Agent, thread: Thread, quiet: ThreadQuiet, now: number, stuck?: string): void => {
			const text = stuck
				? `${thread.name} says it is stuck: ${stuck}`
				: `${thread.name} has been quiet ${quietAge(now - ms(quiet.since))} and didn't answer a status check`;
			const itemId = newDigestItemId();
			digests.addCommandItem(agent.id, {
				id: itemId,
				text,
				askedAt: iso(now),
				threadId: thread.id,
				source: { threadId: thread.id },
			});
			save(thread, { ...quiet, graduatedAt: iso(now), itemId });
			ctx.log.info(
				`quiet: ${thread.id}: ${stuck ? "stuck" : "no answer to the status check"}; needs-you item ${itemId}`,
			);
			supervisor
				.noteForNextRun(agent.threadId, `[helm] ${text}; it is on your needs-you list.`)
				.catch((error: unknown) => ctx.log.warn(`quiet: could not tell ${agent.id}: ${String(error)}`));
		};

		/** Send the status check and record it on the spell. */
		const check = async (agent: Agent, thread: Thread, quiet: ThreadQuiet, now: number): Promise<Thread> => {
			const sent: ThreadQuiet = { since: quiet.since, checkSentAt: iso(now) };
			if (quiet.itemId) digests.closeItem(agent.id, quiet.itemId, false);
			// Recorded first: a crash between the two must not send it twice.
			save(thread, sent);
			await supervisor.deliver(thread.id, {
				text: statusCheckText(agent.name, now - ms(quiet.since)),
				mode: thread.state === "running" ? "steer" : "queue",
				source: "system",
			});
			ctx.log.info(`quiet: ${thread.id}: status check sent`);
			return ctx.store.getThread(thread.id) ?? thread;
		};

		const evaluate = async (agent: Agent, thread: Thread, now: number): Promise<void> => {
			const window = windowMs();
			const last = activity(thread);
			const quiet = thread.quiet;
			if (!counts(thread)) {
				if (quiet && !(keepsStuck(thread) && last <= ms(quiet.graduatedAt))) end(thread);
				return;
			}
			if (quiet) {
				const sent = ms(quiet.checkSentAt);
				const open = sent > 0 && !quiet.graduatedAt;
				if (quiet.answeredAt) {
					// It answered; the spell ends when its run settles. Quiet a whole window again: a new spell.
					if (now - last < window) return;
				} else if (last > ms(quiet.graduatedAt ?? quiet.checkSentAt ?? quiet.since)) {
					// Active again. Right after a check, wait for the run to settle: its reply is read for "stuck".
					if (open) {
						save(thread, { ...quiet, answeredAt: iso(last) });
						return;
					}
				} else {
					if (open && now - sent >= window) graduate(agent, thread, quiet, now);
					return;
				}
				end(thread);
			}
			if (now - last < window) return;
			const current = ctx.store.getThread(thread.id) ?? thread;
			const spell: ThreadQuiet = { since: iso(last) };
			if (checksOn(agent) && now - last < NUDGE_WITHIN_WINDOWS * window) {
				await check(agent, current, spell, now);
				return;
			}
			save(current, spell);
		};

		let running: Promise<void> | undefined;
		const tickOnce = async (): Promise<void> => {
			const now = ctx.clock.now();
			for (const agent of ctx.store.listAgents()) {
				if (agent.state === "archived" || !actsHere(ctx, agent.id)) continue;
				for (const thread of ctx.store.listThreads({ agentId: agent.id, role: "thread", includeArchived: true })) {
					if (closed) return;
					try {
						await evaluate(agent, thread, now);
					} catch (error) {
						ctx.log.warn(`quiet: ${thread.id}: ${String(error)}`);
					}
				}
			}
		};
		const tick = (): Promise<void> => {
			if (running || closed) return running ?? Promise.resolve();
			running = tickOnce()
				.catch((error: unknown) => ctx.log.error("quiet: check failed", error))
				.finally(() => {
					running = undefined;
				});
			return running;
		};

		/** A run that settled during a spell: a "stuck" reply to the check graduates at once, anything else ends the spell. */
		const onSettled = (threadId: string, text: string): void => {
			const thread = ctx.store.getThread(threadId);
			const quiet = thread?.quiet;
			if (!thread || !quiet) return;
			const agent = ctx.store.getAgent(thread.agentId);
			if (!agent || !actsHere(ctx, agent.id)) return;
			const firstLine = text.trim().split("\n")[0] ?? "";
			if (quiet.checkSentAt && !quiet.graduatedAt && STUCK.test(firstLine)) {
				graduate(
					agent,
					thread,
					quiet,
					ctx.clock.now(),
					firstLine.replace(STUCK, "").replace(/^\W+/, "") || "no reason given",
				);
				return;
			}
			end(thread);
		};

		const offChildren = supervisor.watchChildren((threadId, event) => {
			// A run starting is helmd's doing; an aborted or failed one (the turn timeout) is no answer.
			if (event.type === "run_start" || event.type === "error" || event.type === "exit") return;
			if (event.type === "settled" && (event.run.aborted || event.run.stopReason === "error")) return;
			lastSeen.set(threadId, ctx.clock.now());
			if (event.type === "settled") onSettled(threadId, event.run.text);
		});

		ctx.handlers.register("thread.statusCheck", async (params) => {
			const thread = ctx.store.getThread(params.threadId);
			if (!thread) throw notFound(`thread ${params.threadId}`);
			if (thread.role !== "thread") throw invalidState(`${thread.id} is an agent's own thread`);
			if (thread.state === "archived") throw invalidState(`thread ${thread.id} is archived`);
			const agent = ctx.store.getAgent(thread.agentId);
			if (!agent) throw notFound(`agent ${thread.agentId}`);
			assertNotViewer(ctx, agent.id, "send a status check");
			if (thread.state === "needs_input")
				throw new HelmError(ErrorCode.InvalidState, `${thread.name} waits on an answer, not a status check`);
			const now = ctx.clock.now();
			const spell = thread.quiet ?? { since: iso(activity(thread)) };
			return { thread: await check(agent, thread, spell, now) };
		});

		const timer = ctx.clock.setInterval(() => void tick(), QUIET_TICK_MS);
		byDaemon.set(ctx, { tick });

		return () => {
			closed = true;
			byDaemon.delete(ctx);
			timer.clear();
			offChildren();
		};
	};
}

export const defaultQuietPlugin: DaemonPlugin = quietPlugin();
