/**
 * Leaked-process reaper: finds processes that a thread's shell tool calls left running and kills
 * them when the thread's turn ends (and everything on archive).
 *
 * How shells are found. Pi's bash tool spawns every command as `bash -c <command>` with
 * `detached: true`, so each call's shell leads its own process group (pgid = the shell's pid),
 * and everything the command starts stays in that group unless it moves itself out (a background
 * job of a non-interactive shell, `nohup … &`, `disown`: all stay). Pi kills the group when a call
 * is aborted or times out, but not when the shell exits while a background job runs on: that job
 * is re-parented to pid 1 and lives on, unseen.
 *
 * helmd starts each agent and thread Pi with `BASH_ENV` pointing at `record.sh` and
 * `HELM_SHELLS_DIR` at `run/shells/<thread-id>/`. Bash sources `BASH_ENV` before running a
 * `-c` command, so every shell Pi starts creates `<dir>/<its pid>` (the file's mtime is its start,
 * its text the `-c` command, which is how one running tool call is found: `cancel`)
 * and then removes both variables, so the shells it starts do not record themselves (the user's
 * own `BASH_ENV`, if any, is restored and sourced). A record names a process group to look in;
 * processes in it that started after the record are the call's processes, wherever their parent
 * went. Records of shells that were not group leaders (a `bash -c` an extension runs without
 * `detached`) match nothing: no process has a pgid equal to their pid.
 *
 * What is kept. When a turn ends, a group with a process listening on a TCP port is a server
 * the thread started on purpose (a dev server, a preview): it is kept while the thread lives
 * and killed when the thread is archived. Every other group still running (a test runner, a
 * watcher, a build in the background) is killed. Helpers the Pi process itself owns (MCP
 * servers, LSP servers) are not started by a recorded shell and are never touched.
 *
 * Limits: only bash reads `BASH_ENV` (a `shellPath` of zsh or fish records nothing), and a
 * process that calls `setsid` itself is found only while its parent is still in the group.
 */

import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { cancelledToolFile, ENV_SHELLS_DIR } from "../../protocol/cancelled-tool.ts";
import { writeFileAtomic } from "../../store/fs.ts";

/** One line of `ps`. */
export interface ProcInfo {
	pid: number;
	ppid: number;
	pgid: number;
	/** Seconds since it started. */
	elapsedSec: number;
	/** Percent of one core. */
	cpu: number;
	command: string;
}

/** A shell a thread's tool call started: its pid (= the process group it leads) and start time. */
export interface ShellRecord {
	pgid: number;
	startedMs: number;
}

/** `ps` reports start times in whole seconds: a process counts as the shell's if it started this close before it. */
export const START_SLACK_MS = 2000;

export const PS_ARGS = ["-A", "-o", "pid=,ppid=,pgid=,etime=,%cpu=,command="];

/** `ps`'s `etime`: `[[dd-]hh:]mm:ss`. NaN when it is not that. */
export function parseEtime(text: string): number {
	const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/u.exec(text.trim());
	if (!m) return Number.NaN;
	const [, d, h, mi, s] = m;
	return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi) * 60 + Number(s);
}

/** Parse `ps -o pid=,ppid=,pgid=,etime=,%cpu=,command=`. Lines that do not parse are skipped. */
export function parsePs(out: string): ProcInfo[] {
	const procs: ProcInfo[] = [];
	for (const line of out.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+(.*)$/u.exec(line);
		if (!m) continue;
		const elapsedSec = parseEtime(m[4] ?? "");
		if (!Number.isFinite(elapsedSec)) continue;
		procs.push({
			pid: Number(m[1]),
			ppid: Number(m[2]),
			pgid: Number(m[3]),
			elapsedSec,
			cpu: Number((m[5] ?? "0").replace(",", ".")) || 0,
			command: (m[6] ?? "").trim(),
		});
	}
	return procs;
}

/** A recorded shell's processes still running: its group (started after it) and their descendants. */
export interface ShellGroup {
	record: ShellRecord;
	procs: ProcInfo[];
}

