/**
 * Background commands (docs/DESIGN.md "Background commands"): shell commands helmd runs for a
 * thread or agent, so that it can go on, or end its turn and sleep, until the command ends.
 *
 * - **Records** are per thread and per machine, `agents/<id>/background/<thread>.json`, and are saved
 *   before what they describe happens. `Thread.background` is the view of them other code reads.
 * - **The process** is a small bash wrapper leading its own process group. It waits for a line on
 *   stdin before it runs the command, and helmd writes it only once the process is on record: a helmd
 *   that dies in between leaves a wrapper that reads end-of-file and exits, never an unknown
 *   command. The wrapper writes the exit status to a file, so helmd can be gone while it runs. The
 *   turn-end reaper (`shells.ts`) never sees it: it only knows shells a Pi process started.
 * - **Identity** is the boot id, the pid and the process's start time together. A pid alone may
 *   belong to someone else after a reboot, and is never signalled.
 * - **One result.** The first of exit, stop, deadline and loss sets `ended`; the supervisor saves the
 *   message before the record is marked `delivered` (`Supervisor.deliverBackground`), and a start
 *   that finds the message saved only marks it.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ErrorCode, HelmError, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type { BackgroundReadResult } from "../../protocol/methods.ts";
import {
	BACKGROUND_DEADLINE_MINUTES,
	BACKGROUND_MAX_DEADLINE_MINUTES,
	type Thread,
	type ThreadBackground,
} from "../../protocol/model.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { ClockTimer } from "../clock.ts";
import type { DaemonContext } from "../context.ts";
import type { Logger } from "../log.ts";
import { mention, outputTail, plainOutput, readEnd, tilde } from "./commands.ts";
import { resultMark } from "./messages.ts";
import type { Supervisor } from "./supervisor.ts";
import { errorMessage } from "./util.ts";

export const MAX_PER_THREAD = 3;
export const MAX_PER_MACHINE = 12;
/** A command killed more often than this is reported as lost. */
export const MAX_RESTARTS = 5;
/** A command that writes more than this is ended. */
export const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
/** This many commands in a row that each ended within `QUICK_MS` belong in the shell; refused for a while. */
const QUICK_IN_A_ROW = 3;
const QUICK_MS = 60_000;
const QUICK_REFUSED_MS = 10 * 60_000;
const MAX_COMMAND_CHARS = 20_000;
const MAX_WAITING_ON_CHARS = 120;
/** Ended commands `background.read` still knows, per thread. */
const KEEP_ENDED = 5;
/** `ps` gives start times in whole seconds. */
const START_SLACK_MS = 2000;
/** The machine slept when ticks are further apart than this: deadlines move on. */
const SLEEP_GAP_MS = 60_000;
const SEEN_EVERY_MS = 60_000;
const IDENTITY_EVERY_MS = 30_000;

/** `$1` is the command's directory. See the file comment for the line it waits for. */
const WRAPPER = `read -r go || exit 0
[ "$go" = go ] || exit 0
: > "$1/began"
/bin/bash "$1/command.sh" </dev/null
code=$?
printf '%s\\n' "$code" > "$1/exit.tmp" && mv "$1/exit.tmp" "$1/exit"`;

type EndKind = "exit" | "stopped" | "deadline" | "output" | "lost";

interface Ended {
	kind: EndKind;
	at: number;
	exitCode?: number;
	/** For the message: why, in a sentence. */
	why?: string;
	/** Who said to stop waiting. */
	by?: "user" | "agent";
	/** Nobody is told (its own thread stopped it). */
	silent?: boolean;
}

interface Process {
	pid: number;
	startMs: number;
	boot: string;
}

export interface BackgroundEntry {
	id: string;
	threadId: string;
	agentId: string;
	command: string;
	waitingOn: string;
	once?: boolean;
	startedAt: number;
	deadlineAt: number;
	restarts: number;
	/** When helmd last saw it, to the minute. */
	seenAt: number;
	proc?: Process;
	ended?: Ended;
	/** Its result is saved for the thread, or needs no message. */
	delivered?: boolean;
}

export interface ProcRow {
	pid: number;
	ppid: number;
	pgid: number;
	startMs: number;
}

