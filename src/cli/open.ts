/**
 * `helm open <thread>`: hand a thread's session file to an interactive `pi`.
 *
 * helmd stops the thread's process and holds it (`thread.release`), so there are never two
 * writers to the session file; messages for it wait meanwhile. When the interactive Pi exits,
 * the thread goes back to helmd (`thread.reclaim`), which delivers what waited.
 *
 * The interactive Pi loads the Helm extension in the thread's role (WP7): helmd hands the CLI the
 * thread's token with the release, so an agent opened this way keeps its thread_* and digest tools
 * and its agent prompt, and a crew thread its report and ask_captain tools. Without a token
 * (an older helmd) it runs plain Pi.
 */

import { existsSync } from "node:fs";
import { extensionEntryPath } from "../client/index.ts";
import { ENV, LEGACY_ENV } from "../protocol/env.ts";
import { loadConfig } from "../store/config.ts";
import { runInteractive } from "./dispatch.ts";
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
			withToken: true,
		});
		const args = ["--session", released.sessionFile];
		// The agent's profile: the same credentials helmd's process used.
		const profileEnv = released.env ?? {};
		let env = piEnv(io.env, profileEnv);
		if (released.token) {
			args.push("-e", extensionEntryPath());
			env = piEnv(io.env, {
				...profileEnv,
				[ENV.role]: thread.role,
				[ENV.home]: paths.home,
				[ENV.threadId]: thread.id,
				[ENV.agentId]: thread.agentId,
				[LEGACY_ENV.agentId]: thread.agentId,
				[ENV.token]: released.token,
			});
		}
		io.stderr(`helm: ${thread.id} "${thread.name}" is held for this session; messages to it wait until you exit.\n`);
		let code = 1;
		try {
			// A closed terminal (SIGHUP) or a kill (SIGTERM) goes to Pi; we give the thread back once it
			// has exited. (If this process dies anyway, helmd takes the thread back when the session file
			// is free.)
			code = await runInteractive(
				{
					command: pi,
					args,
					cwd: existsSync(thread.cwd) ? thread.cwd : paths.home,
					env,
				},
				["SIGHUP", "SIGTERM"],
			);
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
