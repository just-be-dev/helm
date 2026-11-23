/**
 * `helm` with no subcommand: open the bridge.
 *
 * Starts helmd if needed, then runs the real `pi` in the bridge's working directory
 * (`$HELM_HOME/bridge`) with `HELM_ROLE=bridge`, the Helm extension, the bridge session
 * directory, and `--continue` (so there is always one bridge thread: Pi continues the newest
 * session in that directory, or creates the first one).
 *
 * The bridge model (`models.bridge`) and thinking level (`models.bridgeThinking`, optional) are
 * passed only when the bridge session is new or the config value changed since the launcher last
 * passed it (recorded in `$HELM_HOME/bridge/launch.json`). Otherwise Pi restores the session's
 * own model and thinking level, so a `/model` or thinking change made in the bridge lasts.
 */

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ensureDaemon, extensionEntryPath } from "../client/index.ts";
import { ENV } from "../protocol/env.ts";
import { loadConfig } from "../store/config.ts";
import { ensureDir, readJson, readText, writeJsonAtomic } from "../store/fs.ts";
import type { HelmPaths } from "../store/paths.ts";
import { CliError, type CliIO, cliHome, cliPaths } from "./io.ts";
import { findPi, PiNotFoundError, piEnv } from "./pi.ts";

/** A program to run with the terminal. */
export interface ChildLaunch {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface BridgeLaunch extends ChildLaunch {
	/** What this launch sets, to record with `writeBridgeLaunchState` once it runs. */
	applied: BridgeLaunchState;
}

/** The model and thinking level the launcher last passed to the bridge. */
export interface BridgeLaunchState {
	model?: string;
	thinking?: string;
}

/** Pi 1.5.2's `--thinking` levels. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function bridgeLaunchStatePath(paths: HelmPaths): string {
	return join(paths.bridgeDir, "launch.json");
}

export function readBridgeLaunchState(paths: HelmPaths): BridgeLaunchState {
	const raw = readJson<unknown>(bridgeLaunchStatePath(paths));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const r = raw as Record<string, unknown>;
	const state: BridgeLaunchState = {};
	if (typeof r.model === "string") state.model = r.model;
	if (typeof r.thinking === "string") state.thinking = r.thinking;
	return state;
}

export function writeBridgeLaunchState(paths: HelmPaths, state: BridgeLaunchState): void {
	ensureDir(paths.bridgeDir);
	writeJsonAtomic(bridgeLaunchStatePath(paths), state);
}

/**
 * `models.bridgeThinking` from config.json, read tolerantly here: the shared config parser
 * (`src/protocol/config.ts`) does not know this optional key and ignores it. Anything but a Pi
 * thinking level counts as unset.
 */
export function configuredBridgeThinking(configPath: string): string | undefined {
	const text = readText(configPath);
	if (!text) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		const models = (parsed as { models?: unknown } | null)?.models;
		const value = (models as { bridgeThinking?: unknown } | null | undefined)?.bridgeThinking;
		return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Whether the bridge session directory holds a session `--continue` would resume. */
export function hasBridgeSession(paths: HelmPaths): boolean {
	try {
		return readdirSync(paths.bridgeSessions).some((name) => name.endsWith(".jsonl"));
	} catch {
		return false;
	}
}

/** The command line that opens the bridge (exported for tests and `helm doctor`). Reads files; writes none. */
export function bridgeLaunch(io: CliIO, paths: HelmPaths, extraArgs: string[] = []): BridgeLaunch {
	const { config } = loadConfig(paths.config);
	const pi = findPi(io.env, config.pi.command);
	const fresh = !hasBridgeSession(paths);
	const last = readBridgeLaunchState(paths);
	const model = config.models.bridge;
	const thinking = configuredBridgeThinking(paths.config);
	const args = ["--session-dir", paths.bridgeSessions, "--continue"];
	if (fresh || last.model !== model) args.push("--model", model);
	if (thinking && (fresh || last.thinking !== thinking)) args.push("--thinking", thinking);
	args.push("-e", extensionEntryPath(), ...config.pi.extraArgs, ...extraArgs);
	const applied: BridgeLaunchState = { model };
	const keptThinking = thinking ?? last.thinking;
	if (keptThinking) applied.thinking = keptThinking;
	// HELM_PI_BIN pins helmd's children to the same Pi, even if helmd is later started from
	// inside the bridge with a PATH that would find another `pi` first.
	const env = piEnv(io.env, { [ENV.role]: "bridge", [ENV.home]: paths.home, [ENV.piBin]: pi.path });
	return { command: pi.path, args, cwd: paths.bridgeDir, env, applied };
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

export async function openBridge(io: CliIO, extraArgs: string[]): Promise<number> {
	const paths = cliPaths(io);
	// HELM_HOME is private (0700): create it first, or the umask's 0755 would apply to it.
	ensureDir(paths.home, 0o700);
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
	// Recorded before Pi runs: Pi applies --model/--thinking at startup and keeps them in the session.
	try {
		writeBridgeLaunchState(paths, launch.applied);
	} catch {
		// unrecorded: the next launch passes them again, as before
	}
	return runInteractive(launch);
}