/**
 * The live processes of each record: members of its process group that started after the shell
 * (so a reused pgid does not match), plus their descendants by parent pid (a child that moved to
 * a group of its own). `protect` pids (helmd, the Pi process) are never included. Records with
 * no live process come back with an empty `procs`.
 */
export function groupsOf(
	procs: readonly ProcInfo[],
	records: readonly ShellRecord[],
	nowMs: number,
	protect: ReadonlySet<number> = new Set(),
): ShellGroup[] {
	const children = new Map<number, ProcInfo[]>();
	for (const p of procs) {
		const list = children.get(p.ppid);
		if (list) list.push(p);
		else children.set(p.ppid, [p]);
	}
	const taken = new Set<number>();
	return records.map((record) => {
		const out: ProcInfo[] = [];
		const add = (p: ProcInfo): void => {
			if (taken.has(p.pid) || protect.has(p.pid) || p.pid <= 1) return;
			taken.add(p.pid);
			out.push(p);
		};
		for (const p of procs) {
			if (p.pgid !== record.pgid) continue;
			const startedMs = nowMs - p.elapsedSec * 1000;
			if (startedMs + START_SLACK_MS < record.startedMs) continue; // an older process: the pgid was reused
			add(p);
		}
		for (let i = 0; i < out.length; i++) {
			for (const child of children.get(out[i]!.pid) ?? []) {
				// A descendant that started before the shell cannot be one of its own.
				if (nowMs - child.elapsedSec * 1000 + START_SLACK_MS < record.startedMs) continue;
				add(child);
			}
		}
		return { record, procs: out };
	});
}

export interface ReapPlan {
	/** Processes to kill. */
	kill: ProcInfo[];
	/** Groups kept because a process in them listens on a TCP port (servers). */
	kept: ShellGroup[];
	/** Records with no live process: their files can go. */
	spent: ShellRecord[];
}

/**
 * Which processes to kill. With `keepServers` (a turn ended), a group with a process in
 * `listening` is kept whole; without it (archive) everything goes.
 */
export function planReap(
	groups: readonly ShellGroup[],
	listening: ReadonlySet<number>,
	keepServers: boolean,
): ReapPlan {
	const plan: ReapPlan = { kill: [], kept: [], spent: [] };
	for (const group of groups) {
		if (group.procs.length === 0) plan.spent.push(group.record);
		else if (keepServers && group.procs.some((p) => listening.has(p.pid))) plan.kept.push(group);
		else plan.kill.push(...group.procs);
	}
	return plan;
}

// ------------------------------------------------------------------ the reaper

/** The script Pi's shells source through `BASH_ENV`. */
export const RECORD_SCRIPT = `# Written by helmd. Pi's shells source this through BASH_ENV: it notes the shell's pid so helm
# can find processes a tool call left running (src/daemon/supervisor/shells.ts).
if [ -n "\${HELM_SHELLS_DIR:-}" ]; then { printf '%s' "\${BASH_EXECUTION_STRING-}" > "$HELM_SHELLS_DIR/$$"; } 2>/dev/null; fi
unset HELM_SHELLS_DIR BASH_ENV
if [ -n "\${HELM_USER_BASH_ENV:-}" ]; then
	BASH_ENV=$HELM_USER_BASH_ENV
	export BASH_ENV
	unset HELM_USER_BASH_ENV
	. "$BASH_ENV"
fi
`;

export { ENV_SHELLS_DIR };
export const ENV_USER_BASH_ENV = "HELM_USER_BASH_ENV";

export interface ShellReaperDeps {
	/** `run/shells`. */
	dir: string;
	now?: () => number;
	/** The process table. Default: `ps`. */
	listProcesses?: () => Promise<ProcInfo[]>;
	/** Pids among `pids` listening on a TCP port. Default: `lsof`. */
	listening?: (pids: number[]) => Promise<Set<number>>;
	/** Send a signal; false when the process is gone. Default: `process.kill`. */
	kill?: (pid: number, signal: NodeJS.Signals | 0) => boolean;
	/** Wait between SIGTERM and SIGKILL. Default 1500 ms. */
	graceMs?: number;
	log?: { info(msg: string): void; warn(msg: string, ...rest: unknown[]): void };
}

