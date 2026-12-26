/**
 * The rules for pausing, resuming and restarting threads (docs/DESIGN.md "Pause", "Restarts") are
 * written in Telos, in `thread-life.telos`. `thread-life.js` is that file compiled (`mise run
 * rules:build`). This module turns a thread's record into the phase the rules work on and back, and
 * gives what they ask for to a `LifeHost`.
 */

import type { PauseReason, Thread, ThreadPause, ThreadState } from "../../../protocol/model.ts";
import program, { type Handlers, RecordValue, UNIT, Variant } from "./thread-life.js";

export type ThreadPatch = Partial<Pick<Thread, "state" | "pause" | "pausedForRestart">>;

/** What the rules ask helmd to do. Only what a rule can reach has to be there. */
export interface LifeHost {
	now(): string;
	save(patch: ThreadPatch): void;
	/** Put what Pi has queued for the run back at the front of the inbox. */
	takeQueue?(): Promise<void>;
	abort?(): Promise<void>;
	abortAfterCompaction?(): void;
	/** Put a note that continues the run first in the inbox. */
	continueRun?(pausedBy: PauseReason): void;
	leaveSlots?(): void;
}

const REASON = { user: new Variant("Reason", "User"), restart: new Variant("Reason", "Restart") };
const REST = {
	idle: new Variant("Rest", "Idle"),
	needs_input: new Variant("Rest", "NeedsInput"),
	interrupted: new Variant("Rest", "Interrupted"),
	error: new Variant("Rest", "Error"),
	stopped: new Variant("Rest", "Stopped"),
};
export type RestState = keyof typeof REST;

function keyOf<T extends Record<string, Variant>>(table: T, value: unknown): keyof T {
	const { tag } = value as Variant;
	for (const key in table) if (table[key]?.tag === tag) return key;
	throw new Error(`thread-life: unknown ${tag}`);
}

const isRest = (state: ThreadState): state is RestState => Object.hasOwn(REST, state);

function phaseOf(thread: Thread): Variant {
	const phase = (tag: string, ...fields: unknown[]) => new Variant("Phase", tag, fields);
	if (thread.state === "archived") return phase("Archived");
	if (thread.pause) {
		const { reason, since, midRun } = thread.pause;
		if (thread.state !== "paused") return phase("Pausing", REASON[reason], since);
		return phase("Paused", REASON[reason], since, new Variant("Left", midRun ? "MidRun" : "AtRest"));
	}
	if (thread.pausedForRestart) return phase("Drained");
	if (thread.state === "running") return phase("Running");
	return phase("Resting", REST[isRest(thread.state) ? thread.state : "idle"]);
}

function patchOf(phase: Variant): ThreadPatch {
	const [first, since, left] = phase.fields;
	const pause = (): ThreadPause => ({ reason: keyOf(REASON, first), since: since as string });
	switch (phase.tag) {
		case "Resting":
			return { state: keyOf(REST, first), pause: undefined, pausedForRestart: undefined };
		case "Running":
			return { pause: undefined };
		case "Pausing":
			return { pause: pause() };
		case "Paused":
			return {
				state: "paused",
				pause: (left as Variant).tag === "MidRun" ? { ...pause(), midRun: true } : pause(),
			};
		default:
			throw new Error(`thread-life: helmd has no way to save ${phase.tag}`);
	}
}

const factsOf = (thread: Thread) => new RecordValue({ held: Boolean(thread.heldBy), asked: Boolean(thread.needs) });

/** Telos's `Unit` is a value of its own, which `undefined` isn't. */
const unit = (answer: void | Promise<void>) => (answer instanceof Promise ? answer.then(() => UNIT) : UNIT);