export interface BackgroundOptions {
	tickMs?: number;
	/** Between SIGTERM and SIGKILL. */
	graceMs?: number;
	/** This boot's id (tests). */
	bootId?: () => Promise<string>;
}

export class BackgroundCommands {
	private readonly ctx: DaemonContext;
	private readonly sup: Supervisor;
	private readonly log: Logger;
	private readonly tickMs: number;
	private readonly graceMs: number;
	private readonly bootId: () => Promise<string>;
	private readonly entries = new Map<string, BackgroundEntry>();
	/** Entries being checked, started or ended right now. */
	private readonly busy = new Set<string>();
	private timer: ClockTimer | undefined;
	private lastTick = 0;
	private lastIdentity = 0;
	private closed = false;
	/** Real time: exit files older than this were written while this helmd did not run. */
	private readonly bornAt = Date.now();

	constructor(ctx: DaemonContext, sup: Supervisor, options: BackgroundOptions = {}) {
		this.ctx = ctx;
		this.sup = sup;
		this.log = ctx.log.child("background");
		this.tickMs = options.tickMs ?? 1000;
		this.graceMs = options.graceMs ?? 3000;
		this.bootId = options.bootId ?? currentBootId;
	}

	// ---------------------------------------------------------------- lifecycle

	/** Before the supervisor recovers: read the records, and mark results it has saved already. */
	load(): void {
		for (const agent of this.ctx.store.listAgents({ includeArchived: true })) this.loadAgent(agent.id);
		for (const e of this.entries.values())
			if (e.ended && !e.delivered && this.sup.hasBackgroundResult(e.threadId, e.id)) this.commit(e);
	}

	/** After the supervisor recovered: take up what still runs, restart what was killed, deliver what ended. */
	start(): void {
		this.lastTick = this.ctx.clock.now();
		this.timer = this.ctx.clock.setInterval(() => this.tick(), this.tickMs);
		this.reportMissing();
		// helmd may have stopped between saving a record and `Thread.background`.
		for (const id of new Set([...this.entries.values()].map((e) => e.threadId))) this.syncThread(id);
		for (const e of this.active()) this.check(e, true);
	}

	/** helmd stops: the commands run on. */
	dispose(): void {
		this.closed = true;
		this.timer?.clear();
	}

	/**
	 * Threads of `agentId` (default: all here) that list a command this machine has no record of: it
	 * ran on another machine, which kept or lost it. The thread is told rather than left waiting.
	 */
	reportMissing(agentId?: string): void {
		for (const thread of this.ctx.store.listThreads(agentId ? { agentId } : {})) {
			if (!thread.background?.length || !this.sup.runsHere(thread.agentId)) continue;
			for (const b of thread.background) {
				if (this.entries.has(b.id)) continue;
				const now = this.ctx.clock.now();
				const e: BackgroundEntry = {
					id: b.id,
					threadId: thread.id,
					agentId: thread.agentId,
					command: b.command,
					waitingOn: b.waitingOn,
					startedAt: Date.parse(b.startedAt) || now,
					deadlineAt: now,
					restarts: b.restarts ?? 0,
					seenAt: now,
				};
				this.entries.set(e.id, e);
				this.run(e, () =>
					this.finish(e, { kind: "lost", at: now, why: "This machine has no record of it; it is not running here." }),
				);
			}
		}
	}

	// ---------------------------------------------------------------- API