/** How `cancel` ended: what it killed, or why it killed nothing. */
export type CancelResult = { killed: ProcInfo[] } | { refused: "not_found" | "ambiguous" | "ended" };

export interface ReapResult {
	killed: ProcInfo[];
	kept: ShellGroup[];
}

export class ShellReaper {
	private readonly dir: string;
	private readonly now: () => number;
	private readonly listProcesses: () => Promise<ProcInfo[]>;
	private readonly listening: (pids: number[]) => Promise<Set<number>>;
	private readonly kill: (pid: number, signal: NodeJS.Signals | 0) => boolean;
	private readonly graceMs: number;
	private readonly log: ShellReaperDeps["log"];
	private scriptWritten = false;

	constructor(deps: ShellReaperDeps) {
		this.dir = deps.dir;
		this.now = deps.now ?? Date.now;
		this.listProcesses = deps.listProcesses ?? psProcesses;
		this.listening = deps.listening ?? lsofListening;
		this.kill = deps.kill ?? signalProcess;
		this.graceMs = deps.graceMs ?? 1500;
		this.log = deps.log;
	}

	private threadDir(threadId: string): string {
		return join(this.dir, threadId.replace(/[^\w.-]/gu, "_"));
	}

	/** Environment for a thread's Pi process, so its shells record themselves. */
	childEnv(threadId: string, inherited: NodeJS.ProcessEnv = process.env): Record<string, string> {
		const script = join(this.dir, "record.sh");
		if (!this.scriptWritten) {
			writeFileAtomic(script, RECORD_SCRIPT);
			this.scriptWritten = true;
		}
		const dir = this.threadDir(threadId);
		mkdirSync(dir, { recursive: true });
		const env: Record<string, string> = { BASH_ENV: script, [ENV_SHELLS_DIR]: dir };
		const user = inherited.BASH_ENV;
		if (user && user !== script) env[ENV_USER_BASH_ENV] = user;
		return env;
	}

