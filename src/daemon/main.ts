#!/usr/bin/env node
/**
 * helmd entry point: `node src/daemon/main.ts [--foreground]`.
 *
 * Exit codes: 0 after a clean shutdown, 1 on a startup error, 3 when another helmd is running.
 */

import { DaemonAlreadyRunningError, startDaemon } from "./daemon.ts";
import { defaultPlugins } from "./plugins.ts";

export const EXIT_ALREADY_RUNNING = 3;

async function main(): Promise<void> {
	const foreground = process.argv.includes("--foreground");
	try {
		const daemon = await startDaemon({ plugins: defaultPlugins, foreground, handleSignals: true });
		await daemon.closed;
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
