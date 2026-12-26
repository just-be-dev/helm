/**
 * When helmd restarts itself (docs/DESIGN.md "Restarts") is written in Telos, in `restart.telos`;
 * `restart.telos.js` is that file compiled (`mise run rules:build`). A `PendingRestartRun` runs it for one
 * restart, from when it's asked for until helmd restarts or it's cancelled. In between, the program
 * waits for the next event, and this module keeps the timer that wakes it.
 */

import program, {
	type Asked,
	type Entries,
	type Event,
	type Option,
	RecordValue,
	type Shown,
	UNIT,
	Variant,
} from "./restart.telos.js";

export interface RestartLimits {
	quiet: number;
	pause: number;
	stop: number;
	poll: number;
}

export interface RestartAsked {
	reason: string;
	/** Epoch ms, in the future: begin then. */
	at?: number | undefined;
	whenQuiet?: boolean | undefined;
}

/** What status shows of a pending restart. Times are epoch ms. */
export interface RestartShown {
	phase: "scheduled" | "waiting" | "pausing";
	reason: string;
	asked: number;
	at?: number;
	deadline?: number;
}

/** What the rules ask helmd to do. */
export interface RestartHost {
	/** The agent turns and tool calls that run. */
	turns(): string[];
	/** Everything that runs. */
	busy(): string[];
	tellPausers(what: "pause" | "stop" | "resume"): void;
	announce(): void;
	cancelled(reason: string): void;
	restart(reason: string): void;
	/** The rules broke, so this restart is off. Whoever asked for something gets the error too. */
	failed(error: unknown): void;
	saveSchedule(reason: string, at: number): void;
	clearSchedule(): void;
	log: { info(message: string): void; warn(message: string): void };
}

/** The longest `setTimeout` takes. The rules look at the time themselves, so waking them early is fine. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Telos's `Unit` is a value of its own, which neither `undefined` nor what `f` happens to return is. */
const does =
	<A extends unknown[]>(f: (...args: A) => unknown) =>
	(...args: A) => {
		f(...args);
		return UNIT;
	};

const PHASES = { Scheduled: "scheduled", Waiting: "waiting", Pausing: "pausing" } as const;

/** `Next` is the one operation that waits, so `PendingRestartRun` answers it itself. */
type Handlers = Omit<Entries["restart"]["handlers"], "Helmd"> & {
	Helmd: Omit<Entries["restart"]["handlers"]["Helmd"], "Next">;
};
type AnyHandlers = Record<string, Record<string, (...args: readonly unknown[]) => unknown>>;

const some = (n: number | undefined): Option<bigint> =>
	n === undefined ? new Variant("Option", "None") : new Variant("Option", "Some", [BigInt(n)]);
const numberOf = (option: Option<bigint>) => (option.tag === "Some" ? Number(option.fields[0]) : undefined);
const askedOf = ({ reason, at, whenQuiet }: RestartAsked): Asked =>
	new RecordValue({ reason, at: some(at), when_quiet: Boolean(whenQuiet) });

function shownOf({ fields }: Shown): RestartShown {
	const { step, reason, asked } = fields;
	const at = numberOf(fields.at);
	const deadline = numberOf(fields.deadline);
	return {
		phase: PHASES[step.tag],
		reason,
		asked: Number(asked),
		...(at !== undefined ? { at } : {}),
		...(deadline !== undefined ? { deadline } : {}),
	};
}

/** The time, without the changes that somebody makes to the computer's clock: timers don't follow those either. */
function steadyClock(): () => number {
	const start = Date.now() - performance.now();
	return () => Math.round(start + performance.now());
}

export class PendingRestartRun {
	/** What status shows; undefined once it's over. */
	shown: RestartShown | undefined;
	private readonly id: ReturnType<typeof program.start<"restart">>;
	private readonly host: RestartHost;
	private readonly handlers: Handlers;
	private readonly now: () => number;
	/** What happened while the program was still busy with the last event. */
	private readonly events: Event[] = [];
	/** The program waits for an event, and this is what to answer. */
	private waiting: string | undefined;
	private tick = 0;
	/** Something may have ended since the last look. */
	private soon = false;
	private timer: NodeJS.Timeout | undefined;

