/**
 * Find the real `pi` binary for the launcher, `helm open`, and `helm doctor`.
 *
 * In a checkout of this repo, mise puts `node_modules/.bin` on PATH, and that directory holds
 * the `pi` of the `@earendil-works/pi-coding-agent` dev dependency (a JS file for type checks,
 * not the user's Pi). So the search skips every PATH entry inside `node_modules` and every
 * candidate that resolves into `node_modules`.
 *
 * Order: `HELM_PI_BIN`, then `pi.command` from config.json when it is not the default, then
 * `pi` on PATH.
 */

import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { ENV, LEGACY_ENV } from "../protocol/env.ts";

export interface FoundPi {
	path: string;
	source: "HELM_PI_BIN" | "config" | "PATH";
	/** PATH candidates that were skipped because they live in node_modules. */
	skipped: string[];
}

function isExecutable(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function inNodeModules(path: string): boolean {
	return path.split(sep).includes("node_modules");
}

function realpath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Search PATH for `name`, skipping node_modules. */
export function searchPath(name: string, env: NodeJS.ProcessEnv): { path?: string; skipped: string[] } {
	const skipped: string[] = [];
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (!isExecutable(candidate)) continue;
		if (inNodeModules(resolve(dir)) || inNodeModules(realpath(candidate))) {
			skipped.push(candidate);
			continue;
		}
		return { path: candidate, skipped };
	}
	return { skipped };
}

/** Resolve a command name or path to an executable, or undefined. */
function resolveCommand(command: string, env: NodeJS.ProcessEnv): { path?: string; skipped: string[] } {
	if (command.includes("/") || isAbsolute(command)) {
		const path = resolve(command);
		return isExecutable(path) ? { path, skipped: [] } : { skipped: [] };
	}
	return searchPath(command, env);
}

export class PiNotFoundError extends Error {
	constructor(detail: string) {
		super(`could not find the pi binary: ${detail}. Install Pi (https://pi.dev) or set ${ENV.piBin}.`);
		this.name = "PiNotFoundError";
	}
}

export function findPi(env: NodeJS.ProcessEnv, configCommand?: string): FoundPi {
	const fromEnv = env[ENV.piBin];
	if (fromEnv) {
		const found = resolveCommand(fromEnv, env);
		if (!found.path) throw new PiNotFoundError(`${ENV.piBin}=${fromEnv} is not an executable`);
		return { path: found.path, source: "HELM_PI_BIN", skipped: found.skipped };
	}
	if (configCommand && configCommand !== "pi") {
		const found = resolveCommand(configCommand, env);
		if (!found.path) throw new PiNotFoundError(`pi.command "${configCommand}" in config.json is not an executable`);
		return { path: found.path, source: "config", skipped: found.skipped };
	}
	const found = searchPath("pi", env);
	if (!found.path) {
		const note = found.skipped.length ? ` (skipped ${found.skipped.join(", ")}: inside node_modules)` : "";
		throw new PiNotFoundError(`no pi on PATH${note}`);
	}
	return { path: found.path, source: "PATH", skipped: found.skipped };
}

/** Run a command and collect its output (never throws; `code` is null when it could not run). */
export function run(
	command: string,
	args: string[],
	options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
	return new Promise((resolvePromise) => {
		execFile(
			command,
			args,
			{
				env: options.env ?? process.env,
				cwd: options.cwd,
				timeout: options.timeoutMs ?? 30_000,
				maxBuffer: 16 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				const out = { stdout: String(stdout), stderr: String(stderr) };
				if (!error) return resolvePromise({ code: 0, ...out });
				const code = typeof error.code === "number" ? error.code : null;
				resolvePromise({ code, ...out, error: error.message });
			},
		);
	});
}

/** `pi --version`, trimmed, or undefined. */
export async function piVersion(pi: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const result = await run(pi, ["--version"], { env, timeoutMs: 15_000 });
	return result.code === 0 ? result.stdout.trim() || result.stderr.trim() : undefined;
}

/**
 * The environment for a Pi process the CLI starts: the caller's, without the Helm variables
 * that identify a child (a stale HELM_TOKEN or HELM_ROLE must not leak into Orchestrator or into
 * `helm open`), plus `extra`.
 */
export function piEnv(env: NodeJS.ProcessEnv, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env };
	for (const name of [ENV.role, ENV.threadId, ENV.agentId, LEGACY_ENV.agentId, ENV.token]) delete out[name];
	return { ...out, ...extra };
}
