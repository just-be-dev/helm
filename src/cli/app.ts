/**
 * `helm app`: open the Helm app. On macOS that is `Helm.app` in `~/Applications` or `/Applications`
 * (`mise run app:install` puts it there); a build that isn't installed shows made-up data only, so
 * it is never opened instead. Elsewhere it is this checkout's build, `blood/out/Helm`
 * (`mise run app:build`).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV } from "../protocol/env.ts";
import { CliError, type CliIO } from "./io.ts";

/** Where the app may be, in the order `helm app` tries them. */
export function appCandidates(
	env: NodeJS.ProcessEnv,
	platform = process.platform,
): { bundle: string[]; binary?: string } {
	const home = env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
	const bundle = platform === "darwin" ? [join(home, "Applications", "Helm.app"), "/Applications/Helm.app"] : [];
	const binary =
		platform === "darwin" ? undefined : fileURLToPath(new URL("../../blood/out/Helm", import.meta.url));
	return { bundle, ...(binary ? { binary } : {}) };
}

export async function appCommand(io: CliIO, platform = process.platform): Promise<number> {
	const { bundle, binary } = appCandidates(io.env, platform);
	// The app reads HELM_HOME and HELM_SOCKET; pass them on when they are set.
	const passed = [ENV.home, ENV.socket].filter((name) => io.env[name]);
	const installed = bundle.find((path) => existsSync(path));
	if (installed) {
		const args = [...passed.flatMap((name) => ["--env", `${name}=${io.env[name]}`]), installed];
		const code = await new Promise<number>((resolve) => {
			const child = spawn("open", args, { stdio: "inherit" });
			child.once("error", () => resolve(127));
			child.once("exit", (c) => resolve(c ?? 1));
		});
		if (code !== 0) throw new CliError(`could not open ${installed}`);
		io.stdout(`opened ${installed}\n`);
		return 0;
	}
	if (binary && existsSync(binary)) {
		const child = spawn(binary, [], { detached: true, stdio: "ignore", env: io.env });
		child.unref();
		io.stdout(`started ${binary}\n`);
		return 0;
	}
	throw new CliError(`the Helm app is not built yet: ${appBuildHint(platform)}`);
}

/** How to get the app on this platform (no `Helm.app` bundle outside macOS). */
export function appBuildHint(platform: NodeJS.Platform = process.platform): string {
	return platform === "darwin"
		? "`mise run app:install` in the Helm checkout builds it and installs ~/Applications/Helm.app"
		: "`mise run app:build` in the Helm checkout builds it (docs/guide.md \"The app\" says what that needs on Linux); without a window, use the CLI: helm agent, helm status, helm --help";
}
