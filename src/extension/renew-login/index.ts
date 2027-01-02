/**
 * Renews one subscription login whose access token is past its time, for helmd (`daemon/usage/renew.ts`).
 *
 * helmd starts a Pi with this file (and, for a Claude account, the `pi-sub-anthropic` plugin, which
 * brings that provider's refresh). It asks Pi for the provider's auth, as a model call would, and
 * ends Pi. Pi does the rest: under its lock on auth.json it reads the login again, renews it only if
 * it is still past its time, and saves before it releases the lock. No model is called.
 *
 * The outcome is the exit code alone: a provider's error can quote a token, so no text leaves here.
 * It is never loaded into an agent or thread.
 */

import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ENV } from "../../protocol/env.ts";
import { RENEW_EXIT, renewFailure } from "../../protocol/renew-login.ts";
import { piAgentDir } from "../../store/profiles.ts";

async function renew(ctx: ExtensionContext): Promise<number> {
	try {
		// A renewed login that cannot be saved is lost: do not start.
		accessSync(join(piAgentDir(process.env), "auth.json"), constants.R_OK | constants.W_OK);
	} catch {
		return RENEW_EXIT.readOnly;
	}
	try {
		const auth = await ctx.modelRegistry.getProviderAuth(process.env[ENV.renewProvider] ?? "");
		return auth ? RENEW_EXIT.ok : RENEW_EXIT.failed;
	} catch (error) {
		return renewFailure(error);
	}
}

export default function renewLogin(pi: ExtensionAPI): void {
	let code: number = RENEW_EXIT.failed;
	// Until Pi has its own handlers a signal would end it between the provider's answer and the save.
	for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, () => {});
	pi.on("session_start", async (_event, ctx) => {
		code = await renew(ctx);
		ctx.shutdown();
	});
	process.once("exit", () => {
		process.exitCode = code;
	});
}