	constructor(asked: RestartAsked, limits: RestartLimits, host: RestartHost, now: () => number = steadyClock()) {
		this.host = host;
		this.now = now;
		this.handlers = this.handlersFor(host);
		const { quiet, pause, stop, poll } = limits;
		const most = { quiet: BigInt(quiet), pause: BigInt(pause), stop: BigInt(stop), poll: BigInt(poll) };
		this.id = program.start("restart", [new RecordValue(most), askedOf(asked)], {
			capabilities: Object.keys(this.handlers),
		});
	}

	/** Go on until the program waits for an event or is over. All of it happens before this returns. */
	run(): void {
		try {
			const execution = program.execution(this.id);
			for (;;) {
				const step = execution.step();
				if (step.status === "done") {
					this.dispose();
					return;
				}
				if (step.status !== "suspended") throw new Error(`restart: the run is ${step.status}`);
				const { effect, op, args } = step.request;
				if (op !== "Next") {
					execution.complete(step.token, (this.handlers as unknown as AnyHandlers)[effect]?.[op]?.(...args));
					continue;
				}
				const event = this.events.shift();
				if (!event) {
					this.waiting = step.token;
					this.tick = Number(args[0]);
					this.arm();
					return;
				}
				execution.complete(step.token, event);
			}
		} catch (error) {
			this.dispose();
			this.host.failed(error);
			throw error;
		}
	}

	/** Another restart was asked for. */
	ask(asked: RestartAsked): void {
		this.happened(new Variant("Event", "Ask", [askedOf(asked)]));
	}

	cancel(): void {
		this.happened(new Variant("Event", "Cancel"));
	}

	/** Something that runs may have ended: look on the next tick rather than at the next poll. */
	lookSoon(): void {
		this.soon = true;
		if (this.waiting) this.arm();
	}

	/** Forget it, without a word to anybody. */
	dispose(): void {
		clearTimeout(this.timer);
		this.waiting = undefined;
		this.shown = undefined;
		program.request("drop_execution", { execution: this.id });
	}

	private happened(event: Event): void {
		this.events.push(event);
		if (!this.waiting) return;
		clearTimeout(this.timer);
		const token = this.waiting;
		this.waiting = undefined;
		program.execution(this.id).complete(token, this.events.shift());
		this.run();
	}

	private arm(): void {
		clearTimeout(this.timer);
		const ms = this.soon ? 0 : Math.max(0, this.tick - this.now());
		this.timer = setTimeout(
			() => {
				this.soon = false;
				try {
					this.happened(new Variant("Event", "Tick"));
				} catch {
					// `failed` has it already, and nobody waits for an answer.
				}
			},
			Math.min(MAX_TIMER_MS, ms),
		);
		this.timer.unref();
	}

	private handlersFor(host: RestartHost): Handlers {
		return {
			Helmd: {
				Show: does((shown: Shown) => {
					this.shown = shownOf(shown);
				}),
				Announce: does(host.announce),
				Cancelled: does(host.cancelled),
				Restart: does(host.restart),
			},
			Runs: { Turns: () => host.turns(), Busy: () => host.busy() },
			Threads: {
				Pause: does(() => host.tellPausers("pause")),
				Stop: does(() => host.tellPausers("stop")),
				Resume: does(() => host.tellPausers("resume")),
			},
			Schedule: {
				Save: does((reason: string, at: bigint) => host.saveSchedule(reason, Number(at))),
				Clear: does(host.clearSchedule),
			},
			Clock: {
				Now: () => BigInt(this.now()),
				Date: (time: bigint) => new Date(Number(time)).toISOString(),
			},
			Log: {
				Info: does((text: string) => host.log.info(text)),
				Warn: does((text: string) => host.log.warn(text)),
			},
		};
	}
}
