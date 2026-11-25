#!/usr/bin/env node
/**
 * helmd entry point: `node src/daemon/main.ts [--foreground]`.
 *
 * Exit codes: 0 after a clean shutdown, 1 on a startup error, 3 when another helmd is running.
 *
 * A restart (`daemon.restart`, live reload) shuts down like a stop, then starts the successor
 * from the same entry file (so it runs the code now on disk) with the same Node, arguments and
 * environment, detached, writing to the same log, and exits. Clients reconnect to the socket.
 */

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DaemonAlreadyRunningError, startDaemon } from "./daemon.ts";
import { defaultPlugins } from "./plugins.ts";

export const EXIT_ALREADY_RUNNING = 3;

function startSuccessor(logPath: string, cwd: string): void {
	const entry = fileURLToPath(import.meta.url);
	const args = [...process.execArgv, entry, ...process.argv.slice(2)];
	const foreground = process.argv.includes("--foreground");
	const logFd = foreground ? undefined : openSync(logPath, "a");
	try {
		const child = spawn(process.execPath, args, {
			detached: !foreground,
			stdio: foreground ? "inherit" : ["ignore", logFd ?? "ignore", logFd ?? "ignore"],
			env: process.env,
			cwd,
		});
		child.unref();
	} finally {
		if (logFd !== undefined) closeSync(logFd);
	}
}

async function main(): Promise<void> {
	const foreground = process.argv.includes("--foreground");
	try {
		const daemon = await startDaemon({ plugins: defaultPlugins, foreground, handleSignals: true });
		await daemon.closed;
		if (daemon.restartRequested) {
			try {
				startSuccessor(daemon.paths.log, daemon.paths.home);
			} catch (error) {
				// Clients start helmd themselves when it does not come back (no stopped marker).
				process.stderr.write(`helmd could not start its successor: ${(error as Error).message}\n`);
			}
		}
		process.exit(0);
	} catch (error) {
		if (error instanceof DaemonAlreadyRunningError) {
			process.stderr.write(`${error.message}\n`);
			process.exit(EXIT_ALREADY_RUNNING);
		}
		process.stderr.write(`helmd failed to start: ${(error as Error).stack ?? String(error)}\n`);
		process.exit(1);
	}
}

void main();
