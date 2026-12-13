import { spawn } from "node:child_process";
/**
 * What every CLI command gets: the environment, output writers, and a client factory. Tests
 * pass their own to capture output.
 */

import { existsSync } from "node:fs";
import { connectHelm, type HelmClient } from "../client/index.ts";
import { socketAlive } from "../daemon/lock.ts";
import { helmVersion } from "../protocol/version.ts";
import { type HelmPaths, helmPaths, resolveHelmHome } from "../store/paths.ts";

export interface CliIO {
	env: NodeJS.ProcessEnv;
	stdout(text: string): void;
	stderr(text: string): void;
	/** Read all of stdin (for `helm send <agent> -`). */
	readStdin(): Promise<string>;
	/** Open a URL in the default browser (`open <url>`); tests record it instead. */
	openUrl?(url: string): void;
}

export function processIO(): CliIO {
	return {
		env: process.env,
		stdout: (text) => process.stdout.write(text),
		stderr: (text) => process.stderr.write(text),
		readStdin: async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
			return Buffer.concat(chunks).toString("utf8");
		},
		openUrl: (url) => {
			const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
			spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
		},
	};
}

export function cliHome(io: CliIO): string {
	return resolveHelmHome(io.env);
}

export function cliPaths(io: CliIO): HelmPaths {
	return helmPaths(cliHome(io), io.env);
}

/** Connect as `cli`. `ensure` starts helmd when it is not running (default true). */
export async function connectCli(io: CliIO, options: { ensure?: boolean } = {}): Promise<HelmClient> {
	const paths = cliPaths(io);
	// After `helm daemon stop`, a status or send must not quietly start helmd again (starting it
	// resumes interrupted work, which costs money); the user starts it on purpose.
	if ((options.ensure ?? true) && existsSync(paths.stopped) && !(await socketAlive(paths.socket))) {
		throw new CliError(
			"helmd is stopped (helm daemon stop). Start it with `helm daemon start` or `helm`; it resumes interrupted work.",
		);
	}
	return connectHelm({
		role: "cli",
		home: cliHome(io),
		env: io.env,
		ensure: options.ensure ?? true,
		client: { name: "helm-cli", version: helmVersion() },
	});
}

/** A user-facing failure: printed without a stack, exit code 1 (or `code`). */
export class CliError extends Error {
	readonly exitCode: number;
	constructor(message: string, exitCode = 1) {
		super(message);
		this.name = "CliError";
		this.exitCode = exitCode;
	}
}

export function printJson(io: CliIO, value: unknown): void {
	io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}