	/** The thread's recorded shells (started at or before `beforeMs`, when given). */
	records(threadId: string, beforeMs = Number.POSITIVE_INFINITY): ShellRecord[] {
		const dir = this.threadDir(threadId);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return [];
		}
		const out: ShellRecord[] = [];
		for (const name of names) {
			if (!/^\d+$/u.test(name)) continue;
			try {
				const startedMs = statSync(join(dir, name)).mtimeMs;
				if (startedMs <= beforeMs) out.push({ pgid: Number(name), startedMs });
			} catch {
				// removed meanwhile
			}
		}
		return out;
	}

	/** Live processes of the thread's shells started at or after `sinceMs` (for the watchdog's CPU figure). */
	async processesSince(threadId: string, sinceMs: number): Promise<ProcInfo[]> {
		const records = this.records(threadId).filter((r) => r.startedMs + START_SLACK_MS >= sinceMs);
		if (records.length === 0) return [];
		const groups = groupsOf(await this.listProcesses(), records, this.now(), new Set([process.pid]));
		return groups.flatMap((g) => g.procs);
	}

	/**
	 * End one running shell command of a thread: the processes of the one recorded shell that runs
	 * exactly `command` (Pi may put a configured prefix on the lines before it). Kills nothing when
	 * none or several match: never a guess. `stillOpen` is asked last, right before the first signal.
	 */
	async cancel(
		threadId: string,
		call: { toolCallId: string; command: string; startedMs: number; by: string },
		stillOpen: () => boolean = () => true,
	): Promise<CancelResult> {
		const dir = this.threadDir(threadId);
		const records = this.records(threadId).filter((r) => {
			if (r.startedMs + START_SLACK_MS < call.startedMs) return false;
			try {
				const ran = readFileSync(join(dir, String(r.pgid)), "utf8");
				return ran === call.command || ran.endsWith(`\n${call.command}`);
			} catch {
				return false;
			}
		});
		const groups = async (of: readonly ShellRecord[]) =>
			groupsOf(await this.listProcesses(), of, this.now(), new Set([process.pid])).filter((g) => g.procs.length > 0);
		const live = records.length > 0 ? await groups(records) : [];
		if (!stillOpen()) return { refused: "ended" };
		const [group, another] = live;
		if (!group) return { refused: "not_found" };
		if (another) return { refused: "ambiguous" };
		// Before the kill: Pi's extension reads it as soon as the command ends.
		writeFileAtomic(join(dir, cancelledToolFile(call.toolCallId)), call.by);
		await this.killAll(group.procs);
		// What the command started while it was being stopped (a trap, a retry loop).
		const rest = (await groups([group.record])).flatMap((g) => g.procs);
		for (const p of rest) this.kill(p.pid, "SIGKILL");
		return { killed: [...group.procs, ...rest.filter((p) => !group.procs.some((q) => q.pid === p.pid))] };
	}

	/** The call ended: its cancel note (if any) was read. */
	forgetCancelled(threadId: string, toolCallId: string): void {
		rmSync(join(this.threadDir(threadId), cancelledToolFile(toolCallId)), { force: true });
	}

	/**
	 * Kill what the thread's shells left running. `keepServers`: a turn ended (servers stay);
	 * otherwise the thread is archived (everything goes, and its directory). `beforeMs`: only
	 * shells started by then (a new turn may already be running new ones).
	 */
	async reap(threadId: string, options: { keepServers: boolean; beforeMs?: number }): Promise<ReapResult> {
		const records = this.records(threadId, options.beforeMs);
		if (records.length === 0) {
			if (!options.keepServers) this.removeDir(threadId);
			return { killed: [], kept: [] };
		}
		const groups = groupsOf(await this.listProcesses(), records, this.now(), new Set([process.pid]));
		const live = groups.flatMap((g) => g.procs.map((p) => p.pid));
		let listening = new Set<number>();
		if (options.keepServers && live.length > 0) {
			try {
				listening = await this.listening(live);
			} catch (error) {
				this.log?.warn(`${threadId}: could not check for listening servers`, error);
			}
		}
		const plan = planReap(groups, listening, options.keepServers);
		const dir = this.threadDir(threadId);
		for (const record of plan.spent) rmSync(join(dir, String(record.pgid)), { force: true });
		if (plan.kill.length > 0) await this.killAll(plan.kill);
		if (!options.keepServers) this.removeDir(threadId);
		else {
			const kept = new Set(plan.kept.map((g) => g.record.pgid));
			for (const group of groups)
				if (group.procs.length > 0 && !kept.has(group.record.pgid))
					rmSync(join(dir, String(group.record.pgid)), { force: true });
		}
		return { killed: plan.kill, kept: plan.kept };
	}

	private removeDir(threadId: string): void {
		rmSync(this.threadDir(threadId), { recursive: true, force: true });
	}

	private async killAll(procs: readonly ProcInfo[]): Promise<void> {
		const alive = procs.filter((p) => this.kill(p.pid, "SIGTERM"));
		if (alive.length === 0) return;
		await new Promise((resolve) => setTimeout(resolve, this.graceMs));
		for (const p of alive) if (this.kill(p.pid, 0)) this.kill(p.pid, "SIGKILL");
	}
}

function signalProcess(pid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

function run(cmd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
			// lsof exits 1 when nothing matched.
			if (error && !(cmd === "lsof" && stdout !== undefined && (error as { code?: unknown }).code === 1)) {
				reject(error);
				return;
			}
			resolve(String(stdout ?? ""));
		});
	});
}

async function psProcesses(): Promise<ProcInfo[]> {
	return parsePs(await run("ps", PS_ARGS));
}

/** Pids among `pids` with a TCP socket in LISTEN state (`lsof -F p` prints `p<pid>` lines). */
async function lsofListening(pids: number[]): Promise<Set<number>> {
	const out = await run("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fp", "-p", pids.join(",")]);
	const found = new Set<number>();
	for (const line of out.split("\n")) if (/^p\d+$/u.test(line)) found.add(Number(line.slice(1)));
	return found;
}
