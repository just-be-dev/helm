/**
 * Find the process behind a localhost dev server: who listens on the port, and its working
 * directory (the project it serves). macOS and Linux use `lsof`; Linux reads `/proc/<pid>/cwd`
 * first. Best effort: any failure gives `{ port }` alone.
 */

import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import type { LocalServer } from "./match.ts";

export type RunCommand = (file: string, args: string[]) => Promise<string>;

const run: RunCommand = (file, args) =>
	new Promise((resolve, reject) => {
		execFile(file, args, { timeout: 3000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
			// lsof exits 1 when it found nothing but may still print; treat output as the answer.
			if (error && !stdout) reject(error);
			else resolve(stdout);
		});
	});

/** Parse `lsof -F` output into records keyed by field letter (`p` starts a process). */
export function parseLsofFields(output: string): Array<Record<string, string>> {
	const records: Array<Record<string, string>> = [];
	let current: Record<string, string> | undefined;
	for (const line of output.split("\n")) {
		if (line.length < 2) continue;
		const key = line[0]!;
		const value = line.slice(1);
		if (key === "p") {
			current = { p: value };
			records.push(current);
		} else if (current && !(key in current)) current[key] = value;
	}
	return records;
}

/** The listening process of a TCP port on this machine, with its cwd when readable. */
export async function findLocalServer(port: number, runCommand: RunCommand = run): Promise<LocalServer> {
	const server: LocalServer = { port };
	let listening: Array<Record<string, string>>;
	try {
		listening = parseLsofFields(await runCommand("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"]));
	} catch {
		return server;
	}
	const proc = listening.find((r) => /^\d+$/.test(r.p ?? ""));
	if (!proc) return server;
	server.pid = Number(proc.p);
	if (proc.c) server.command = proc.c;
	if (process.platform === "linux" && runCommand === run) {
		try {
			server.cwd = await readlink(`/proc/${server.pid}/cwd`);
			return server;
		} catch {
			// fall through to lsof
		}
	}
	try {
		const cwd = parseLsofFields(await runCommand("lsof", ["-a", "-p", String(server.pid), "-d", "cwd", "-Fn"]));
		const name = cwd[0]?.n;
		if (name) server.cwd = name;
	} catch {
		// no cwd: matching falls back to deployments
	}
	return server;
}
