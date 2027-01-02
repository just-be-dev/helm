/**
 * Environment variables: the contract between helmd (which starts Pi children), the `helm`
 * launcher (which starts Orchestrator), and the Helm extension (which reads them).
 */

import * as Schema from "effect/Schema";
import { upgradeRole } from "./legacy.ts";
import { ExtensionRole, resolveRole } from "./model.ts";
import { MutableStruct } from "./schema.ts";

export const ENV = {
	/** `dispatch`, `agent`, or `thread`. Unset: the extension registers nothing. */
	role: "HELM_ROLE",
	/** State directory. Default `~/.helm`. */
	home: "HELM_HOME",
	/** Socket path override. Default `$HELM_HOME/run/helm.sock`. */
	socket: "HELM_SOCKET",
	/** Thread id of an agent or thread child. */
	threadId: "HELM_THREAD_ID",
	/** Agent id of an agent or thread child. */
	agentId: "HELM_AGENT_ID",
	/** Per-thread secret helmd gives each child; sent in `hello`. */
	token: "HELM_TOKEN",
	/** Pi command helmd uses for children. Overrides `config.pi.command`. */
	piBin: "HELM_PI_BIN",
	/** Node binary used to start helmd when the caller is not itself Node (the extension runs inside Pi). */
	node: "HELM_NODE",
	/** Pi's prompt-cache retention: "long" asks Anthropic for the 1-hour cache. Set by helmd per role (`pi.cacheRetention`). */
	cacheRetention: "PI_CACHE_RETENTION",
	/** "1" in the Orchestrator that helmd hosts for the Helm app (helmd restarts it; it does not `/reload` itself). */
	dispatchHosted: "HELM_DISPATCH_HOSTED",
	/** The provider whose login the Pi that helmd starts for it renews (`src/extension/renew-login`). */
	renewProvider: "HELM_RENEW_PROVIDER",
	/** What opens the Claude sign-in page (`src/extension/claude-login`). Default the system's; "" opens nothing. */
	loginOpener: "HELM_LOGIN_OPENER",
} as const;

/**
 * The names variables had before Orchestrator was renamed (it was "the bridge"), read when the new
 * name is unset: a Orchestrator an older helmd started has them, and keeps them across a `/reload`.
 */
export const LEGACY_ENV = {
	dispatchHosted: "HELM_BRIDGE_HOSTED",
	/**
	 * `HELM_AGENT_ID` before captains became agents. helmd sets both for one release, so a child
	 * running older extension code still finds its agent; readers prefer the new name.
	 */
	agentId: "HELM_CAPTAIN_ID",
} as const;

/** Whether this process is the Orchestrator helmd hosts for the Helm app (`HELM_DISPATCH_HOSTED`, or its legacy name). */
export function isHostedDispatch(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[ENV.dispatchHosted] || env[LEGACY_ENV.dispatchHosted];
	return value === "1";
}

/**
 * Git variables that point git at a particular repository, index, or object store (git's own
 * `local_repo_env` list). helmd may be started from an environment that has them (a git hook, a
 * shell with GIT_DIR exported); its git calls and its Pi children must not inherit them, or a
 * worktree command or a thread commit acts on that repository instead of the one in `cwd`.
 */
export const GIT_REPO_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_GRAFT_FILE",
	"GIT_SHALLOW_FILE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_REPLACE_REF_BASE",
	"GIT_PREFIX",
	"GIT_NAMESPACE",
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
] as const;

/** A copy of `env` without the variables in `GIT_REPO_ENV`. */
export function withoutGitRepoEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env };
	for (const name of GIT_REPO_ENV) delete out[name];
	return out;
}

/**
 * Config every git helmd runs carries (as `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`, like `-c`): no
 * auto-gc and no auto-maintenance. Otherwise a commit, fetch or merge in one of dozens of thread
 * worktrees (which share the main repository's object store) may start a detached
 * `git maintenance run --auto`, and many of those repacking one big store at once overload the machine.
 * helmd runs maintenance itself, once a day per repository, one repository at a time (`src/daemon/git-maintenance/`).
 */
export const HELM_GIT_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [
	["gc.auto", "0"],
	["maintenance.auto", "false"],
];

/**
 * The environment for a git helmd spawns: `env` without the repository variables
 * (`withoutGitRepoEnv`), with `HELM_GIT_CONFIG` set and terminal prompts off.
 */
export function helmGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out = withoutGitRepoEnv(env);
	for (const name of Object.keys(out)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) delete out[name];
	HELM_GIT_CONFIG.forEach(([key, value], i) => {
		out[`GIT_CONFIG_KEY_${i}`] = key;
		out[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	out.GIT_CONFIG_COUNT = String(HELM_GIT_CONFIG.length);
	out.GIT_TERMINAL_PROMPT = "0";
	return out;
}

export const HelmEnv = MutableStruct({
	role: Schema.optionalKey(ExtensionRole),
	home: Schema.optionalKey(Schema.String),
	socket: Schema.optionalKey(Schema.String),
	threadId: Schema.optionalKey(Schema.String),
	agentId: Schema.optionalKey(Schema.String),
	token: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "HelmEnv" });
export interface HelmEnv extends Schema.Schema.Type<typeof HelmEnv> {}

/**
 * `HELM_ROLE` as an extension role; the legacy `bridge` reads as `dispatch`, and `captain` and
 * `crew` (a child an older helmd started, still running across a reload) as `agent` and `thread`.
 */
export function parseExtensionRole(value: string | undefined): ExtensionRole | undefined {
	const role = resolveRole(value === undefined ? undefined : upgradeRole(value));
	return role === "dispatch" || role === "agent" || role === "thread" ? role : undefined;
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
	const agentId = get(ENV.agentId) ?? get(LEGACY_ENV.agentId);
	if (agentId) result.agentId = agentId;
	const token = get(ENV.token);
	if (token) result.token = token;
	return result;
}
