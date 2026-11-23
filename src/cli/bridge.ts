/**
 * `helm` with no subcommand: open the bridge.
 *
 * Starts helmd if needed, then runs the real `pi` in the bridge's working directory
 * (`$HELM_HOME/bridge`) with `HELM_ROLE=bridge`, the Helm extension, the bridge session
 * directory, `--continue` (so there is always one bridge thread: Pi continues the newest session
 * in that directory, or creates the first one), and the bridge model from config.json.
 */

import { spawn } from "node:child_process";
import { ensureDaemon, extensionEntryPath } from "../client/index.ts";
import { ENV } from "../protocol/env.ts";
import { loadConfig } from "../store/config.ts";
import { ensureDir } from "../store/fs.ts";
import type { HelmPaths } from "../store/paths.ts";
import { CliError, type CliIO, cliHome, cliPaths } from "./io.ts";
import { findPi, PiNotFoundError, piEnv } from "./pi.ts";

export interface BridgeLaunch {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

/** The command line that opens the bridge (exported for tests and `helm doctor`). */
export function bridgeLaunch(io: CliIO, paths: HelmPaths, extraArgs: string[] = []): BridgeLaunch {
	const { config } = loadConfig(paths.config);
	const pi = findPi(io.env, config.pi.command);
	const args = [
		"--session-dir",
		paths.bridgeSessions,
		"--continue",
		"--model",
		config.models.bridge,
		"-e",
		extensionEntryPath(),
		...config.pi.extraArgs,
		...extraArgs,
	];
	// HELM_PI_BIN pins helmd's children to the same Pi, even if helmd is later started from
	// inside the bridge with a PATH that would find another `pi` first.
	const env = piEnv(io.env, { [ENV.role]: "bridge", [ENV.home]: paths.home, [ENV.piBin]: pi.path });
	return { command: pi.path, args, cwd: paths.bridgeDir, env };
}

/** Run a child with the terminal, forwarding nothing: Ctrl+C belongs to the child. Resolves with its exit code. */
export function runInteractive(launch: BridgeLaunch): Promise<number> {
	return new Promise((resolve, reject) => {
		const ignore = (): void => {};
		const signals = ["SIGINT", "SIGQUIT", "SIGTSTP"] as const;
		for (const signal of signals) process.on(signal, ignore);
		const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: "inherit" });
		const done = (): void => {
			for (const signal of signals) process.off(signal, ignore);
		};
		child.once("error", (error) => {
			done();
			reject(new CliError(`could not run ${launch.command}: ${error.message}`));
		});
		child.once("exit", (code, signal) => {
			done();
			resolve(code ?? (signal ? 128 + (signalNumber(signal) ?? 1) : 1));
		});
	});
}

function signalNumber(signal: string): number | undefined {
	const table: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
	return table[signal];
}

export async function openBridge(io: CliIO, extraArgs: string[]): Promise<number> {
	const paths = cliPaths(io);
	ensureDir(paths.bridgeDir);
	ensureDir(paths.bridgeSessions);
	let launch: BridgeLaunch;
	try {
		launch = bridgeLaunch(io, paths, extraArgs);
	} catch (error) {
		if (error instanceof PiNotFoundError) throw new CliError(error.message);
		throw error;
	}
	try {
		await ensureDaemon({ home: cliHome(io), env: launch.env });
	} catch (error) {
		throw new CliError(`could not start helmd: ${(error as Error).message}`);
	}
	return runInteractive(launch);
}