function handlers(host: LifeHost): Handlers {
	const need = <A extends unknown[], T>(what: string, f: ((...args: A) => T) | undefined) => {
		if (!f) throw new Error(`thread-life: ${what} has no place here`);
		return f;
	};
	return {
		Record: { Save: (phase: Variant) => unit(host.save(patchOf(phase))) },
		Pi: {
			TakeQueue: () => unit(need("takeQueue", host.takeQueue)()),
			Abort: () => unit(need("abort", host.abort)()),
			AbortAfterCompaction: () => unit(need("abortAfterCompaction", host.abortAfterCompaction)()),
		},
		Inbox: { Continue: (by: Variant) => unit(need("continueRun", host.continueRun)(keyOf(REASON, by))) },
		Slots: { Leave: () => unit(need("leaveSlots", host.leaveSlots)()) },
		Clock: { Now: () => host.now() },
	};
}

/**
 * Run a rule. Everything up to the first promise from the host happens before this returns, so a
 * pause is saved at once, and a rule that asks for nothing slow answers right away.
 */
function run(entry: string, args: unknown[], host: LifeHost): unknown {
	const table = handlers(host);
	const id = program.start(entry, args, { capabilities: Object.keys(table) });
	const execution = program.execution(id);
	const drop = () => program.request("drop_execution", { execution: id });
	const go = (): unknown => {
		for (;;) {
			const step = execution.step();
			if (step.status === "done") return step.value;
			const { effect, op, args: given } = step.request;
			const answer = table[effect]?.[op]?.(...(given as never[]));
			if (answer instanceof Promise)
				return answer.then((value) => {
					execution.complete(step.token, value);
					return go();
				});
			execution.complete(step.token, answer);
		}
	};
	let result: unknown;
	try {
		result = go();
	} catch (error) {
		drop();
		throw error;
	}
	if (result instanceof Promise) return result.finally(drop);
	drop();
	return result;
}

/** Pause a thread. Resolves to whether it's paused now, or on its way there. */
export async function pause(thread: Thread, by: PauseReason, host: LifeHost): Promise<boolean> {
	return (await run("pause", [phaseOf(thread), factsOf(thread), REASON[by]], host)) as boolean;
}

/** Resume a paused thread. A restart resumes only what it paused. Returns whether a pause was lifted. */
export function resume(thread: Thread, by: PauseReason, host: LifeHost): boolean {
	return run("resume", [phaseOf(thread), factsOf(thread), REASON[by]], host) as boolean;
}

/** The thread was stopped or released on purpose: a pause no longer applies. */
export function stop(thread: Thread, host: LifeHost): void {
	run("stop", [phaseOf(thread), factsOf(thread)], host);
}

/** A restart is done waiting for the run's step boundary. Resolves to whether the run was aborted. */
export async function stopNow(thread: Thread, compacting: boolean, host: LifeHost): Promise<boolean> {
	return (await run("stop_now", [phaseOf(thread), factsOf(thread), compacting], host)) as boolean;
}

/** The run ended because of a pause. */
export function cutShort(thread: Thread, host: LifeHost): void {
	run("cut_short", [phaseOf(thread), factsOf(thread)], host);
}

/** The run ended by itself, and the thread would now be in `state`. */
export function finished(thread: Thread, state: RestState, host: LifeHost): void {
	run("finished", [phaseOf(thread), factsOf(thread), REST[state]], host);
}

/** helmd stopped while the thread may have been running. */
export function lost(thread: Thread, host: LifeHost): void {
	run("lost", [phaseOf(thread), factsOf(thread)], host);
}

export type Recovery = { action: "tellAgent" } | { action: "wake" | "giveUp"; times: number };

/** What to do about a thread that helmd lost: `times` starts in a row woke it already, and `most` are allowed. */
export function recover(role: Thread["role"], times: number, most: number): Recovery {
	const who = new Variant("Role", role === "agent" ? "Agent" : "Worker");
	const { tag, fields } = program.call("recover", who, BigInt(times), BigInt(most)) as Variant;
	if (tag === "TellAgent") return { action: "tellAgent" };
	return { action: tag === "Wake" ? "wake" : "giveUp", times: Number(fields[0]) };
}