	async startCommand(
		thread: Thread,
		params: { command: string; waitingOn: string; deadlineMinutes?: number; once?: boolean },
	): Promise<ThreadBackground> {
		if (this.closed) throw new HelmError(ErrorCode.Unavailable, "helmd is shutting down");
		const command = params.command.trim();
		if (!command) throw invalidParams("command is required");
		if (command.length > MAX_COMMAND_CHARS)
			throw invalidParams(`command is over ${MAX_COMMAND_CHARS} characters: put it in a script file and run that`);
		const waitingOn = params.waitingOn.replace(/\s+/gu, " ").trim();
		if (!waitingOn) throw invalidParams("waitingOn is required");
		if (waitingOn.length > MAX_WAITING_ON_CHARS)
			throw invalidParams(`waitingOn is over ${MAX_WAITING_ON_CHARS} characters`);
		const minutes = params.deadlineMinutes ?? BACKGROUND_DEADLINE_MINUTES;
		if (!(minutes > 0) || minutes > BACKGROUND_MAX_DEADLINE_MINUTES)
			throw invalidParams(`deadlineMinutes must be over 0 and at most ${BACKGROUND_MAX_DEADLINE_MINUTES}`);
		if (thread.state === "archived" || this.sup.isRetired(thread.id))
			throw invalidState(`thread ${thread.id} is archived`);
		if (this.sup.isHandingOver(thread.agentId))
			throw invalidState(`agent ${thread.agentId} is moving to another machine; start the command there`);
		this.sup.assertRunsHere(thread.agentId, "run a background command");
		const active = this.active();
		if (active.filter((e) => e.threadId === thread.id).length >= MAX_PER_THREAD)
			throw invalidState(
				`${MAX_PER_THREAD} background commands already run for ${thread.id}: wait for one or stop one with background_stop`,
			);
		if (active.length >= MAX_PER_MACHINE)
			throw invalidState(
				`${MAX_PER_MACHINE} background commands already run on this machine: try again when one has ended`,
			);

		const now = this.ctx.clock.now();
		if (watchesHelm(command))
			throw invalidParams(
				"do not watch other threads or tasks with a background command: their reports reach their agent by themselves",
			);
		const recent = [...this.entries.values()]
			.filter((e) => e.threadId === thread.id && e.ended)
			.sort((a, b) => b.ended!.at - a.ended!.at)
			.slice(0, QUICK_IN_A_ROW);
		if (
			recent.length === QUICK_IN_A_ROW &&
			recent.every((e) => e.ended!.kind === "exit" && e.ended!.at - e.startedAt < QUICK_MS) &&
			now - recent[0]!.ended!.at < QUICK_REFUSED_MS
		)
			throw invalidState(
				`your last ${QUICK_IN_A_ROW} background commands each ended within a minute: run commands this short in the shell, or put the whole loop into one background command`,
			);
		const e: BackgroundEntry = {
			id: this.newId(),
			threadId: thread.id,
			agentId: thread.agentId,
			command,
			waitingOn,
			...(params.once ? { once: true } : {}),
			startedAt: now,
			deadlineAt: now + Math.round(minutes * 60_000),
			restarts: 0,
			seenAt: now,
		};
		this.entries.set(e.id, e);
		this.busy.add(e.id);
		try {
			this.save(e.threadId, e.agentId);
			await this.launch(e);
			if (!e.ended) this.syncThread(e.threadId);
		} catch (error) {
			this.entries.delete(e.id);
			this.save(e.threadId, e.agentId);
			rmSync(this.dir(e.id), { recursive: true, force: true });
			throw invalidState(`could not start the command: ${errorMessage(error)}`);
		} finally {
			this.busy.delete(e.id);
		}
		this.log.info(`${thread.id}: ${e.id} started (${e.waitingOn}): ${mention(command)}`);
		return view(e);
	}

	read(threadId: string, id: string): BackgroundReadResult {
		const e = this.entry(threadId, id);
		const result: BackgroundReadResult = {
			threadId,
			id,
			waitingOn: e.waitingOn,
			command: e.command,
			running: !e.ended,
			status: e.ended ? statusText(e.ended) : "running",
			startedAt: iso(e.startedAt),
			output: this.output(e),
			outputPath: this.outputPath(e.id),
		};
		if (e.ended?.exitCode !== undefined) result.exitCode = e.ended.exitCode;
		if (e.ended) result.endedAt = iso(e.ended.at);
		else result.deadlineAt = iso(e.deadlineAt);
		return result;
	}

	/** `by`: the thread itself (nobody is told), or who told it to stop waiting. False: it had ended. */
	async stop(threadId: string, id: string, by: "self" | "user" | "agent"): Promise<boolean> {
		const e = this.entry(threadId, id);
		if (e.ended) return false;
		await this.finish(e, {
			kind: "stopped",
			at: this.ctx.clock.now(),
			...(by === "self" ? { silent: true } : { by }),
		});
		return true;
	}

