/**
 * Runs a stopped helmd left behind: threads still `running` in the store. At helmd's start (and
 * when this machine claims an agent it had left alone) a thread that was pausing becomes `paused`
 * (its pause stands, the resume continues the run) and the rest become `interrupted`. Only threads
 * `include` accepts are touched: on a home shared with other machines, the threads of an agent
 * this machine does not hold are another machine's business (`lease/gate.ts` `actsHere`).
 */

import type { Thread } from "../protocol/model.ts";
import type { DaemonContext } from "./context.ts";

export interface LeftoverRuns {
	/** Threads marked `interrupted` (after the change). */
	interrupted: Thread[];
	/** Threads the restart paused, which the supervisor resumes. */
	resumed: string[];
}

export function settleLeftoverRuns(ctx: DaemonContext, include: (thread: Thread) => boolean): LeftoverRuns {
	const { store } = ctx;
	// A thread helmd stopped while it was pausing (a crash, or the restart's hard timeout) is paused
	// rather than interrupted: its pause stands, and the resume continues the run.
	for (const thread of store.listThreads()) {
		if (thread.state !== "running" || !thread.pause || !include(thread)) continue;
		store.updateThread(thread.id, { state: "paused", pause: { ...thread.pause, midRun: true } });
		ctx.publish({
			type: "thread.state",
			agentId: thread.agentId,
			threadId: thread.id,
			state: "paused",
			prev: "running",
			pause: { ...thread.pause, midRun: true },
			...(thread.pause.reason === "restart" ? { restart: "paused" as const } : {}),
		});
	}
	// Threads the restart paused (and, from a helmd before first-class pauses, a draining restart):
	// the supervisor resumes them on `daemon.started`. A user's pause stays.
	const resumed = store
		.listThreads()
		.filter(
			(t) =>
				t.state !== "archived" &&
				include(t) &&
				((t.state === "paused" && t.pause?.reason === "restart") || t.pausedForRestart !== undefined),
		)
		.map((t) => t.id);
	const interrupted = store.markInterrupted(include);
	for (const thread of interrupted) {
		ctx.publish({
			type: "thread.state",
			agentId: thread.agentId,
			threadId: thread.id,
			state: "interrupted",
			prev: "running",
		});
	}
	return { interrupted, resumed };
}
