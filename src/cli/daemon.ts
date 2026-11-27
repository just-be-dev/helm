/**
 * `helm daemon start|stop|restart|status|logs`.
 */

import { closeSync, openSync, readSync, statSync, unwatchFile, watchFile } from "node:fs";
import { ensureDaemon } from "../client/index.ts";
import { processAlive, readPid, socketAlive } from "../daemon/lock.ts";
import { ENV } from "../protocol/env.ts";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import type { PendingRestart, ResultOf, StatusResult } from "../protocol/methods.ts";
import { loadConfig } from "../store/config.ts";
import { readText } from "../store/fs.ts";
import { CliError, type CliIO, cliHome, cliPaths, connectCli, printJson } from "./io.ts";
import { findPi } from "./pi.ts";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function daemonStart(io: CliIO, opts: { json: boolean }): Promise<number> {
	const paths = cliPaths(io);
	// Pin helmd's children to the real pi, as the Dispatch launcher does.
	const env = { ...io.env };
	if (!env[ENV.piBin]) {
		try {
			env[ENV.piBin] = findPi(io.env, loadConfig(paths.config).config.pi.command).path;
		} catch {
			// helmd reports a missing pi when it first starts a child
		}
	}
	const result = await ensureDaemon({ home: cliHome(io), env });
	const pid = result.pid ?? readPid(paths.pid);
	if (opts.json) printJson(io, { ...result, pid });
	else
		io.stdout(
			result.started ? `helmd started (pid ${pid ?? "?"})\n` : `helmd is already running (pid ${pid ?? "?"})\n`,
		);
	return 0;
}

export async function daemonStop(
	io: CliIO,
	opts: { json: boolean; timeoutSeconds: number; force?: boolean },
): Promise<number> {
	const paths = cliPaths(io);
	if (!(await socketAlive(paths.socket))) {
		if (opts.json) printJson(io, { stopped: false, running: false });
		else io.stdout("helmd is not running\n");
		return 0;
	}
	const pid = readPid(paths.pid);
	const client = await connectCli(io, { ensure: false });
	try {
		await client.request("shutdown", opts.force ? { force: true } : {});
	} finally {
		await client.close();
	}
	const deadline = Date.now() + opts.timeoutSeconds * 1000;
	while (Date.now() < deadline) {
		const socketUp = await socketAlive(paths.socket, 300);
		const alive = pid !== undefined && processAlive(pid);
		if (!socketUp && !alive) {
			if (opts.json) printJson(io, { stopped: true, pid });
			else io.stdout(`helmd stopped${pid ? ` (pid ${pid})` : ""}\n`);
			return 0;
		}
		await sleep(100);
	}
	throw new CliError(
		`helmd${pid ? ` (pid ${pid})` : ""} did not stop within ${opts.timeoutSeconds}s; see \`helm daemon logs\``,
	);
}

/** A helmd from before `daemon.restart`: the CLI restarts it with stop and start. */
function isMissingMethod(error: unknown): boolean {
	return (
		error instanceof HelmError && (error.code === ErrorCode.MethodNotFound || error.code === ErrorCode.NotImplemented)
	);
}

async function waitForSuccessor(
	io: CliIO,
	oldPid: number | undefined,
	timeoutSeconds: number,
): Promise<number | undefined> {
	const paths = cliPaths(io);
	const deadline = Date.now() + timeoutSeconds * 1000;
	while (Date.now() < deadline) {
		const pid = readPid(paths.pid);
		if (pid !== undefined && pid !== oldPid && processAlive(pid) && (await socketAlive(paths.socket, 300))) return pid;
		await sleep(150);
	}
	return undefined;
}

/**
 * When `--at` means: `+10m`, `+90s`, `+1h30m` (from now), `14:30` (the next time the clock shows
 * it), or an ISO 8601 time. Returns epoch ms; throws CliError on anything else.
 */
export function parseRestartAt(value: string, now: Date = new Date()): number {
	const text = value.trim();
	const relative = /^\+((?:\d+(?:\.\d+)?[smhd])+)$/i.exec(text);
	if (relative?.[1]) {
		const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
		let ms = 0;
		for (const part of relative[1].matchAll(/(\d+(?:\.\d+)?)([smhd])/gi))
			ms += Number(part[1]) * (units[(part[2] ?? "s").toLowerCase()] ?? 0);
		return now.getTime() + ms;
	}
	const clock = /^(\d{1,2}):(\d{2})$/.exec(text);
	if (clock) {
		const hours = Number(clock[1]);
		const minutes = Number(clock[2]);
		if (hours > 23 || minutes > 59) throw new CliError(`--at: no such time of day: ${value}`);
		const at = new Date(now);
		at.setHours(hours, minutes, 0, 0);
		if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
		return at.getTime();
	}
	const absolute = /^\d{4}-\d{2}-\d{2}/.test(text) ? Date.parse(text) : Number.NaN;
	if (Number.isFinite(absolute)) return absolute;
	throw new CliError(`--at takes +10m, +1h, 14:30 or an ISO 8601 time (got "${value}")`);
}

