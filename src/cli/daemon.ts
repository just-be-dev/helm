/**
 * `helm daemon start|stop|status|logs`.
 */

import { closeSync, openSync, readSync, statSync, watchFile, unwatchFile } from "node:fs";
import { ensureDaemon } from "../client/index.ts";
import { processAlive, readPid, socketAlive } from "../daemon/lock.ts";
import { ENV } from "../protocol/env.ts";
import { loadConfig } from "../store/config.ts";
import { readText } from "../store/fs.ts";
import { CliError, type CliIO, cliHome, cliPaths, connectCli, printJson } from "./io.ts";
import { findPi } from "./pi.ts";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function daemonStart(io: CliIO, opts: { json: boolean }): Promise<number> {
	const paths = cliPaths(io);
	// Pin helmd's children to the real pi, as the bridge launcher does.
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
