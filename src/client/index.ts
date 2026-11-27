import { existsSync } from "node:fs";
import { ENV, readHelmEnv } from "../protocol/env.ts";
import type { HelmRole } from "../protocol/model.ts";
import { helmPaths, resolveHelmHome } from "../store/paths.ts";
import { HelmClient, type HelmClientOptions } from "./client.ts";
import { ensureDaemon } from "./ensure-daemon.ts";

export { type ClientStatus, HelmClient, type HelmClientOptions, type Subscription } from "./client.ts";
export {
	daemonEntryPath,
	type EnsureDaemonOptions,
	type EnsureDaemonResult,
	ensureDaemon,
	extensionEntryPath,
	resolveNodeBinary,
} from "./ensure-daemon.ts";

export interface ConnectHelmOptions {
	role: HelmRole;
	/** Default from HELM_HOME. */
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** Start helmd if it is not running (and again before each reconnect). Default: true for dispatch and cli. */
	ensure?: boolean;
	client?: { name: string; version?: string };
	requestTimeoutMs?: number;
}

/**
 * Connect with the settings in the environment: socket from HELM_HOME / HELM_SOCKET, and for
 * captain and crew the thread id and token from HELM_THREAD_ID / HELM_TOKEN.
 */
export async function connectHelm(options: ConnectHelmOptions): Promise<HelmClient> {
	const env = options.env ?? process.env;
	const home = options.home ?? resolveHelmHome(env);
	const paths = helmPaths(home, env);
	const helmEnv = readHelmEnv(env);
	const ensure = options.ensure ?? (options.role === "dispatch" || options.role === "cli");
	if (ensure) await ensureDaemon({ home, env });
	const hello: HelmClientOptions["hello"] = {
		role: options.role,
		client: { pid: process.pid, ...(options.client ?? { name: "helm" }) },
	};
	if (options.role === "captain" || options.role === "crew") {
		if (!helmEnv.threadId || !helmEnv.token)
			throw new Error(`${ENV.threadId} and ${ENV.token} must be set for ${options.role}`);
		hello.threadId = helmEnv.threadId;
		hello.token = helmEnv.token;
	}
	const clientOptions: HelmClientOptions = { socketPath: paths.socket, hello };
	// Bring helmd back after a crash, but not after it was stopped on purpose (`helm daemon stop`):
	// then the client keeps retrying quietly and reconnects when the user starts helmd again.
	if (ensure)
		clientOptions.beforeReconnect = async () => {
			if (!existsSync(paths.stopped)) await ensureDaemon({ home, env });
		};
	if (options.requestTimeoutMs !== undefined) clientOptions.requestTimeoutMs = options.requestTimeoutMs;
	return HelmClient.connect(clientOptions);
}