	/** End every command of a thread and tell it why (its agent is archived: with its next turn). */
	async stopAll(threadId: string, why: string): Promise<void> {
		await Promise.all(
			this.active()
				.filter((e) => e.threadId === threadId)
				.map((e) => this.finish(e, { kind: "stopped", at: this.ctx.clock.now(), why })),
		);
	}

	/** The thread is archived or deleted: end its commands and forget them. Returns once they are dead. */
	async forget(threadId: string): Promise<void> {
		const mine = [...this.entries.values()].filter((e) => e.threadId === threadId);
		const now = this.ctx.clock.now();
		await Promise.all(
			mine.map(async (e) => {
				e.ended ??= { kind: "stopped", at: now, silent: true };
				e.delivered = true;
				await this.kill(e).catch((error) => this.log.warn(`${e.id}: could not end it`, errorMessage(error)));
			}),
		);
		if (mine.length > 0) this.syncThread(threadId);
		for (const e of mine) this.drop(e);
		if (mine[0]) this.save(threadId, mine[0].agentId);
	}

	/**
	 * The agent moves to another machine, and its threads are quiet: end its commands here and return
	 * them for the handover file, to be started again there. One that ended, or that must not run twice,
	 * gets its result now, which travels with the waiting messages. The records stay until `moved`: a
	 * handover that fails starts them again here.
	 */
	async suspend(agentId: string): Promise<BackgroundEntry[]> {
		const out: BackgroundEntry[] = [];
		for (const e of this.active().filter((x) => x.agentId === agentId)) {
			while (this.busy.has(e.id)) await sleep(20);
			this.busy.add(e.id);
			try {
				const exit = this.exitOf(e);
				if (e.ended) await this.settle(e);
				else if (exit) await this.finish(e, { kind: "exit", at: exit.at, exitCode: exit.code });
				else if (e.once && this.began(e)) {
					await this.finish(e, {
						kind: "lost",
						at: this.ctx.clock.now(),
						why: "It was ended because the agent moves to another machine. It was started with once, so helmd does not run it again: check what it already did.",
					});
				} else {
					await this.kill(e);
					rmSync(join(this.dir(e.id), "exit"), { force: true });
					delete e.proc;
					e.seenAt = this.ctx.clock.now();
					this.save(e.threadId, e.agentId);
					out.push({ ...e });
				}
			} finally {
				this.busy.delete(e.id);
			}
		}
		return out;
	}

	/** The agent runs on another machine now: forget its commands here. */
	moved(agentId: string): void {
		for (const e of [...this.entries.values()].filter((x) => x.agentId === agentId)) {
			this.drop(e);
			this.save(e.threadId, e.agentId);
		}
	}

	/** The agent moved here: take over the commands `suspend` returned. They start once its threads may run. */
	adopt(agentId: string, entries: readonly BackgroundEntry[]): void {
		this.moved(agentId);
		for (const e of entries) {
			if (e.agentId !== agentId || !this.ctx.store.getThread(e.threadId)) continue;
			this.entries.set(e.id, { ...e });
			this.save(e.threadId, agentId);
		}
	}

	// ---------------------------------------------------------------- watching

	private active(): BackgroundEntry[] {
		return [...this.entries.values()].filter((e) => !e.delivered);
	}

	private tick(): void {
		const now = this.ctx.clock.now();
		const gap = now - this.lastTick;
		this.lastTick = now;
		const active = this.active();
		// The machine slept, and the commands with it: that time does not count.
		if (gap > SLEEP_GAP_MS + this.tickMs) {
			const touched = new Set(active.filter((e) => !e.ended));
			for (const e of touched) e.deadlineAt += gap - this.tickMs;
			for (const id of new Set([...touched].map((e) => e.threadId))) this.syncThread(id);
		}
		const identity = now - this.lastIdentity >= IDENTITY_EVERY_MS;
		if (identity) this.lastIdentity = now;
		for (const e of active) this.check(e, identity);
	}

