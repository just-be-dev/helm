/**
 * The 1Password provider (`op://`, portable agents §4.3): runs the `op` CLI without a shell.
 *
 * - `get`: `op read --no-newline <ref>` with the native secret reference unchanged
 *   (`op://vault/item[/section]/field`), cached in memory for `cacheTtlMs` (default 5 minutes).
 * - `list`: `op item list --format json [--vault <scope>]`, references `op://<vault>/<item>`.
 * - `put`: `op item edit` (or `op item create` when the item does not exist).
 * - `status`: `op whoami --format json`.
 *
 * Sign-in: on macOS, 1Password's desktop app integration (nothing to configure); on a headless
 * machine, a service account whose token is read from `serviceAccountTokenFile` (or already in
 * helmd's environment as `OP_SERVICE_ACCOUNT_TOKEN`). `op`'s stderr maps to the reasons
 * `not-installed`, `signed-out`, `locked`, `not-found`, `invalid-ref`.
 *
 * config.local.json: `"secrets": { "providers": { "op": { "account"?, "serviceAccountTokenFile"?,
 * "bin"?, "cacheTtlMs"?, "timeoutMs"?, "vault"? } } }`. `vault` is `list`'s default scope.
 *
 * Runtime: Node built-ins only. Values never appear in messages, logs or argv of `read`.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { HelmError } from "../../protocol/errors.ts";
import type { SecretsProviderConfig, SecretUnavailableReason } from "../../protocol/secrets.ts";
import {
	expandHome,
	type ProviderDeps,
	type ProviderStatus,
	type SecretListing,
	type SecretsProvider,
	secretUnavailable,
} from "./provider.ts";
import { formatSecretRef, type SecretRef } from "./ref.ts";

export interface OpRunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs `op` with these arguments. Rejects with an `ENOENT` error when the binary is missing. */
export type OpRunner = (
	bin: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<OpRunResult>;

export const DEFAULT_OP_CACHE_TTL_MS = 5 * 60_000;
/** A locked desktop app can wait on a Touch ID prompt nobody sees; give up after this. */
export const DEFAULT_OP_TIMEOUT_MS = 30_000;

/** The default runner: `spawn` without a shell; a timeout kills `op` and reports code -1. */
export const spawnOp: OpRunner = (bin, args, options) =>
	new Promise((resolve, reject) => {
		const child = spawn(bin, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, options.timeoutMs);
		child.stdout.setEncoding("utf8").on("data", (d: string) => {
			stdout += d;
		});
		child.stderr.setEncoding("utf8").on("data", (d: string) => {
			stderr += d;
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (timedOut) resolve({ code: -1, stdout: "", stderr: "helm: op timed out" });
			else resolve({ code: code ?? -1, stdout, stderr });
		});
	});

export interface OpProviderOptions {
	runner?: OpRunner;
	/** Clock for the cache (tests). */
	now?: () => number;
}

/** Map `op`'s stderr to a reason. Exported for tests. */
export function classifyOpError(stderr: string): SecretUnavailableReason {
	const s = stderr.toLowerCase();
	if (s.includes("helm: op timed out")) return "locked";
	if (
		/\blocked\b|unlock|authorization (prompt )?(dismissed|timeout|timed out)|cannot connect to (the )?(1password )?(desktop )?app|connecting to desktop app/.test(
			s,
		)
	)
		return "locked";
	if (
		/not (currently )?signed in|no accounts? (configured|found)|account is not signed in|session expired|sign ?in again|invalid session|service account token|authentication required|unauthorized/.test(
			s,
		)
	)
		return "signed-out";
	if (/invalid secret reference|invalid (character|reference)|could not parse|secret reference/.test(s))
		return "invalid-ref";
	if (
		/isn't an item|isn't a vault|not found|could not find|no item|does not have a field|isn't a field|no such/.test(s)
	)
		return "not-found";
	return "error";
}

const HINTS: Partial<Record<SecretUnavailableReason, string>> = {
	"not-installed": "install the 1Password CLI (op)",
	"signed-out": "sign in to 1Password (desktop app integration, or a service account token)",
	locked: "unlock 1Password",
};

/** First line of stderr, without op's `[ERROR] <date> <time>` prefix, cut short. Never a value. */
function stderrLine(stderr: string): string {
	const line = stderr.trim().split("\n")[0] ?? "";
	return line.replace(/^\[ERROR\]\s+\S+\s+\S+\s+/, "").slice(0, 200);
}

export function opProvider(
	config: SecretsProviderConfig,
	deps: ProviderDeps,
	options: OpProviderOptions = {},
): SecretsProvider {
	const run = options.runner ?? spawnOp;
	const now = options.now ?? Date.now;
	const str = (key: string): string | undefined => {
		const v = config[key];
		return typeof v === "string" && v.length > 0 ? v : undefined;
	};
	const num = (key: string, fallback: number): number => {
		const v = config[key];
		return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
	};
	const bin = str("bin") ? expandHome(str("bin") as string, deps.homeDir) : "op";
	const account = str("account");
	const tokenFile = str("serviceAccountTokenFile");
	const defaultVault = str("vault");
	const ttl = num("cacheTtlMs", DEFAULT_OP_CACHE_TTL_MS);
	const timeoutMs = num("timeoutMs", DEFAULT_OP_TIMEOUT_MS);
	const cache = new Map<string, { value: string; expires: number }>();

	/** helmd's environment plus the service account token, read on every call (it may be rotated). */
	const childEnv = (): NodeJS.ProcessEnv => {
		const env: NodeJS.ProcessEnv = { ...deps.env };
		if (tokenFile) {
			let token: string;
			try {
				token = readFileSync(expandHome(tokenFile, deps.homeDir), "utf8").trim();
			} catch {
				throw secretUnavailable(
					"op",
					"signed-out",
					`cannot read the 1Password service account token file ${tokenFile}`,
				);
			}
			if (!token) throw secretUnavailable("op", "signed-out", `the service account token file ${tokenFile} is empty`);
			env.OP_SERVICE_ACCOUNT_TOKEN = token;
		}
		return env;
	};

	const withAccount = (args: string[]): string[] => (account ? [...args, "--account", account] : args);

	/** Run `op`; resolve stdout on success, throw `SecretUnavailable` otherwise. */
	const op = async (args: string[], what: string): Promise<string> => {
		let result: OpRunResult;
		try {
			result = await run(bin, withAccount(args), { env: childEnv(), timeoutMs });
		} catch (error) {
			if ((error as { code?: string }).code === "ENOENT") {
				throw secretUnavailable("op", "not-installed", `the 1Password CLI (${bin}) is not installed`);
			}
			if (error instanceof HelmError) throw error;
			throw secretUnavailable("op", "error", `cannot run ${bin}: ${(error as Error).message}`);
		}
		if (result.code === 0) return result.stdout;
		const reason = classifyOpError(result.stderr);
		const hint = HINTS[reason];
		const detail = stderrLine(result.stderr);
		throw secretUnavailable(
			"op",
			reason,
			`${what}: ${detail || `op exited with ${result.code}`}${hint ? ` (${hint})` : ""}`,
		);
	};

	const parsePath = (ref: SecretRef): { vault: string; item: string; rest: string[] } => {
		const parts = ref.path.split("/");
		if (parts.length < 3 || parts.some((p) => p.length === 0)) {
			throw secretUnavailable("op", "invalid-ref", `${ref.raw} is not op://vault/item[/section]/field`);
		}
		return { vault: parts[0] as string, item: parts[1] as string, rest: parts.slice(2) };
	};

	return {
		id: "op",
		status: async (): Promise<ProviderStatus> => {
			try {
				const out = await op(["whoami", "--format", "json"], "op whoami");
				let who: { url?: unknown; email?: unknown; user_type?: unknown } = {};
				try {
					who = JSON.parse(out) as typeof who;
				} catch {}
				const shown =
					account ?? (typeof who.url === "string" ? who.url : typeof who.email === "string" ? who.email : undefined);
				return shown ? { id: "op", ready: true, account: shown } : { id: "op", ready: true };
			} catch (error) {
				const data = (error as { data?: { reason?: SecretUnavailableReason } }).data;
				const status: ProviderStatus = {
					id: "op",
					ready: false,
					reason: data?.reason ?? "error",
					message: (error as Error).message,
				};
				if (account) status.account = account;
				return status;
			}
		},
		get: async (ref) => {
			parsePath(ref);
			const hit = cache.get(ref.raw);
			if (hit && hit.expires > now()) return hit.value;
			const value = await op(["read", "--no-newline", ref.raw], `op read ${ref.raw}`);
			if (value === "") throw secretUnavailable("op", "not-found", `${ref.raw} is empty`);
			if (ttl > 0) cache.set(ref.raw, { value, expires: now() + ttl });
			return value;
		},
		list: async (scope) => {
			const vault = scope ?? defaultVault;
			const args = ["item", "list", "--format", "json"];
			if (vault) args.push("--vault", vault);
			const out = await op(args, "op item list");
			let items: unknown;
			try {
				items = JSON.parse(out || "[]");
			} catch {
				throw secretUnavailable("op", "error", "op item list returned invalid JSON");
			}
			if (!Array.isArray(items)) return [];
			const listings: SecretListing[] = [];
			for (const item of items as { title?: unknown; vault?: { name?: unknown } }[]) {
				const title = typeof item.title === "string" ? item.title : undefined;
				const vaultName = typeof item.vault?.name === "string" ? item.vault.name : vault;
				if (!title || !vaultName) continue;
				listings.push({ ref: formatSecretRef("op", `${vaultName}/${title}`), name: title, provider: "op" });
			}
			return listings.sort((a, b) => a.ref.localeCompare(b.ref));
		},
		put: async (ref, value) => {
			const { vault, item, rest } = parsePath(ref);
			// `section.field[password]=value`: op's assignment syntax. The value is in op's argv
			// (visible to `ps` on this machine for the call's duration); op has no stdin form for edits.
			const assignment = `${rest.join(".")}[password]=${value}`;
			try {
				await op(["item", "edit", item, "--vault", vault, assignment], `op item edit ${vault}/${item}`);
			} catch (error) {
				if ((error as { data?: { reason?: string } }).data?.reason !== "not-found") throw error;
				await op(
					["item", "create", "--category", "Password", "--vault", vault, "--title", item, assignment],
					`op item create ${vault}/${item}`,
				);
			}
			cache.delete(ref.raw);
		},
		clearCache: () => cache.clear(),
	};
}
