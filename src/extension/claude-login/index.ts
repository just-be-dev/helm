/**
 * The Claude account sign-in, run by `helm profile login <profile>` (and so by the app's "Sign in").
 *
 * `pi auth login` knows only Pi's built-in providers: it loads no extensions, so it calls
 * `pi-sub-anthropic` an unknown provider. That login exists only inside a running Pi, as `/login`.
 * This extension does the same without the typing: helmd starts Pi with the plugin and this file
 * (`profile.login`), it runs the login the plugin registered, stores the credential in the profile's
 * auth.json under Pi's own lock, and ends Pi. It is never loaded into an agent or thread.
 *
 * The old credentials in auth.json are left as they are.
 */

import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { updatePiAuth } from "../../daemon/settings/pi-auth.ts";
import { ENV } from "../../protocol/env.ts";
import { CLAUDE_ACCOUNT_PROVIDER } from "../../protocol/provider-map.ts";
import { piAgentDir } from "../../store/profiles.ts";

/** Open the sign-in page; the address is on screen too, for when this does nothing. */
function openBrowser(url: string): void {
	const command = process.env[ENV.loginOpener] ?? (process.platform === "darwin" ? "open" : "xdg-open");
	if (command === "") return;
	const child = spawn(command, [url], { stdio: "ignore", detached: true });
	child.once("error", () => {});
	child.unref();
}

async function login(ctx: ExtensionContext): Promise<void> {
	const oauth = ctx.modelRegistry.getRegisteredProviderConfig(CLAUDE_ACCOUNT_PROVIDER)?.oauth;
	if (!oauth) throw new Error(`the ${CLAUDE_ACCOUNT_PROVIDER} extension did not load`);
	// Closes the paste prompt when the browser answered first.
	const done = new AbortController();
	try {
		const credential = await oauth.login({
			signal: done.signal,
			onAuth: ({ url, instructions }) => {
				ctx.ui.notify(`Sign in to Claude in your browser. If it did not open:\n${url}`, "info");
				if (instructions) ctx.ui.notify(instructions, "info");
				openBrowser(url);
			},
			onDeviceCode: ({ userCode, verificationUri }) =>
				ctx.ui.notify(`Enter the code ${userCode} at ${verificationUri}`, "info"),
			onProgress: (message) => ctx.ui.notify(message, "info"),
			onPrompt: async ({ message, placeholder }) => {
				const answer = await ctx.ui.input(message, placeholder, { signal: done.signal });
				if (answer === undefined) throw new Error("sign-in cancelled");
				return answer;
			},
			onSelect: async ({ message, options }) => {
				const label = await ctx.ui.select(
					message,
					options.map((o) => o.label),
					{ signal: done.signal },
				);
				return options.find((o) => o.label === label)?.id;
			},
		});
		await updatePiAuth(join(piAgentDir(process.env), "auth.json"), (data) => ({
			data: { ...data, [CLAUDE_ACCOUNT_PROVIDER]: { ...credential, type: "oauth" } },
			result: undefined,
		}));
	} finally {
		done.abort();
	}
}

export default function claudeLogin(pi: ExtensionAPI): void {
	let failure: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		// Not awaited: Pi's screen starts after this handler, and the login asks on it.
		void login(ctx)
			.catch((error: unknown) => {
				failure = error instanceof Error ? error.message : String(error);
			})
			.finally(() => ctx.shutdown());
	});
	// Pi has given the terminal back by the time the process exits.
	process.once("exit", () => {
		if (failure === undefined) return;
		process.stderr.write(`helm: Claude sign-in failed: ${failure}\n`);
		process.exitCode = 1;
	});
}
