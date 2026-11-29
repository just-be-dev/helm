/**
 * ensureDaemon(): make sure helmd is answering on the socket, starting it detached if not.
 *
 * helmd must run under real Node 24+, even when the caller is the extension inside Pi (a Bun
 * binary, where `process.execPath` is `pi`). The Node binary is `options.node`, else
 * `HELM_NODE`, else the current executable when it is Node, else `node` on PATH.
 */

import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { probeSocket, type SocketProbe, socketAlive } from "../daemon/lock.ts";
import { ENV } from "../protocol/env.ts";
import { ensureDir } from "../store/fs.ts";
import { helmPaths, resolveHelmHome } from "../store/paths.ts";

export interface EnsureDaemonOptions {
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** Node binary for helmd. */
	node?: string;
	/** How long to wait for the socket. Default 15 s. */
	timeoutMs?: number;
	/** Extra arguments to main.ts (tests). */
	args?: string[];
	/** How the socket is probed before deciding to start helmd (tests). Default `probeSocket`. */
	probe?: (socketPath: string, timeoutMs: number) => Promise<SocketProbe>;
}

export interface EnsureDaemonResult {
	started: boolean;
	socket: string;
	pid?: number;
}

/** Path of helmd's entry point next to this module (`.ts` from a checkout, `.js` from dist/). */
export function daemonEntryPath(): string {
	const ext = extname(fileURLToPath(import.meta.url)) || ".ts";
	return fileURLToPath(new URL(`../daemon/main${ext}`, import.meta.url));
}

/**
 * Path of the Helm extension entry (`src/extension/index.ts` or `dist/extension/index.js`).
 * helmd passes it to children with `-e`; the entry ignores a second load in the same process.
 */
export function extensionEntryPath(): string {
	const ext = extname(fileURLToPath(import.meta.url)) || ".ts";
	return fileURLToPath(new URL(`../extension/index${ext}`, import.meta.url));
}

export function resolveNodeBinary(options: { node?: string; env?: NodeJS.ProcessEnv } = {}): string {
	const env = options.env ?? process.env;
	if (options.node) return options.node;
	const fromEnv = env[ENV.node];
	if (fromEnv) return fromEnv;
	const isBun = typeof (process.versions as Record<string, string | undefined>).bun === "string";
	return isBun ? "node" : process.execPath;
}

function tail(path: string, bytes = 2000): string {
	try {
		const text = readFileSync(path, "utf8");
		return text.slice(-bytes).trim();
	} catch {
		return "";
	}
}

let inFlight: Promise<EnsureDaemonResult> | undefined;

export function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
	// Collapse concurrent calls in one process.
	inFlight ??= doEnsure(options).finally(() => {
		inFlight = undefined;
	});
	return inFlight;
}

async function doEnsure(options: EnsureDaemonOptions): Promise<EnsureDaemonResult> {
	const env = options.env ?? process.env;
	const home = options.home ?? resolveHelmHome(env);
	const paths = helmPaths(home, env);
	// Start helmd only when nothing listens (refused, or no socket file). A probe that times out
	// proves nothing: under load, or with a busy event loop here, a live helmd can miss the
	// deadline. Starting a second helmd then is how a test once leaked a real helmd into its temp
	// HELM_HOME, where it followed live reload and relaunched Helm.app pointed at itself.
	for (let attempt = 0; ; attempt++) {
		const probe = await (options.probe ?? probeSocket)(paths.socket, 1000 * (attempt + 1));
		if (probe === "alive") return { started: false, socket: paths.socket };
		if (probe === "dead") break;
		if (attempt >= 2) {
			throw new Error(
				`helmd's socket ${paths.socket} accepts no connection in time; not starting a second helmd. Log tail:\n${tail(paths.log)}`,
			);
		}
	}

	ensureDir(paths.runDir, 0o700);
	const node = resolveNodeBinary({ ...options, env });
	const logFd = openSync(paths.log, "a");
	let exit: { code: number | null; signal: string | null } | undefined;
	let spawnError: Error | undefined;
	let pid: number | undefined;
	try {
		const child = spawn(node, ["--disable-warning=ExperimentalWarning", daemonEntryPath(), ...(options.args ?? [])], {
			detached: true,
			stdio: ["ignore", logFd, logFd],
			env: { ...env, [ENV.home]: home },
			cwd: home,
		});
		pid = child.pid;
		child.once("exit", (code, signal) => {
			exit = { code, signal };
		});
		child.once("error", (error) => {
			spawnError = error;
		});
		child.unref();
	} finally {
		closeSync(logFd);
	}

	const deadline = Date.now() + (options.timeoutMs ?? 15_000);
	while (Date.now() < deadline) {
		if (await socketAlive(paths.socket, 500))
			return pid === undefined ? { started: true, socket: paths.socket } : { started: true, socket: paths.socket, pid };
		if (spawnError) throw new Error(`could not run "${node}" to start helmd: ${spawnError.message}. Set ${ENV.node}.`);
		// Exit code 3: another helmd won the race; keep waiting for its socket.
		if (exit && exit.code !== 3) {
			throw new Error(
				`helmd exited during startup (code=${exit.code} signal=${exit.signal}). Log tail:\n${tail(paths.log)}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`helmd did not open ${paths.socket} in time. Log tail:\n${tail(paths.log)}`);
}
