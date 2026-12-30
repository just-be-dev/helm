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
import { leaveMiseTask } from "../store/mise-env.ts";
import { DaemonAlreadyRunningError, startDaemon } from "./daemon.ts";
import { defaultPlugins } from "./plugins.ts";

export const EXIT_ALREADY_RUNNING = 3;
/**
 * Exit code for a requested restart when a service manager supervises helmd
 * (`HELM_SUPERVISOR=systemd`, set by the unit `helm daemon install-service` writes): helmd exits
 * with it instead of spawning a successor, and the manager (`Restart=on-failure`) starts it again.
 * A detached successor would be killed with the unit's control group.
 */
export const EXIT_RESTART = 75;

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
	// First: what helmd starts, its successor included, inherits this environment.
	leaveMiseTask();
	const foreground = process.argv.includes("--foreground");
	try {
		const daemon = await startDaemon({ plugins: defaultPlugins, foreground, handleSignals: true });
		await daemon.closed;
		if (daemon.restartRequested && process.env.HELM_SUPERVISOR === "systemd") process.exit(EXIT_RESTART);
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
