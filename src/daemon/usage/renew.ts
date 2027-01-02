/**
 * Renews a subscription login whose access token is past its time, through Pi.
 *
 * A provider may replace the refresh token with every renewal, so two renewals at once, or one whose
 * answer is not saved, sign the user out. Pi has the one safe way (its lock on auth.json, and the
 * check again under it), and `pi-sub-anthropic`'s refresh exists only inside Pi. So helmd starts a Pi
 * that does nothing else (`src/extension/renew-login`), on the profile's own directory.
 *
 * It runs in its own process group and is never killed, so it finishes and saves when helmd stops.
 * Its output is dropped, as a provider's error may quote a token: the exit code says how it went.
 */

import { spawn } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { extensionEntryPath } from "../../client/ensure-daemon.ts";
import { ENV } from "../../protocol/env.ts";
import { CLAUDE_ACCOUNT_PROVIDER } from "../../protocol/provider-map.ts";
import { RENEW_EXIT } from "../../protocol/renew-login.ts";
import type { HelmPaths } from "../../store/paths.ts";
import { profileChildEnv, requireClaudePlugin } from "../../store/profiles.ts";

/** Longer than Pi waits for the lock (30 s) and the provider (30 s). After it helmd stops waiting; the Pi goes on. */
const WAIT_MS = 90_000;

export interface RenewOutcome {
	kind: "ok" | "refused" | "network" | "error";
	/** For the log; never holds a token. */
	detail: string;
}

/** Renew the login of `provider` on a profile. Never rejects. */
export type RenewLogin = (login: { profileId: string; provider: string }) => Promise<RenewOutcome>;

const OUTCOMES: Record<number, RenewOutcome> = {
	[RENEW_EXIT.ok]: { kind: "ok", detail: "renewed" },
	[RENEW_EXIT.refused]: { kind: "refused", detail: "the provider refused the login" },
	[RENEW_EXIT.network]: { kind: "network", detail: "could not reach the provider" },
	[RENEW_EXIT.busy]: { kind: "error", detail: "another process held auth.json for too long" },
	[RENEW_EXIT.unsaved]: { kind: "error", detail: "could not save to auth.json, the renewed login may be lost" },
	[RENEW_EXIT.readOnly]: { kind: "error", detail: "auth.json cannot be written, nothing was asked" },
};

/** `RenewLogin` with the user's Pi (`HELM_PI_BIN` or `pi`). */
export function piRenewer(paths: HelmPaths, env: NodeJS.ProcessEnv, waitMs = WAIT_MS): RenewLogin {
	return ({ profileId, provider }) =>
		new Promise((resolve) => {
			const failed = (detail: string): void => resolve({ kind: "error", detail });
			try {
				const entry = extensionEntryPath();
				const plugin = provider === CLAUDE_ACCOUNT_PROVIDER ? ["-e", requireClaudePlugin(env)] : [];
				const child = spawn(
					env[ENV.piBin] ?? "pi",
					// RPC with nothing on stdin: Pi can only run the extension and end.
					[
						...["--mode", "rpc", "--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-skills"],
						...["--no-prompt-templates", "--no-context-files", "--no-themes", ...plugin],
						...["-e", join(dirname(entry), "renew-login", basename(entry))],
					],
					{
						cwd: paths.runDir,
						env: { ...env, ...profileChildEnv(paths, profileId, env), [ENV.role]: "", [ENV.renewProvider]: provider },
						stdio: "ignore",
						detached: true,
					},
				);
				child.unref();
				const timer = setTimeout(() => failed("Pi did not finish in time"), waitMs);
				timer.unref();
				child.once("error", (error) => {
					clearTimeout(timer);
					failed(`could not start Pi: ${error.message}`);
				});
				child.once("exit", (code, signal) => {
					clearTimeout(timer);
					resolve(
						OUTCOMES[code ?? -1] ?? { kind: "error", detail: `Pi could not renew it (${signal ?? `exit ${code}`})` },
					);
				});
			} catch (error) {
				failed((error as Error).message);
			}
		});
}
