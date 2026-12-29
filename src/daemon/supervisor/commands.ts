/**
 * Proposed commands (DESIGN.md "Proposed commands"): an agent or thread proposes a shell
 * command (`command.propose`); it shows as a needs-you item with `command` (a command card with
 * Run, Copy, Decline). Nothing runs until the user clicks Run in the Helm app, which calls
 * `command.run` and runs the command in its own terminal inside the card (`inline`), or opens it in
 * the user's terminal with a wrapper. Either runner writes the process id, then the exit status
 * (and, when shared, a transcript) into a private result directory helmd made. helmd polls
 * those directories, and when a status appears it records the run, tells the proposing thread
 * ("[helm] The user ran your proposed command …: exit 0", with the output's last lines), and
 * resolves the item. Decline tells the proposer and drops the item.
 *
 * helmd never runs a command itself: it only records and reports. The text the app runs is the
 * text helmd stored, checked again on `command.run`.
 */

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { forbidden, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import {
	type Agent,
	COMMAND_MAX_CHARS,
	COMMAND_SHELLS,
	COMMAND_TAIL_CHARS,
	COMMAND_TAIL_LINES,
	COMMAND_WHY_MAX_CHARS,
	type CommandProposal,
	type CommandShell,
	type DigestItem,
	type Thread,
} from "../../protocol/model.ts";
import { newDigestItemId } from "../../store/digest.ts";
import type { DaemonContext } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import { expandHome } from "../projects.ts";
import type { HandlerContext } from "../registry.ts";
import { askedFrom, type Digests } from "./digests.ts";
import { errorMessage } from "./util.ts";

export interface CommandParts {
	digests: Digests;
	/** Deliver a `[helm]` note to a thread (the proposer), waking it; throws when it cannot take it. */
	/** `hold`: an agent may get it in its wake window (a result that is no failure). */
	notify: (thread: Thread, text: string, options?: { hold?: boolean }) => Promise<void>;
	/** How often result directories are checked (tests pass a short one). Default 1000 ms. */
	pollMs?: number;
	/** How long a run's `pid` must be gone without `exit` before it is lost (tests). Default 5000 ms. */
	pidGoneMs?: number;
}

/** Longest item text (the card's one line). */
const TITLE_MAX_CHARS = 120;

/**
 * How long the process named in `pid` must have been gone, with no `exit` written, before the run
 * counts as lost: the runner writes `exit` a moment after its child ends.
 */
const PID_GONE_MS = 5000;

/** Bytes read from the end of a transcript for its tail. */
const TRANSCRIPT_READ_BYTES = 64 * 1024;

/** The item's text when the proposer gives no title: "Run `first line`". */
export function commandTitle(command: string, title: string | undefined): string {
	const given = title?.trim().replace(/\s+/g, " ");
	if (given) return given.slice(0, TITLE_MAX_CHARS);
	const first = command.trim().split("\n")[0]!.trim();
	const more = command.trim().includes("\n") ? " …" : "";
	const max = TITLE_MAX_CHARS - 8 - more.length;
	const shown = first.length > max ? `${first.slice(0, max - 1)}…` : first;
	return `Run \`${shown}\`${more}`;
}

/** The command for a one-line mention in a note: its first line, shortened. */
export function mention(command: string): string {
	const first = command.trim().split("\n")[0]!.trim();
	const shown = first.length > 80 ? `${first.slice(0, 79)}…` : first;
	return `\`${shown.replace(/`/g, "'")}\`${command.trim().includes("\n") ? " (and more lines)" : ""}`;
}