	/** Look at one entry. `identity`: also make sure that its pid is still the same process. */
	private check(e: BackgroundEntry, identity: boolean): void {
		this.run(e, async () => {
			if (!this.sup.runsHere(e.agentId)) {
				if (this.sup.isHandingOver(e.agentId)) return;
				// Another machine took the agent: its thread is that machine's to tell.
				e.ended ??= { kind: "stopped", at: this.ctx.clock.now(), silent: true };
				await this.kill(e);
				this.drop(e);
				this.save(e.threadId, e.agentId);
				return;
			}
			if (e.ended) {
				// helmd may have stopped between noting the end and killing the processes.
				await this.kill(e);
				return this.settle(e);
			}
			const now = this.ctx.clock.now();
			let exit = this.exitOf(e);
			if (!exit) {
				if (this.outputBytes(e) > MAX_OUTPUT_BYTES)
					return this.finish(e, { kind: "output", at: now, why: "It wrote over 50 MB, so helmd ended it." });
				const alive = e.proc !== undefined && pidExists(e.proc.pid) && (!identity || (await this.isOurs(e.proc)));
				if (alive && now < e.deadlineAt) {
					if (now - e.seenAt >= SEEN_EVERY_MS) {
						e.seenAt = now;
						this.save(e.threadId, e.agentId);
					}
					return;
				}
				// It may have ended between the two looks.
				exit = this.exitOf(e);
				if (!exit && alive)
					return this.finish(e, { kind: "deadline", at: now, why: "Its deadline passed, so helmd ended it." });
				if (!exit) return this.killed(e);
			}
			// A signal while helmd did not run: the machine (or helmd's systemd unit) went down and took the
			// command along, and the wrapper could still note it.
			if (SHUTDOWN_CODES.has(exit.code) && exit.at < this.bornAt) return this.killed(e);
			await this.finish(e, { kind: "exit", at: exit.at, exitCode: exit.code });
		});
	}

	/** It is gone without an exit status (a reboot, a kill): start it again, unless it must not run twice. */
	private async killed(e: BackgroundEntry): Promise<void> {
		if (e.ended) return;
		const now = this.ctx.clock.now();
		if (e.once && this.began(e))
			return this.finish(e, {
				kind: "lost",
				at: now,
				why: "It was killed before it finished (the machine restarted, or something ended it). It was started with once, so helmd did not run it again: check what it already did.",
			});
		if (e.restarts >= MAX_RESTARTS)
			return this.finish(e, {
				kind: "lost",
				at: now,
				why: `It was killed before it finished, and again after each of ${MAX_RESTARTS} restarts.`,
			});
		// What is left of the first run must be gone before a second starts.
		if (!(await this.kill(e))) throw new Error("what is left of it could not be ended yet");
		if (e.ended) return;
		e.deadlineAt += Math.max(0, now - e.seenAt);
		e.seenAt = now;
		// Without a process it never ran here: it moved to this machine, or helmd died before it began.
		if (e.proc) e.restarts++;
		delete e.proc;
		this.save(e.threadId, e.agentId);
		this.log.info(`${e.threadId}: ${e.id} has no process; starting it again (restart ${e.restarts})`);
		try {
			await this.launch(e);
			if (!e.ended) this.syncThread(e.threadId);
		} catch (error) {
			await this.finish(e, {
				kind: "lost",
				at: now,
				why: `It ended before it finished, and could not be started again: ${errorMessage(error)}`,
			});
		}
	}

	/** The first caller decides how it ended; it returns when the processes are gone and the thread has the result. */
	private async finish(e: BackgroundEntry, ended: Ended): Promise<void> {
		if (e.ended) return;
		e.ended = ended;
		this.save(e.threadId, e.agentId);
		await this.kill(e).catch((error) => this.log.warn(`${e.id}: could not end it`, errorMessage(error)));
		this.log.info(`${e.threadId}: ${e.id} ended: ${statusText(ended)}`);
		await this.settle(e);
	}

	private async settle(e: BackgroundEntry): Promise<void> {
		if (!e.ended || e.delivered || this.closed) return;
		if (e.ended.silent || !this.ctx.store.getThread(e.threadId)) return this.commit(e);
		await this.sup.deliverBackground(e.threadId, e.id, this.resultText(e), () => this.commit(e));
	}

