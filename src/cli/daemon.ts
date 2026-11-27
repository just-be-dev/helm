/**
 * `helm daemon start|stop|restart|status|logs`.
 */

import { closeSync, openSync, readSync, statSync, unwatchFile, watchFile } from "node:fs";
import { ensureDaemon } from "../client/index.ts";
import { processAlive, readPid, socketAlive } from "../daemon/lock.ts";
import { ENV } from "../protocol/env.ts";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import type { ResultOf, StatusResult } from "../protocol/methods.ts";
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
 * `helm daemon restart [--when-idle] [--cancel]`: restart helmd on the code now on disk. Without
 * `--when-idle`, running turns are interrupted (as with stop and start); with it, helmd restarts
 * itself once nothing has run for `dev.quietSeconds`, and this command returns at once.
 */
export async function daemonRestart(
	io: CliIO,
	opts: { json: boolean; whenIdle: boolean; cancel: boolean; timeoutSeconds: number },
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
		result = await client.request("daemon.restart", {
			...(opts.whenIdle ? { whenIdle: true } : {}),
			...(opts.cancel ? { cancel: true } : {}),
			reason: "helm daemon restart",
		});
	} catch (error) {
		if (!isMissingMethod(error)) throw error;
	} finally {
		await client.close();
	}
	if (!result) return legacyRestart(io, opts);
	if (opts.cancel) {
		if (opts.json) printJson(io, { cancelled: result.cancelled === true });
		else io.stdout(result.cancelled ? "cancelled the pending restart\n" : "no restart was pending\n");
		return 0;
	}
	if (result.pending) {
		if (opts.json) printJson(io, { restarting: false, pending: result.pending });
		else {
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
			if (d.pendingRestart) {
				const waiting = d.pendingRestart.waitingFor;
				io.stdout(
					`restart pending since ${d.pendingRestart.since}: ${d.pendingRestart.reason}${waiting.length > 0 ? `; waiting for ${waiting.join(", ")}` : ""}\n`,
				);
			}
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