/** `path` with the home directory as `~`. */
export function tilde(path: string): string {
	const home = homedir();
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Where a command runs: `wanted` (absolute or `~/…`, else relative to the thread's directory),
 * else the thread's directory. A directory that does not exist falls back to home, with a note.
 */
export function commandCwd(wanted: string | undefined, threadCwd: string): { cwd: string; note?: string } {
	const raw = wanted?.trim() ? expandHome(wanted.trim()) : threadCwd;
	const path = isAbsolute(raw) ? resolve(raw) : resolve(threadCwd, raw);
	if (isDir(path)) return { cwd: path };
	return { cwd: homedir(), note: `${tilde(path)} does not exist; it runs in ~ instead` };
}

/**
 * A transcript (what `script` recorded) as plain text: escape sequences and control characters
 * removed, carriage-return overwrites applied, blank runs collapsed.
 */
export function plainOutput(raw: string): string {
	const text = raw
		// OSC (titles, links) up to BEL or ST; then CSI; then other escapes; `script`'s ^D marker.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what it removes
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: as above
		.replace(/\u001b\[[0-9;?<>=!]*[ -/]*[@-~]/g, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: as above
		.replace(/\u001b[()][0-9A-Za-z]/g, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: as above
		.replace(/\u001b[@-_]/g, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: as above
		.replace(/\^D\u0008+/g, "")
		.replace(/\r\n/g, "\n");
	const lines = text.split("\n").map((line) => {
		// A bare \r rewinds the line (progress bars): keep what was written last.
		let out = "";
		for (const part of line.split("\r")) out = part + out.slice(part.length);
		// Backspace erases one character.
		let kept = "";
		for (const ch of out) {
			if (ch === "\b") kept = kept.slice(0, -1);
			else kept += ch;
		}
		// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
		return kept.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trimEnd();
	});
	return lines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** The last `COMMAND_TAIL_LINES` lines of `text`, at most `COMMAND_TAIL_CHARS` characters. */
export function outputTail(text: string): string {
	let lines = text.split("\n");
	if (lines.length > COMMAND_TAIL_LINES) lines = lines.slice(-COMMAND_TAIL_LINES);
	let tail = lines.join("\n");
	if (tail.length > COMMAND_TAIL_CHARS) tail = `…${tail.slice(-(COMMAND_TAIL_CHARS - 1))}`;
	return tail;
}

/** The end of a file, as text (at most `TRANSCRIPT_READ_BYTES`); empty when it cannot be read. */
export function readEnd(path: string): string {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const size = statSync(path).size;
		const length = Math.min(size, TRANSCRIPT_READ_BYTES);
		const buf = Buffer.alloc(length);
		readSync(fd, buf, 0, length, size - length);
		return buf.toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** The note to the proposer when the run ended. */
export function ranMessage(item: Pick<DigestItem, "id">, command: CommandProposal): string {
	const run = command.run!;
	const where = run.inline ? `the Helm app, in ${tilde(run.cwd)}` : tilde(run.cwd);
	if (run.lost) {
		return [
			`[helm] The user ran your proposed command ${mention(command.command)} (item \`${item.id}\`) in ${where}, but helmd lost track of the run: there is no exit status. Check its effect before relying on it.`,
		].join("\n");
	}
	const lines = [
		`[helm] The user ran your proposed command ${mention(command.command)} (item \`${item.id}\`) in ${where}: exit ${run.exitCode}${exitHint(run.exitCode, run.inline === true)}.`,
	];
	if (!command.shareOutput) lines.push("", "Its output was not shared.");
	else if (run.outputTail)
		lines.push("", "Last lines of its output:", "", "```", run.outputTail.replace(/```/g, "'''"), "```");
	else lines.push("", "It printed nothing.");
	lines.push("", "The item is resolved; you do not need to resolve it.");
	return lines.join("\n");
}

function exitHint(code: number | undefined, inline: boolean): string {
	if (code === 129) return inline ? " (the Helm app quit while it ran)" : " (the terminal window was closed)";
	if (code === 130) return " (interrupted with Ctrl-C)";
	if (code === 143) return " (terminated)";
	return "";
}

/** The note to the proposer when the user declined. */
export function declinedMessage(item: Pick<DigestItem, "id">, command: CommandProposal, text?: string): string {
	const lines = [
		`[helm] The user declined your proposed command ${mention(command.command)} (item \`${item.id}\`); it did not run.`,
	];
	if (command.run && command.run.exitCode === undefined) {
		lines[0] = `[helm] The user dismissed your proposed command ${mention(command.command)} (item \`${item.id}\`) while it was running; its result is unknown.`;
	}
	if (text?.trim())
		lines.push(
			"",
			"They wrote:",
			"",
			...text
				.trim()
				.split("\n")
				.map((l) => `> ${l}`),
		);
	lines.push("", "The item is dropped. Do not propose it again unless the user asks.");
	return lines.join("\n");
}

interface Watch {
	agentId: string;
	itemId: string;
	resultDir: string;
	/** When the process in `pid` was first seen gone with no `exit` (ms since the epoch). */
	goneSince?: number;
}

/**
 * Whether the process a runner wrote to `resultDir/pid` is gone. `false` when there is no such
 * file (an older runner) or it is still alive (EPERM: alive, owned by someone else).
 */
export function pidGone(resultDir: string): boolean {
	let pid: number;
	try {
		pid = Number.parseInt(readFileSync(join(resultDir, "pid"), "utf8").trim(), 10);
	} catch {
		return false;
	}
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export function registerCommandHandlers(ctx: DaemonContext, parts: CommandParts): () => void {
	const { digests, notify } = parts;
	const store = ctx.store;
	const reg = ctx.handlers;
	const resultRoot = join(ctx.paths.runDir, "commands");
	const watches = new Map<string, Watch>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let disposed = false;

	const agentOrThrow = (id: string): Agent => {
		const agent = store.getAgent(id);
		if (!agent) throw notFound(`agent ${id}`);
		return agent;
	};

	/** The proposing thread: an agent's own; for cli, the named one or the agent's. */
	const proposer = (h: HandlerContext, threadId: string | undefined): Thread => {
		const { role } = h.conn;
		let id = threadId;
		if (role === "agent" || role === "thread") {
			if (threadId !== undefined && threadId !== h.conn.threadId)
				throw forbidden(`a ${role} may only propose as its own thread`);
			id = h.conn.threadId;
		}
		if (!id) throw invalidParams("threadId is required");
		const thread = store.getThread(id);
		if (!thread) throw notFound(`thread ${id}`);
		return thread;
	};

	/** A proposed command's item, found by id (in the named agent, or any active one). */
	const commandItem = (agentId: string | undefined, itemId: unknown): { agent: Agent; item: DigestItem } => {
		if (typeof itemId !== "string" || !itemId) throw invalidParams("itemId is required");
		const agents = agentId ? [agentOrThrow(agentId)] : store.listAgents();
		for (const agent of agents) {
			const item = store.getDigest(agent.id).needsYou.find((i) => i.id === itemId);
			if (item) {
				if (!item.command) throw invalidParams(`item ${itemId} is not a proposed command`);
				return { agent, item };
			}
		}
		throw notFound(`open needs-you item ${itemId}`);
	};

	const publish = (
		agentId: string,
		item: DigestItem,
		phase: "proposed" | "started" | "ended" | "declined" | "cancelled",
	) => {
		const command = item.command!;
		ctx.publish({ type: "command.changed", agentId, threadId: command.proposedBy, itemId: item.id, phase, command });
	};

	/** Tell the proposer; when it cannot take the note (archived), its agent gets it. */
	const tell = async (agentId: string, command: CommandProposal, text: string, hold = false): Promise<void> => {
		const thread = store.getThread(command.proposedBy);
		const agent = store.getAgent(agentId);
		const targets = [thread, agent && store.getThread(agent.threadId)].filter(
			(t, i, all): t is Thread => t !== undefined && all.indexOf(t) === i,
		);
		for (const target of targets) {
			if (target.state === "archived") continue;
			try {
				await notify(target, text, { hold });
				return;
			} catch (error) {
				ctx.log.warn(`proposed command: could not tell ${target.id}: ${errorMessage(error)}`);
			}
		}
	};

	reg.register("command.propose", (params, h) => {
		const thread = proposer(h, params.threadId);
		const agent = agentOrThrow(thread.agentId);
		if (agent.state === "archived") throw invalidState(`agent ${agent.id} is archived`);
		if (typeof params.command !== "string" || !params.command.trim()) throw invalidParams("command is required");
		if (params.command.length > COMMAND_MAX_CHARS)
			throw invalidParams(`command is longer than ${COMMAND_MAX_CHARS} characters`);
		if (typeof params.why !== "string" || !params.why.trim()) throw invalidParams("why is required");
		if (params.why.length > COMMAND_WHY_MAX_CHARS)
			throw invalidParams(`why is longer than ${COMMAND_WHY_MAX_CHARS} characters`);
		if (params.cwd !== undefined && typeof params.cwd !== "string") throw invalidParams("cwd must be a string");
		if (params.title !== undefined && typeof params.title !== "string") throw invalidParams("title must be a string");
		const shell: CommandShell = params.shell ?? "zsh";
		if (!COMMAND_SHELLS.includes(shell)) throw invalidParams(`shell must be one of ${COMMAND_SHELLS.join(", ")}`);
		// The command is kept exactly as given (only a trailing newline is not significant).
		const text = params.command.replace(/\s+$/, "");
		const where = commandCwd(params.cwd, thread.cwd);
		const now = new Date().toISOString();
		const command: CommandProposal = {
			command: text,
			why: params.why.trim(),
			shell,
			cwd: where.cwd,
			shareOutput: params.shareOutput !== false,
			proposedBy: thread.id,
			proposedAt: now,
		};
		if (where.note) command.cwdNote = where.note;
		const item: DigestItem = {
			id: newDigestItemId(),
			text: commandTitle(text, params.title),
			askedAt: now,
			command,
		};
		if (thread.role === "thread") item.threadId = thread.id;
		const source = askedFrom(ctx, thread.id);
		if (source) item.source = source;
		const digest = digests.addCommandItem(agent.id, item);
		const stored = digest.needsYou.find((i) => i.id === item.id) ?? item;
		publish(agent.id, stored, "proposed");
		return { agentId: agent.id, item: stored, digest };
	});

	reg.register("command.run", (params, h) => {
		const { agent, item } = commandItem(params.agentId, params.itemId);
		const command = item.command!;
		if (params.command !== command.command)
			throw invalidParams("the command differs from the proposal; reload it and look again");
		if (command.run) throw invalidState(`item ${item.id} already ran or is running`);
		const where = isDir(command.cwd) ? command.cwd : homedir();
		mkdirSync(resultRoot, { recursive: true, mode: 0o700 });
		const resultDir = join(resultRoot, `${item.id}-${randomBytes(6).toString("hex")}`);
		mkdirSync(resultDir, { mode: 0o700 });
		const run: CommandProposal["run"] = { startedAt: new Date().toISOString(), cwd: where, resultDir };
		if (h.conn.clientName) run.by = h.conn.clientName;
		if (params.inline === true) run.inline = true;
		// The user may keep the output to themselves for this run (never turn sharing on).
		const shareOutput = command.shareOutput && params.shareOutput !== false;
		const changed = digests.updateItem(agent.id, item.id, (it) => ({
			...it,
			command: { ...it.command!, shareOutput, run },
		}));
		if (!changed) throw notFound(`open needs-you item ${item.id}`);
		publish(agent.id, changed.item, "started");
		watch({ agentId: agent.id, itemId: item.id, resultDir });
		return { agentId: agent.id, item: changed.item, command: changed.item.command! };
	});

	reg.register("command.cancel", (params) => {
		const { agent, item } = commandItem(params.agentId, params.itemId);
		const run = item.command!.run;
		if (!run || run.exitCode !== undefined) throw invalidState(`item ${item.id} is not starting`);
		unwatch(item.id);
		rmSync(run.resultDir, { recursive: true, force: true });
		const changed = digests.updateItem(agent.id, item.id, (it) => {
			const { run: _, ...rest } = it.command!;
			return { ...it, command: rest };
		});
		if (!changed) throw notFound(`open needs-you item ${item.id}`);
		if (params.error) ctx.log.warn(`proposed command ${item.id}: could not start: ${params.error}`);
		publish(agent.id, changed.item, "cancelled");
		return { agentId: agent.id, item: changed.item };
	});

	reg.register("command.decline", async (params, h) => {
		const { agent, item } = commandItem(params.agentId, params.itemId);
		if (params.text !== undefined && typeof params.text !== "string") throw invalidParams("text must be a string");
		const run = item.command!.run;
		if (run?.exitCode !== undefined) throw invalidState(`item ${item.id} already ran`);
		if (run) {
			unwatch(item.id);
			rmSync(run.resultDir, { recursive: true, force: true });
		}
		const declined: NonNullable<CommandProposal["declined"]> = { at: new Date().toISOString() };
		if (h.conn.clientName) declined.by = h.conn.clientName;
		if (params.text?.trim()) declined.text = params.text.trim();
		const last: DigestItem = { ...item, command: { ...item.command!, declined } };
		const digest = digests.closeItem(agent.id, item.id, true, last);
		if (!digest) throw notFound(`open needs-you item ${item.id}`);
		publish(agent.id, last, "declined");
		await tell(agent.id, last.command!, declinedMessage(item, last.command!, params.text), true);
		return { agentId: agent.id, command: last.command!, digest };
	});

	// ------------------------------------------------------------ result directories

	const watch = (w: Watch): void => {
		watches.set(w.itemId, w);
		if (!timer && !disposed) {
			timer = setInterval(() => void poll(), parts.pollMs ?? 1000);
			timer.unref?.();
		}
	};

	const unwatch = (itemId: string): void => {
		watches.delete(itemId);
		if (watches.size === 0 && timer) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	let polling = false;
	const poll = async (): Promise<void> => {
		if (polling) return;
		polling = true;
		try {
			for (const w of [...watches.values()]) {
				try {
					await check(w);
				} catch (error) {
					ctx.log.error(`proposed command ${w.itemId}: result check failed`, error);
				}
			}
		} finally {
			polling = false;
		}
	};

	/**
	 * One result directory: done when `exit` is there; lost when the directory is gone, or when the
	 * process in its `pid` file has been gone for `PID_GONE_MS` without writing `exit` (the app or
	 * the terminal crashed).
	 */
	const check = async (w: Watch): Promise<void> => {
		const exitFile = join(w.resultDir, "exit");
		let exitCode: number | undefined;
		let lost = false;
		if (existsSync(exitFile)) {
			const code = Number.parseInt(readFileSync(exitFile, "utf8").trim(), 10);
			exitCode = Number.isFinite(code) ? code : 1;
		} else if (!existsSync(w.resultDir)) {
			lost = true;
		} else if (pidGone(w.resultDir)) {
			w.goneSince ??= Date.now();
			if (Date.now() - w.goneSince < (parts.pidGoneMs ?? PID_GONE_MS)) return;
			// One last look: the runner may have written `exit` just now.
			if (existsSync(exitFile)) return;
			lost = true;
		} else {
			w.goneSince = undefined;
			return;
		}
		unwatch(w.itemId);
		const item = store.getDigest(w.agentId).needsYou.find((i) => i.id === w.itemId);
		const command = item?.command;
		if (!item || !command?.run || command.run.resultDir !== w.resultDir) {
			// The agent resolved it meanwhile, or it was declined: nothing to report into.
			rmSync(w.resultDir, { recursive: true, force: true });
			return;
		}
		const run = { ...command.run, endedAt: new Date().toISOString() };
		if (lost) run.lost = true;
		else run.exitCode = exitCode!;
		if (!lost && command.shareOutput) {
			const tail = outputTail(plainOutput(readEnd(join(w.resultDir, "output.log"))));
			if (tail) run.outputTail = tail;
		}
		rmSync(w.resultDir, { recursive: true, force: true });
		const last: DigestItem = { ...item, command: { ...command, run } };
		digests.closeItem(w.agentId, item.id, false, last);
		publish(w.agentId, last, "ended");
		// A failed or lost run goes at once; a clean exit may wait in the agent's wake window.
		await tell(w.agentId, last.command!, ranMessage(item, last.command!), !lost && exitCode === 0);
	};

	/** After a restart: follow the runs that were going when helmd stopped. */
	const recover = (): void => {
		for (const agent of store.listAgents()) {
			if (!actsHere(ctx, agent.id)) continue; // its runs are another machine's (shared home)
			for (const item of store.getDigest(agent.id).needsYou) {
				const run = item.command?.run;
				if (run && run.exitCode === undefined && !run.lost)
					watch({ agentId: agent.id, itemId: item.id, resultDir: run.resultDir });
			}
		}
	};
	const off = ctx.onEvent((event) => {
		if (event.type === "daemon.started") recover();
	});

	return () => {
		disposed = true;
		off();
		if (timer) clearInterval(timer);
		timer = undefined;
		watches.clear();
	};
}
