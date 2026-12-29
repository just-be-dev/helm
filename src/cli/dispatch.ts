/**
 * `helm` with no subcommand: open Orchestrator.
 *
 * Starts helmd if needed, then runs the real `pi` in Orchestrator's working directory
 * (`$HELM_HOME/dispatch`) with `HELM_ROLE=dispatch`, the Helm extension, the Orchestrator session
 * directory, and `--continue` (so there is always one Orchestrator thread: Pi continues the newest
 * session in that directory, or creates the first one).
 *
 * The Orchestrator model (`models.dispatch`) and thinking level (`models.dispatchThinking`, optional) are
 * passed only when the Orchestrator session is new or the config value changed since the launcher last
 * passed it (recorded in `$HELM_HOME/dispatch/launch.json`). Otherwise Pi restores the session's
 * own model and thinking level, so a `/model` or thinking change made in Orchestrator lasts.
 */

import { spawn } from "node:child_process";
import { ensureDaemon, extensionEntryPath } from "../client/index.ts";
import { ENV } from "../protocol/env.ts";
import { mapModelString, CLAUDE_ACCOUNT_PROVIDER, CLAUDE_PROVIDER } from "../protocol/provider-map.ts";
import { loadConfig, loadProviderMap, readPiModelsCache } from "../store/config.ts";
import {
	type DispatchLaunchState,
	hasDispatchSession,
	readDispatchLaunchState,
	writeDispatchLaunchState,
} from "../store/dispatch-session.ts";
import { ensureDir } from "../store/fs.ts";
import type { HelmPaths } from "../store/paths.ts";
import { claimDispatchFromHost } from "./commands.ts";
import { CliError, type CliIO, cliHome, cliPaths, connectCli } from "./io.ts";
import { findPi, PiNotFoundError, piEnv } from "./pi.ts";
import { profileProviderMap, requireClaudePlugin } from "../store/profiles.ts";

/** A program to run with the terminal. */
export interface ChildLaunch {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface DispatchLaunch extends ChildLaunch {
	/** What this launch sets, to record with `writeDispatchLaunchState` once it runs. */
	applied: DispatchLaunchState;
	/** config.json warnings, printed before Pi starts. */
	warnings?: string[];
}

export {
	type DispatchLaunchState,
	dispatchLaunchStatePath,
	hasDispatchSession,
	readDispatchLaunchState,
	writeDispatchLaunchState,
} from "../store/dispatch-session.ts";

/** The extension a Claude account login runs on, or a `CliError` that says it is missing. */
export function claudePlugin(io: CliIO): string {
	try {
		return requireClaudePlugin(io.env);
	} catch (error) {
		throw new CliError((error as Error).message);
	}
}

/** The command line that opens Orchestrator (exported for tests and `helm doctor`). Reads files; writes none. */
export function dispatchLaunch(io: CliIO, paths: HelmPaths, extraArgs: string[] = []): DispatchLaunch {
	const { config, warnings } = loadConfig(paths.config);
	const pi = findPi(io.env, config.pi.command);
	const fresh = !hasDispatchSession(paths);
	const last = readDispatchLaunchState(paths);
	// Main's Claude login and this machine's provider map (config.local.json) apply here too, like for
	// helmd's children.
	const map = profileProviderMap(paths, undefined, loadProviderMap(paths.configLocal), io.env);
	const model = mapModelString(config.models.dispatch, map, readPiModelsCache(paths.piModelsCache));
	const thinking = config.models.dispatchThinking;
	const args = ["--session-dir", paths.dispatchSessions, "--continue"];
	if (fresh || last.model !== model) args.push("--model", model);
	if (thinking && (fresh || last.thinking !== thinking)) args.push("--thinking", thinking);
	if (map.providers?.[CLAUDE_PROVIDER] === CLAUDE_ACCOUNT_PROVIDER) args.push("-e", claudePlugin(io));
	args.push("-e", extensionEntryPath(), ...config.pi.extraArgs, ...extraArgs);
	const applied: DispatchLaunchState = { model };
	const keptThinking = thinking ?? last.thinking;
	if (keptThinking) applied.thinking = keptThinking;
	// HELM_PI_BIN pins helmd's children to the same Pi, even if helmd is later started from
	// inside Orchestrator with a PATH that would find another `pi` first.
	const env = piEnv(io.env, { [ENV.role]: "dispatch", [ENV.home]: paths.home, [ENV.piBin]: pi.path });
	return { command: pi.path, args, cwd: paths.dispatchDir, env, applied, warnings };
}

/**
 * Run a child with the terminal, forwarding nothing: Ctrl+C belongs to the child. Resolves with its
 * exit code. With `forward`, those signals (e.g. SIGHUP, SIGTERM) are passed to the child instead of
 * ending this process, so the caller's cleanup runs after the child has exited.
 */
export function runInteractive(launch: ChildLaunch, forward: readonly NodeJS.Signals[] = []): Promise<number> {
	return new Promise((resolve, reject) => {
		const ignore = (): void => {};
		const signals = ["SIGINT", "SIGQUIT", "SIGTSTP"] as const;
		for (const signal of signals) process.on(signal, ignore);
		const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: "inherit" });
		const pass = (signal: NodeJS.Signals): void => {
			try {
				child.kill(signal);
			} catch {
				// already gone
			}
		};
		for (const signal of forward) process.on(signal, pass);
		const done = (): void => {
			for (const signal of signals) process.off(signal, ignore);
			for (const signal of forward) process.off(signal, pass);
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

export async function openDispatch(io: CliIO, extraArgs: string[]): Promise<number> {
	const paths = cliPaths(io);
	// HELM_HOME is private (0700): create it first, or the umask's 0755 would apply to it.
	ensureDir(paths.home, 0o700);
	ensureDir(paths.dispatchDir);
	ensureDir(paths.dispatchSessions);
	let launch: DispatchLaunch;
	try {
		launch = dispatchLaunch(io, paths, extraArgs);
	} catch (error) {
		if (error instanceof PiNotFoundError) throw new CliError(error.message);
		throw error;
	}
	// Shown before Pi takes the terminal: a typo in config.json is otherwise silent.
	for (const warning of launch.warnings ?? []) io.stderr(`helm: ${warning}\n`);
	try {
		await ensureDaemon({ home: cliHome(io), env: launch.env });
	} catch (error) {
		throw new CliError(`could not start helmd: ${(error as Error).message}`);
	}
	// WP10: the Helm app's Orchestrator (hosted by helmd) uses the same session file.
	const client = await connectCli(io, { ensure: false });
	try {
		await claimDispatchFromHost(client);
		// The Helm-wide MCP servers (config.json `pi.mcp`): a generated agent directory, made by helmd.
		// Added after helmd started, so helmd itself never inherits it.
		try {
			const { env } = await client.request("pi.env", {});
			launch.env = { ...launch.env, ...env };
		} catch {
			// an older helmd: Pi's own directory, as before
		}
	} finally {
		await client.close();
	}
	// Recorded before Pi runs: Pi applies --model/--thinking at startup and keeps them in the session.
	try {
		writeDispatchLaunchState(paths, launch.applied);
	} catch {
		// unrecorded: the next launch passes them again, as before
	}
	return runInteractive(launch);
}
