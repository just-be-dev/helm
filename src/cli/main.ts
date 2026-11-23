#!/usr/bin/env node
/**
 * The `helm` command. `bin/helm` runs this file (from src/ in a checkout, dist/ when installed).
 *
 *   helm                         open the bridge (start helmd if needed, run pi as the bridge)
 *   helm -- <pi args>            open the bridge with extra pi arguments
 *   helm status [--all] [--json]
 *   helm digest [captain] [--json]
 *   helm send <captain> <message…|-> [--mode queue|steer|interrupt] [--wait [--timeout s]] [--json]
 *   helm captains [--all] [--json]
 *   helm threads [captain] [--state s,…] [--all] [--json]
 *   helm open <thread>
 *   helm daemon start|stop|status|logs [-n N] [-f] [--json]
 *   helm doctor [--json]
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HelmError } from "../protocol/errors.ts";
import { helmVersion } from "../protocol/version.ts";
import { openBridge } from "./bridge.ts";
import { captainsCommand, digestCommand, sendCommand, statusCommand, threadsCommand } from "./commands.ts";
import { daemonLogs, daemonStart, daemonStatus, daemonStop } from "./daemon.ts";
import { doctorCommand } from "./doctor.ts";
import { CliError, type CliIO, processIO } from "./io.ts";
import { openCommand } from "./open.ts";

export const USAGE = `helm: one thread for many agents, built on Pi.

Usage:
  helm                          open the bridge (starts helmd if needed)
  helm -- <pi args>             open the bridge with extra pi arguments
  helm status [--all]           daemon, counts, usage, and every captain's headline
  helm digest [captain]         the global digest, or one captain's
  helm send <captain> <text…>   send a message to a captain as the user ("-" reads stdin)
       [--mode queue|steer|interrupt] [--wait] [--timeout <seconds>]
  helm captains [--all]         list captains
  helm threads [captain]        list threads [--state idle,running,…] [--all]
  helm open <thread>            take over a thread's session in an interactive pi
  helm daemon start|stop|status|logs [-n <lines>] [-f] [--force]
  helm doctor                   check pi, node, helmd, models, and classifier credentials

Read commands take --json. Environment: HELM_HOME (default ~/.helm), HELM_PI_BIN, HELM_NODE.
`;

const OPTIONS = {
	json: { type: "boolean" },
	all: { type: "boolean" },
	help: { type: "boolean", short: "h" },
	version: { type: "boolean", short: "v" },
	mode: { type: "string" },
	wait: { type: "boolean" },
	timeout: { type: "string" },
	state: { type: "string" },
	lines: { type: "string", short: "n" },
	follow: { type: "boolean", short: "f" },
	force: { type: "boolean" },
} as const;

function positiveNumber(value: string | undefined, name: string, fallback: number): number {
	if (value === undefined) return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) throw new CliError(`${name} must be a positive number`);
	return n;
}

function expectArgs(rest: string[], max: number, usage: string): void {
	if (rest.length > max) throw new CliError(`too many arguments\nusage: ${usage}`);
}

function daemonCommand(
	io: CliIO,
	action: string | undefined,
	values: {
		timeout?: string | undefined;
		lines?: string | undefined;
		follow?: boolean | undefined;
		force?: boolean | undefined;
	},
	json: boolean,
): Promise<number> {
	if (action === "start") return daemonStart(io, { json });
	if (action === "stop")
		return daemonStop(io, {
			json,
			timeoutSeconds: positiveNumber(values.timeout, "--timeout", 30),
			force: values.force === true,
		});
	if (action === "status") return daemonStatus(io, { json });
	if (action === "logs") {
		return daemonLogs(io, { lines: positiveNumber(values.lines, "--lines", 50), follow: values.follow === true });
	}
	throw new CliError("usage: helm daemon start|stop|status|logs");
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
	// `helm -- <pi args>`: everything after -- goes to pi.
	const dashDash = argv.indexOf("--");
	if (dashDash === 0) return openBridge(io, argv.slice(1));

	let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
	try {
		parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
	} catch (error) {
		throw new CliError(`${(error as Error).message}\n\n${USAGE}`);
	}
	const { values, positionals } = parsed;
	const json = values.json === true;
	const all = values.all === true;
	if (values.version) {
		io.stdout(`${helmVersion()}\n`);
		return 0;
	}
	const [command, ...rest] = positionals;
	if (values.help || command === "help") {
		io.stdout(USAGE);
		return 0;
	}

	switch (command) {
		case undefined:
			return openBridge(io, []);
		case "status":
			expectArgs(rest, 0, "helm status [--all] [--json]");
			return statusCommand(io, { json, all });
		case "digest":
			expectArgs(rest, 1, "helm digest [captain] [--json]");
			return digestCommand(io, rest[0], { json });
		case "captains":
			expectArgs(rest, 0, "helm captains [--all] [--json]");
			return captainsCommand(io, { json, all });
		case "threads":
			expectArgs(rest, 1, "helm threads [captain] [--state s,…] [--all] [--json]");
			return threadsCommand(io, rest[0], { json, all, states: values.state });
		case "send": {
			const [ref, ...words] = rest;
			if (!ref || words.length === 0) throw new CliError("usage: helm send <captain> <message…|->");
			const text = words.length === 1 && words[0] === "-" ? await io.readStdin() : words.join(" ");
			return sendCommand(io, ref, text, {
				json,
				mode: values.mode,
				wait: values.wait === true,
				timeoutSeconds: positiveNumber(values.timeout, "--timeout", 600),
			});
		}
		case "open": {
			const [threadId] = rest;
			if (!threadId) throw new CliError("usage: helm open <thread>");
			expectArgs(rest, 1, "helm open <thread>");
			return openCommand(io, threadId);
		}
		case "daemon":
			expectArgs(rest, 1, "helm daemon start|stop|status|logs");
			return daemonCommand(io, rest[0], values, json);
		case "doctor":
			expectArgs(rest, 0, "helm doctor [--json]");
			return doctorCommand(io, { json });
		default:
			throw new CliError(`unknown command "${command}"\n\n${USAGE}`);
	}
}

/** Run with process I/O and exit with the command's code. */
export async function main(argv = process.argv.slice(2)): Promise<void> {
	const io = processIO();
	let code: number;
	try {
		code = await runCli(argv, io);
	} catch (error) {
		if (error instanceof CliError) {
			io.stderr(`helm: ${error.message}\n`);
			code = error.exitCode;
		} else if (error instanceof HelmError) {
			io.stderr(`helm: ${error.message}\n`);
			code = 1;
		} else {
			io.stderr(`helm: ${(error as Error).stack ?? String(error)}\n`);
			code = 1;
		}
	}
	process.exitCode = code;
	// Do not wait for stray handles (a reconnecting client, a log watcher): the command is done.
	setImmediate(() => process.exit(code));
}

function isEntryPoint(): boolean {
	const script = process.argv[1];
	if (!script) return false;
	try {
		return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint()) void main();
