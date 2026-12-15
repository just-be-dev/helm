/**
 * `SecretsProvider`: one backend that resolves references of its scheme (portable agents §4.2).
 * Built in: `env://NAME` (helmd's environment) and `file://path` (dev/test; `~` expands to the
 * home directory). 1Password (`op://`) plugs in through the same interface (`op.ts`, P0-6).
 *
 * Runtime: Node built-ins and effect only. Values are returned to the registry and never logged.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type {
	ProviderStatus,
	SecretListing,
	SecretsProviderConfig,
	SecretUnavailableReason,
} from "../../protocol/secrets.ts";
import { formatSecretRef, type SecretRef } from "./ref.ts";

export type { ProviderStatus, SecretListing } from "../../protocol/secrets.ts";
export type { SecretRef } from "./ref.ts";

export interface SecretsProvider {
	/** The provider id, which is also its reference scheme: "op", "env", "file". */
	readonly id: string;
	status(): Promise<ProviderStatus>;
	/** Resolve a reference of this provider's scheme. Throws `secretUnavailable(...)` with a fixable reason. */
	get(ref: SecretRef): Promise<string>;
	/** References and names only, never values. */
	list(scope?: string): Promise<SecretListing[]>;
	/** Optional: store a value. */
	put?(ref: SecretRef, value: string): Promise<void>;
	/** Optional: drop cached values (on handover release). */
	clearCache?(): void;
}

/** Builds a provider from its `config.local.json` entry. */
export type SecretsProviderFactory = (config: SecretsProviderConfig, deps: ProviderDeps) => SecretsProvider;

export interface ProviderDeps {
	env: NodeJS.ProcessEnv;
	/** The home directory `~` expands to (tests pass a temp dir). */
	homeDir: string;
}

/** The error every provider throws when a reference cannot be resolved. Never carries the value. */
export function secretUnavailable(provider: string, reason: SecretUnavailableReason, message: string): HelmError {
	return new HelmError(ErrorCode.SecretUnavailable, message, { provider, reason });
}

/** `env://NAME`: a variable of helmd's environment. Always enabled. */
export function envProvider(deps: Pick<ProviderDeps, "env">): SecretsProvider {
	return {
		id: "env",
		status: async () => ({ id: "env", ready: true }),
		get: async (ref) => {
			const value = deps.env[ref.path];
			if (value === undefined || value === "") {
				throw secretUnavailable("env", "not-found", `environment variable ${ref.path} is not set`);
			}
			return value;
		},
		list: async (scope) =>
			Object.keys(deps.env)
				.filter((name) => (scope ? name.startsWith(scope) : true))
				.sort()
				.map((name) => ({ ref: formatSecretRef("env", name), name, provider: "env" })),
	};
}

/** Expand `~` and make a path absolute. */
export function expandHome(path: string, homeDir: string): string {
	if (path === "~") return homeDir;
	if (path.startsWith("~/")) return join(homeDir, path.slice(2));
	return isAbsolute(path) ? path : resolve(homeDir, path);
}

/**
 * `file://path`: a file's content with one trailing newline removed. For development and tests.
 * Config: `{ "root"?: string }` restricts references to files under that directory.
 */
export function fileProvider(config: SecretsProviderConfig, deps: Pick<ProviderDeps, "homeDir">): SecretsProvider {
	const root = typeof config.root === "string" ? expandHome(config.root, deps.homeDir) : undefined;
	const locate = (path: string): string => {
		const full = expandHome(path, deps.homeDir);
		if (root && !(full === root || full.startsWith(`${root}/`))) {
			throw secretUnavailable("file", "invalid-ref", `file://${path} is outside the configured root`);
		}
		return full;
	};
	return {
		id: "file",
		status: async () => ({ id: "file", ready: true }),
		get: async (ref) => {
			const full = locate(ref.path);
			let text: string;
			try {
				text = readFileSync(full, "utf8");
			} catch {
				throw secretUnavailable("file", "not-found", `cannot read file://${ref.path}`);
			}
			return text.endsWith("\r\n") ? text.slice(0, -2) : text.endsWith("\n") ? text.slice(0, -1) : text;
		},
		list: async (scope) => {
			const dir = scope ? locate(scope) : root;
			if (!dir) return [];
			let names: string[];
			try {
				names = readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile());
			} catch {
				return [];
			}
			return names.sort().map((name) => ({ ref: formatSecretRef("file", join(dir, name)), name, provider: "file" }));
		},
	};
}

export const defaultHomeDir = (): string => homedir();
