/**
 * Environment variables: the contract between helmd (which starts Pi children), the `helm`
 * launcher (which starts the bridge), and the Helm extension (which reads them).
 */

import type { ExtensionRole } from "./model.ts";

export const ENV = {
	/** `bridge`, `captain`, or `crew`. Unset: the extension registers nothing. */
	role: "HELM_ROLE",
	/** State directory. Default `~/.helm`. */
	home: "HELM_HOME",
	/** Socket path override. Default `$HELM_HOME/run/helm.sock`. */
	socket: "HELM_SOCKET",
	/** Thread id of a captain or crew child. */
	threadId: "HELM_THREAD_ID",
	/** Captain id of a captain or crew child. */
	captainId: "HELM_CAPTAIN_ID",
	/** Per-thread secret helmd gives each child; sent in `hello`. */
	token: "HELM_TOKEN",
	/** Pi command helmd uses for children. Overrides `config.pi.command`. */
	piBin: "HELM_PI_BIN",
	/** Node binary used to start helmd when the caller is not itself Node (the extension runs inside Pi). */
	node: "HELM_NODE",
} as const;

export interface HelmEnv {
	role?: ExtensionRole;
	home?: string;
	socket?: string;
	threadId?: string;
	captainId?: string;
	token?: string;
}

export function parseExtensionRole(value: string | undefined): ExtensionRole | undefined {
	return value === "bridge" || value === "captain" || value === "crew" ? value : undefined;
}

/** Read the Helm variables from an environment (default `process.env`). Empty strings count as unset. */
export function readHelmEnv(env: NodeJS.ProcessEnv = process.env): HelmEnv {
	const get = (name: string): string | undefined => {
		const value = env[name];
		return value === undefined || value === "" ? undefined : value;
	};
	const result: HelmEnv = {};
	const role = parseExtensionRole(get(ENV.role));
	if (role) result.role = role;
	const home = get(ENV.home);
	if (home) result.home = home;
	const socket = get(ENV.socket);
	if (socket) result.socket = socket;
	const threadId = get(ENV.threadId);
	if (threadId) result.threadId = threadId;
	const captainId = get(ENV.captainId);
	if (captainId) result.captainId = captainId;
	const token = get(ENV.token);
	if (token) result.token = token;
	return result;
}
