/**
 * Entry of the browser extension's native messaging host. Chrome runs the wrapper script
 * `helm browser install` wrote (`<HELM_HOME>/browser/native-host`), which runs this file with
 * Node. stdin/stdout carry Chrome's frames, so nothing else may be written to stdout.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { connectHelm } from "../client/index.ts";
import { socketAlive } from "../daemon/lock.ts";
import { helmVersion } from "../protocol/version.ts";
import { helmPaths, resolveHelmHome } from "../store/paths.ts";
import { serveNativeHost } from "./host.ts";
import { findLocalServer } from "./ports.ts";

const env = process.env;
const home = resolveHelmHome(env);
const paths = helmPaths(home, env);
const log = (line: string): void => {
	process.stderr.write(`helm-browser-host: ${line}\n`);
};

await serveNativeHost(process.stdin, process.stdout, {
	// Start helmd like the CLI does, unless the user stopped it on purpose (`helm daemon stop`).
	connect: async () =>
		connectHelm({
			role: "cli",
			home,
			env,
			ensure: !(existsSync(paths.stopped) && !(await socketAlive(paths.socket))),
			client: { name: "helm-browser", version: helmVersion() },
		}),
	findServer: (port) => findLocalServer(port),
	helmHome: home,
	worktreesDir: paths.worktreesDir,
	homeDir: homedir(),
	version: helmVersion(),
	log,
});
process.exit(0);