	private commit(e: BackgroundEntry): void {
		if (e.delivered) return;
		e.delivered = true;
		const ended = [...this.entries.values()].filter((x) => x.threadId === e.threadId && x.delivered);
		ended.sort((a, b) => (b.ended?.at ?? 0) - (a.ended?.at ?? 0));
		for (const old of ended.slice(KEEP_ENDED)) this.drop(old);
		this.save(e.threadId, e.agentId);
		this.syncThread(e.threadId);
	}

	/** Run `fn` for an entry unless something else is at it; failures are logged and the next tick tries again. */
	private run(e: BackgroundEntry, fn: () => Promise<void>): void {
		if (this.closed || this.busy.has(e.id)) return;
		this.busy.add(e.id);
		fn()
			.catch((error) => {
				if (!this.closed) this.log.warn(`${e.id}: ${errorMessage(error)}`);
			})
			.finally(() => this.busy.delete(e.id));
	}

	// ---------------------------------------------------------------- processes

	private async launch(e: BackgroundEntry): Promise<void> {
		const dir = this.dir(e.id);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const name of ["began", "exit", "exit.tmp"]) rmSync(join(dir, name), { force: true });
		writeFileSync(join(dir, "command.sh"), `${e.command}\n`, { mode: 0o600 });
		const thread = this.ctx.store.getThread(e.threadId);
		if (!thread) throw notFound(`thread ${e.threadId}`);
		if (!existsSync(thread.cwd)) throw new Error(`working directory ${thread.cwd} does not exist`);
		const env = await this.sup.commandEnv(thread);
		const boot = await this.bootId();
		const out = openSync(this.outputPath(e.id), "a", 0o600);
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("/bin/bash", ["-c", WRAPPER, "helm-background", dir], {
				cwd: thread.cwd,
				env,
				detached: true,
				stdio: ["pipe", out, out],
			});
		} finally {
			closeSync(out);
		}
		child.stdin?.on("error", () => undefined);
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
		child.unref();
		const pid = child.pid!;
		let row: ProcRow | undefined;
		try {
			row = (await listProcesses()).find((p) => p.pid === pid);
			if (!row) throw new Error("its process ended at once");
		} catch (error) {
			child.stdin?.end();
			throw error;
		}
		// Stopped meanwhile, or helmd is going: without its line the wrapper exits and runs nothing.
		if (e.ended || this.closed) {
			child.stdin?.end();
			return;
		}
		e.proc = { pid, startMs: row.startMs, boot };
		this.save(e.threadId, e.agentId);
		child.stdin?.end("go\n");
		child.once("exit", () => this.check(e, false));
	}

	private async isOurs(proc: Process): Promise<boolean> {
		if (proc.boot !== (await this.bootId())) return false;
		const row = (await listProcesses()).find((p) => p.pid === proc.pid);
		return row !== undefined && sameStart(row.startMs, proc.startMs);
	}

	/** End what is left of the command: its process group and everything those processes started. False: something survived. */
	private async kill(e: BackgroundEntry): Promise<boolean> {
		const proc = e.proc;
		if (!proc || proc.boot !== (await this.bootId())) return true;
		const endedAt = this.exitOf(e)?.at;
		const pids = new Map<number, number>();
		const left = async (): Promise<ProcRow[]> => {
			const rows = await listProcesses();
			for (const p of ownProcesses(rows, proc, endedAt)) pids.set(p.pid, p.startMs);
			return rows.filter((p) => pids.has(p.pid) && sameStart(p.startMs, pids.get(p.pid)!));
		};
		const signal = (rows: ProcRow[], name: NodeJS.Signals): void => {
			for (const p of rows) {
				try {
					process.kill(p.pid, name);
				} catch {
					// gone
				}
			}
		};
		let rows = await left();
		if (rows.length === 0) return true;
		signal(rows, "SIGTERM");
		const until = Date.now() + this.graceMs;
		while (Date.now() < until) {
			await sleep(100);
			rows = await left();
			if (rows.length === 0) return true;
		}
		for (let i = 0; i < 5 && rows.length > 0; i++) {
			signal(rows, "SIGKILL");
			await sleep(50);
			rows = await left();
		}
		if (rows.length > 0) this.log.warn(`${e.id}: still running after SIGKILL: ${rows.map((p) => p.pid).join(", ")}`);
		return rows.length === 0;
	}

	/** Whether the wrapper got its line, so the command may have done something. */
	private began(e: BackgroundEntry): boolean {
		return existsSync(join(this.dir(e.id), "began"));
	}

	private outputBytes(e: BackgroundEntry): number {
		try {
			return statSync(this.outputPath(e.id)).size;
		} catch {
			return 0;
		}
	}

	private exitOf(e: BackgroundEntry): { code: number; at: number } | undefined {
		const path = join(this.dir(e.id), "exit");
		try {
			const code = Number.parseInt(readFileSync(path, "utf8"), 10);
			return Number.isFinite(code) ? { code, at: statSync(path).mtimeMs } : undefined;
		} catch {
			return undefined;
		}
	}

	// ---------------------------------------------------------------- records

	private newId(): string {
		for (;;) {
			const id = `bg-${randomBytes(4).toString("hex")}`;
			if (!this.entries.has(id)) return id;
		}
	}

	private entry(threadId: string, id: string): BackgroundEntry {
		const e = this.entries.get(id);
		if (!e || e.threadId !== threadId) throw notFound(`background command ${id} of ${threadId}`);
		return e;
	}

	private dir(id: string): string {
		return join(this.ctx.paths.runDir, "background", id);
	}

	private outputPath(id: string): string {
		return join(this.dir(id), "output.log");
	}

	private output(e: BackgroundEntry): string {
		return outputTail(plainOutput(readEnd(this.outputPath(e.id))));
	}

	private recordsDir(agentId: string): string {
		return join(this.ctx.store.agentPaths(agentId).dir, "background");
	}

	private loadAgent(agentId: string): void {
		let files: string[];
		try {
			files = readdirSync(this.recordsDir(agentId)).filter((f) => f.endsWith(".json") && !f.startsWith("."));
		} catch {
			return;
		}
		for (const file of files) {
			try {
				const raw = readJson<{ entries?: BackgroundEntry[] }>(join(this.recordsDir(agentId), file));
				for (const e of raw?.entries ?? []) if (e.id && e.threadId) this.entries.set(e.id, e);
			} catch (error) {
				this.log.warn(`${file}: unreadable background records`, errorMessage(error));
			}
		}
	}

	private save(threadId: string, agentId: string): void {
		const entries = [...this.entries.values()].filter((e) => e.threadId === threadId);
		const path = join(this.recordsDir(agentId), `${threadId}.json`);
		if (entries.length === 0) rmSync(path, { force: true });
		else writeJsonAtomic(path, { entries });
	}

	private drop(e: BackgroundEntry): void {
		this.entries.delete(e.id);
		rmSync(this.dir(e.id), { recursive: true, force: true });
	}

	/** Bring `Thread.background` in line with the records. */
	private syncThread(threadId: string): void {
		const thread = this.ctx.store.getThread(threadId);
		if (!thread) return;
		const list = this.active()
			.filter((e) => e.threadId === threadId)
			.map(view);
		if (JSON.stringify(list) === JSON.stringify(thread.background ?? [])) return;
		const background = list.length > 0 ? list : undefined;
		this.sup.updateThread(threadId, { background });
		this.ctx.publish({
			type: "thread.background",
			agentId: thread.agentId,
			threadId,
			...(background ? { background } : {}),
		});
	}

	private resultText(e: BackgroundEntry): string {
		const ended = e.ended!;
		const took = duration(ended.at - e.startedAt);
		const how = {
			exit: `ended: exit ${ended.exitCode}, after ${took}`,
			stopped: `was stopped after ${took}`,
			output: `was ended after ${took}`,
			deadline: `did not finish: deadline passed after ${took}`,
			lost: `was lost after ${took}`,
		}[ended.kind];
		const again = e.restarts > 0 ? ` helmd started it again ${e.restarts}× after it was killed.` : "";
		if (ended.by) {
			const who = ended.by === "user" ? "the user" : "your agent";
			return `${resultMark(e.id)}was stopped: ${who} said to stop waiting on ${e.waitingOn}. The command was ended; go on without it.`;
		}
		const lines = [
			`${resultMark(e.id)}(waiting on: ${e.waitingOn}) ${how}.${ended.why ? ` ${ended.why}` : ""}${again}`,
			"",
			`Command: ${mention(e.command)}`,
		];
		const output = this.output(e);
		if (output) lines.push("Last lines of its output:", "", "```", output.replace(/```/g, "'''"), "```");
		else lines.push("It printed nothing.");
		lines.push("", `Whole output: ${tilde(this.outputPath(e.id))}`);
		return lines.join("\n");
	}
}

/** Exit codes of a command ended by SIGHUP, SIGKILL or SIGTERM. */
const SHUTDOWN_CODES: ReadonlySet<number> = new Set([129, 137, 143]);

/** A loop over Helm's own thread and task lists. */
export function watchesHelm(command: string): boolean {
	return (
		/(^|[\s;&|(`])helm\s+(threads?|tasks?|status|history|digest)\b/u.test(command) &&
		/\b(sleep|watch|while|until)\b/u.test(command)
	);
}

function view(e: BackgroundEntry): ThreadBackground {
	const b: ThreadBackground = {
		id: e.id,
		waitingOn: e.waitingOn,
		command: e.command,
		startedAt: iso(e.startedAt),
		deadlineAt: iso(e.deadlineAt),
	};
	if (e.once) b.once = true;
	if (e.restarts > 0) b.restarts = e.restarts;
	return b;
}

function statusText(ended: Ended): string {
	if (ended.kind === "exit") return `exit ${ended.exitCode}`;
	if (ended.kind === "output") return "too much output";
	return ended.kind === "deadline" ? "deadline passed" : ended.kind;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function duration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.round(s / 60);
	return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameStart(a: number, b: number): boolean {
	return Math.abs(a - b) <= START_SLACK_MS;
}

function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * The processes that belong to a command whose wrapper is (or was) `proc`: its group and all their
 * descendants. None when the pid now names another process. With the wrapper gone, a group of that
 * number counts only if its processes started while the command ran (`endedAt`: when it exited).
 */
export function ownProcesses(
	rows: readonly ProcRow[],
	proc: { pid: number; startMs: number },
	endedAt?: number,
): ProcRow[] {
	const leader = rows.find((p) => p.pid === proc.pid);
	if (leader && !sameStart(leader.startMs, proc.startMs)) return [];
	const own = new Map<number, ProcRow>();
	for (const p of rows) {
		if (p.pgid !== proc.pid || p.startMs < proc.startMs - START_SLACK_MS) continue;
		if (!leader && endedAt !== undefined && p.startMs > endedAt + START_SLACK_MS) continue;
		own.set(p.pid, p);
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const p of rows) {
			if (own.has(p.pid) || !own.has(p.ppid)) continue;
			own.set(p.pid, p);
			grew = true;
		}
	}
	return [...own.values()];
}

/** Parse `ps -A -o pid=,ppid=,pgid=,stat=,lstart=` (C locale, UTC); zombies are left out. */
export function parseProcesses(text: string): ProcRow[] {
	const rows: ProcRow[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
		if (!m || m[4]!.startsWith("Z")) continue;
		const startMs = Date.parse(`${m[5]} UTC`);
		if (Number.isFinite(startMs)) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), startMs });
	}
	return rows;
}

async function listProcesses(): Promise<ProcRow[]> {
	return parseProcesses(
		await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="], { ...process.env, LC_ALL: "C", TZ: "UTC" }),
	);
}

let boot: Promise<string> | undefined;

/** Names this boot of the machine. */
function currentBootId(): Promise<string> {
	boot ??= (async () => {
		if (process.platform === "darwin") return (await run("sysctl", ["-n", "kern.bootsessionuuid"])).trim();
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	})();
	boot.catch(() => {
		boot = undefined;
	});
	return boot;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout) => {
			if (error) reject(error);
			else resolve(String(stdout));
		});
	});
}
