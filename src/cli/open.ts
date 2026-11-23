/**
 * `helm open <thread>`: hand a thread's session file to an interactive `pi`.
 *
 * helmd stops the thread's process and holds it (`thread.release`), so there are never two
 * writers to the session file; messages for it wait meanwhile. When the interactive Pi exits,
 * the thread goes back to helmd (`thread.reclaim`), which delivers what waited.
 *
 * The interactive Pi runs without the Helm role: captain and crew tools need a token only helmd
 * hands to its own children, so the user drives the session with plain Pi.
 */

import { existsSync } from "node:fs";
import { loadConfig } from "../store/config.ts";
import { runInteractive } from "./bridge.ts";
import { CliError, type CliIO, cliPaths, connectCli } from "./io.ts";
import { findPi, PiNotFoundError, piEnv } from "./pi.ts";

export async function openCommand(io: CliIO, threadId: string): Promise<number> {
	const paths = cliPaths(io);
	const { config } = loadConfig(paths.config);
	let pi: string;
	try {
		pi = findPi(io.env, config.pi.command).path;
	} catch (error) {
		if (error instanceof PiNotFoundError) throw new CliError(error.message);
		throw error;
	}

	const client = await connectCli(io);
	try {
		const { thread } = await client.request("thread.get", { threadId });
		const released = await client.request("thread.release", {
			threadId,
			heldBy: `helm open (pid ${process.pid})`,
		});
		io.stderr(`helm: ${thread.id} "${thread.name}" is held for this session; messages to it wait until you exit.\n`);
		let code = 1;
		try {
			code = await runInteractive({
				command: pi,
				args: ["--session", released.sessionFile],
				cwd: existsSync(thread.cwd) ? thread.cwd : paths.home,
				env: piEnv(io.env),
			});
		} finally {
			try {
				const reclaimed = await client.request("thread.reclaim", { threadId });
				const waiting = reclaimed.delivered ? `; delivering ${reclaimed.delivered} waiting message(s)` : "";
				io.stderr(`helm: ${threadId} is back with helmd${waiting}.\n`);
			} catch (error) {
				io.stderr(
					`helm: could not give ${threadId} back to helmd (${(error as Error).message}). Run \`helm open ${threadId}\` again and exit, or restart helmd.\n`,
				);
				code = code || 1;
			}
		}
		return code;
	} finally {
		await client.close();
	}
}