/** "in 3m" / "in 1h 5m" / "now" until `iso`. */
function untilText(iso: string | undefined, now = Date.now()): string {
	if (!iso) return "";
	const ms = Date.parse(iso) - now;
	if (!Number.isFinite(ms) || ms <= 0) return "now";
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return `in ${Math.max(1, Math.round(ms / 1000))}s`;
	if (minutes < 60) return `in ${minutes}m`;
	return `in ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

/** One line on a pending restart, for `helm daemon status` and `helm daemon restart`. */
export function describePendingRestart(p: PendingRestart, now = Date.now()): string {
	const waiting = p.waitingFor;
	const what = waiting.length > 0 ? `waiting for ${waiting.join(", ")}` : "nothing running";
	switch (p.phase) {
		case "scheduled":
			return `restart scheduled for ${p.at ?? "?"} (${untilText(p.at, now)}, ${p.mode === "idle" ? "when idle" : "draining"}): ${p.reason}`;
		case "draining":
			return `restart draining since ${p.since}: ${p.reason}; no new turns start; ${what}; running turns pause ${untilText(p.deadline, now)} (${p.deadline ?? "?"})`;
		case "pausing":
			return `restart pausing threads at their next tool boundary: ${p.reason}; ${what}`;
		default:
			return `restart pending since ${p.since}: ${p.reason}${waiting.length > 0 ? `; waiting for ${waiting.join(", ")}` : ""}`;
	}
}

/**
 * `helm daemon restart [--drain | --when-idle] [--at <time>] [--cancel]`: restart helmd on the code
 * now on disk. Plain: now, interrupting running turns (as with stop and start). `--when-idle`: once
 * nothing has run for `dev.quietSeconds`. `--drain`: no new turns start, running ones get
 * `daemon.restartGraceMinutes`, then pause and resume after the restart. `--at` schedules either
 * (draining unless `--when-idle`). The waiting kinds return at once.
 */
export async function daemonRestart(
	io: CliIO,
	opts: { json: boolean; whenIdle: boolean; cancel: boolean; timeoutSeconds: number; drain?: boolean; at?: number },
): Promise<number> {
	const paths = cliPaths(io);
	if (!(await socketAlive(paths.socket))) {
		if (opts.cancel) {
			if (opts.json) printJson(io, { cancelled: false, running: false });
			else io.stdout("helmd is not running\n");
			return 0;
		}
		return daemonStart(io, { json: opts.json });
	}
	const oldPid = readPid(paths.pid);
	const client = await connectCli(io, { ensure: false });
	let result: ResultOf<"daemon.restart"> | undefined;
	try {
		// `whenIdle` goes along with `drain`: a helmd from before drain ignores `drain` and `at` and
		// would otherwise restart at once; this way it restarts when idle (and `at` is cancelled below).
		const drain = opts.drain === true || (opts.at !== undefined && !opts.whenIdle);
		result = await client.request("daemon.restart", {
			...(drain ? { drain: true } : {}),
			...(opts.whenIdle || drain ? { whenIdle: true } : {}),
			...(opts.at !== undefined ? { at: new Date(opts.at).toISOString() } : {}),
			...(opts.cancel ? { cancel: true } : {}),
			reason: "helm daemon restart",
		});
	} catch (error) {
		if (!isMissingMethod(error)) throw error;
	} finally {
		await client.close();
	}
	if (!result) {
		if (opts.drain || opts.at !== undefined)
			throw new CliError("this helmd has no draining or scheduled restart; use --when-idle (or restart it once first)");
		return legacyRestart(io, opts);
	}
	if (opts.cancel) {
		if (opts.json) printJson(io, { cancelled: result.cancelled === true });
		else io.stdout(result.cancelled ? "cancelled the pending restart\n" : "no restart was pending\n");
		return 0;
	}
	if (result.pending) {
		if (!result.pending.phase && opts.at !== undefined) {
			// A helmd from before drain took the request as a when-idle restart now: take it back.
			const again = await connectCli(io, { ensure: false });
			try {
				await again.request("daemon.restart", { cancel: true });
			} finally {
				await again.close();
			}
			throw new CliError(
				"this helmd cannot schedule a restart (it predates --at); nothing is pending. Restart it once with --when-idle first.",
			);
		} else if (opts.json) printJson(io, { restarting: false, pending: result.pending });
		else if (!result.pending.phase && opts.drain) {
			// A helmd from before drain took the request as a plain when-idle restart.
			io.stdout(
				"this helmd has no draining restart; it restarts once idle instead (helm daemon status shows it; --cancel cancels)\n",
			);
		} else if (result.pending.phase && result.pending.phase !== "waiting") {
			io.stdout(`${describePendingRestart(result.pending)}\n(helm daemon status shows it; --cancel cancels)\n`);
		} else {
			const waiting = result.pending.waitingFor;
			io.stdout(
				waiting.length > 0
					? `helmd restarts once idle; waiting for ${waiting.join(", ")} (helm daemon status shows it; --cancel cancels)\n`
					: "helmd restarts once it has been idle for a moment\n",
			);
		}
		return 0;
	}
	const pid = await waitForSuccessor(io, oldPid, opts.timeoutSeconds);
	if (pid === undefined) {
		throw new CliError(`helmd did not come back within ${opts.timeoutSeconds}s; see \`helm daemon logs\``);
	}
	if (opts.json) printJson(io, { restarted: true, oldPid, pid });
	else io.stdout(`helmd restarted (pid ${oldPid ?? "?"} → ${pid})\n`);
	return 0;
}

