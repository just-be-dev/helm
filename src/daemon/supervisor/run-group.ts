/**
 * Runs a command in a process group of its own, so an abort or a timeout ends it with everything
 * it started: `git worktree add` checks files out in a child git, which outlives a killed parent.
 */

import { spawn } from "node:child_process";

/** How long a group gets after SIGTERM before SIGKILL. */
const KILL_AFTER_MS = 2000;
const STDERR_MAX = 64 * 1024;

export class RunError extends Error {
	readonly stderr: string;
	constructor(message: string, stderr: string) {
		super(message);
		this.name = "RunError";
		this.stderr = stderr;
	}
}

export interface RunGroupOptions {
	timeoutMs: number;
	cwd?: string | undefined;
	env?: NodeJS.ProcessEnv | undefined;
	signal?: AbortSignal | undefined;
}

/** Resolves on exit 0. Rejects with a `RunError` (its message is stderr) once the process is gone. */
export function runGroup(cmd: string, args: string[], options: RunGroupOptions): Promise<void> {
	const { signal, timeoutMs } = options;
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new RunError("cancelled", ""));
			return;
		}
		const child = spawn(cmd, args, {
			detached: true,
			stdio: ["ignore", "ignore", "pipe"],
			...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
			...(options.env !== undefined ? { env: options.env } : {}),
		});
		let stderr = "";
		let ended: string | undefined;
		let killTimer: NodeJS.Timeout | undefined;
		const kill = (sig: NodeJS.Signals) => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, sig);
			} catch {
				// the group is gone
			}
		};
		const end = (why: string) => {
			if (ended !== undefined) return;
			ended = why;
			kill("SIGTERM");
			killTimer = setTimeout(() => kill("SIGKILL"), KILL_AFTER_MS);
		};
		const onAbort = () => end("cancelled");
		const timer = setTimeout(() => end(`timed out after ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });
		const finish = (error?: RunError) => {
			clearTimeout(timer);
			clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve();
		};
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-STDERR_MAX);
		});
		child.on("error", (error) => finish(new RunError(error.message, "")));
		// `close`, not `exit`: it waits for the group's children, which share stderr.
		child.on("close", (code, sig) => {
			if (ended === undefined && code === 0) finish();
			else finish(new RunError(ended ?? (stderr.trim() || `exited with ${sig ?? code}`), stderr));
		});
	});
}