/** Restart a helmd that has no `daemon.restart`: wait for idle if asked, then stop and start. */
async function legacyRestart(
	io: CliIO,
	opts: { json: boolean; whenIdle: boolean; timeoutSeconds: number },
): Promise<number> {
	if (opts.whenIdle) {
		const quietMs = loadConfig(cliPaths(io).config).config.dev.quietSeconds * 1000;
		if (!opts.json) io.stdout("this helmd has no restart method; waiting here until no thread runs…\n");
		let quietSince: number | undefined;
		let last = "";
		for (;;) {
			const client = await connectCli(io, { ensure: false });
			let status: StatusResult;
			try {
				status = await client.request("status", {});
			} finally {
				await client.close();
			}
			const busy = status.counts.running + status.counts.waiting;
			const line = busy > 0 ? `${status.counts.running} running, ${status.counts.waiting} waiting` : "";
			if (line && line !== last && !opts.json) io.stdout(`  ${line}\n`);
			last = line;
			if (busy > 0) quietSince = undefined;
			else {
				quietSince ??= Date.now();
				if (Date.now() - quietSince >= quietMs) break;
			}
			await sleep(1000);
		}
	}
	await daemonStop(io, { json: false, timeoutSeconds: opts.timeoutSeconds });
	return daemonStart(io, { json: opts.json });
}

export async function daemonStatus(io: CliIO, opts: { json: boolean }): Promise<number> {
	const paths = cliPaths(io);
	const running = await socketAlive(paths.socket);
	const pid = readPid(paths.pid);
	if (!running) {
		if (opts.json) printJson(io, { running: false, socket: paths.socket, pid: pid && processAlive(pid) ? pid : null });
		else io.stdout(`helmd is not running (socket ${paths.socket})\n`);
		return 3;
	}
	const client = await connectCli(io, { ensure: false });
	try {
		const status = await client.request("status", {});
		if (opts.json) printJson(io, { running: true, ...status.daemon, counts: status.counts });
		else {
			const d = status.daemon;
			io.stdout(
				`helmd ${d.version} is running (pid ${d.pid}, up ${d.uptimeSeconds}s)\nsocket: ${d.socket}\nhome:   ${d.home}\nlog:    ${paths.log}\n`,
			);
			if (d.liveReload)
				io.stdout(
					`reload: following ${d.liveReload.branch} in ${d.liveReload.checkout}${d.liveReload.commit ? ` (at ${d.liveReload.commit.slice(0, 8)})` : ""}\n`,
				);
			if (d.pendingRestart) io.stdout(`${describePendingRestart(d.pendingRestart)}\n`);
		}
		return 0;
	} finally {
		await client.close();
	}
}

function tailLines(text: string, lines: number): string {
	const all = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
	return all.slice(-lines).join("\n");
}

export async function daemonLogs(io: CliIO, opts: { lines: number; follow: boolean }): Promise<number> {
	const paths = cliPaths(io);
	const text = readText(paths.log);
	if (text === undefined && !opts.follow) {
		io.stdout(`no log yet (${paths.log})\n`);
		return 0;
	}
	if (text) io.stdout(`${tailLines(text, opts.lines)}\n`);
	if (!opts.follow) return 0;

	let offset = text ? Buffer.byteLength(text) : 0;
	const readNew = (): void => {
		let size: number;
		try {
			size = statSync(paths.log).size;
		} catch {
			return;
		}
		if (size < offset) offset = 0; // truncated or replaced
		if (size === offset) return;
		const fd = openSync(paths.log, "r");
		try {
			const buffer = Buffer.alloc(size - offset);
			readSync(fd, buffer, 0, buffer.length, offset);
			offset = size;
			io.stdout(buffer.toString("utf8"));
		} finally {
			closeSync(fd);
		}
	};
	await new Promise<void>((resolve) => {
		watchFile(paths.log, { interval: 250 }, readNew);
		const stop = (): void => {
			unwatchFile(paths.log, readNew);
			process.off("SIGINT", stop);
			resolve();
		};
		process.once("SIGINT", stop);
	});
	return 0;
}
