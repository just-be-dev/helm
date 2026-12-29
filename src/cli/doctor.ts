/**
 * `helm doctor`: check what Helm needs, without changing anything (it does not start helmd).
 *
 * Checks: Node for the CLI and for helmd, the `pi` found and its version, the extension entry,
 * HELM_HOME and config.json, the socket path, whether helmd answers (and its version), the
 * configured models in `pi --list-models`, and which classifier credentials exist
 * (`pi auth check` per classifier provider, plus the Cloudflare AI Gateway variables), how Workers
 * AI authenticates (OAuth login from `helm cloudflare login`, else API key + account id), and, when
 * profiles exist, each profile's readiness for the configured agent and thread models. With
 * helmd running, it also shows how much of each subscription login's (Claude, ChatGPT) allowance is left
 * (`usage.limits`). On Linux, or when installed, the helmd systemd user service (`systemd.ts`).
 * For video artifacts: Bun, FFmpeg, Helm's pinned corte and its speech model (`videoChecks`);
 * `--fix` has helmd install corte (`video.ensureCorte`, starting helmd when needed). The size of
 * the Cargo `target/` dirs in thread worktrees (`measureBuildOutput`, capped at a few seconds).
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { extensionEntryPath, HelmClient, resolveNodeBinary } from "../client/index.ts";
import { buildOutputCheck, measureBuildOutput } from "../daemon/build-output.ts";
import { readPid, socketAlive } from "../daemon/lock.ts";
import { effectiveProjectsRoot } from "../daemon/projects.ts";
import { type HelmConfig, parseModelRef } from "../protocol/config.ts";
import { ENV } from "../protocol/env.ts";
import { PROTOCOL_VERSION } from "../protocol/methods.ts";
import { MAIN_PROFILE_ID } from "../protocol/profiles.ts";
import { mapModelString, modelFamily, type ProviderMap, CLAUDE_PROVIDER } from "../protocol/provider-map.ts";
import {
	formatExtraUsage,
	formatResetIn,
	limitsAgeText,
	limitsWaitingText,
	type UsageLimitsResult,
	windowStartedOver,
} from "../protocol/usage.ts";
import { helmVersion } from "../protocol/version.ts";
import { loadConfig, loadProviderMap } from "../store/config.ts";
import { readJson } from "../store/fs.ts";
import { LEGACY_AGENTS_DIR, type MigrationMarker, markerPath } from "../store/migrate-agents.ts";
import { MAX_SOCKET_PATH_BYTES } from "../store/paths.ts";
import { profileAgentDir, readProfiles, claudeLogin, claudePluginPath } from "../store/profiles.ts";
import { cloudflareAuthSummary } from "./cloudflare.ts";
import { type CliIO, cliPaths, printJson } from "./io.ts";
import { findPi, piVersion, run } from "./pi.ts";
import { serviceChecks } from "./systemd.ts";
import { fixVideo, videoChecks } from "./video.ts";

export type CheckLevel = "ok" | "warn" | "fail";
export interface Check {
	name: string;
	level: CheckLevel;
	detail: string;
}

const MIN_NODE_MAJOR = 24;

function nodeMajor(version: string): number {
	return Number.parseInt(version.replace(/^v/, ""), 10);
}

/** Parse `pi --list-models` output into "provider/id" strings. */
export function parseModelList(text: string): Set<string> {
	const models = new Set<string>();
	for (const line of text.split("\n")) {
		const [provider, id] = line.trim().split(/\s+/);
		if (!provider || !id || provider === "provider") continue;
		models.add(`${provider}/${id}`);
	}
	return models;
}

/**
 * Providers that configured models run through (after this machine's provider map) but that have no
 * model in `pi --list-models`, i.e. no login here, with the mapping to suggest when another listed
 * provider offers the same model families.
 */
export function providerLoginWarnings(
	models: string[],
	available: Set<string>,
	map: ProviderMap,
): Array<{ provider: string; detail: string }> {
	const listed = new Set([...available].map((m) => m.slice(0, m.indexOf("/"))));
	const out: Array<{ provider: string; detail: string }> = [];
	const seen = new Set<string>();
	for (const configured of models) {
		const ref = parseModelRef(mapModelString(configured, map, available));
		if (!ref || listed.has(ref.provider) || seen.has(ref.provider)) continue;
		seen.add(ref.provider);
		const family = modelFamily(ref.id);
		const alternatives = [...listed].filter(
			(p) =>
				p !== ref.provider &&
				[...available].some((m) => m.startsWith(`${p}/`) && modelFamily(m.slice(p.length + 1)) === family),
		);
		const source = parseModelRef(configured)?.provider ?? ref.provider;
		const hint = alternatives.length
			? `; to run them through ${alternatives.join(" or ")} on this machine: \`helm config providers set ${source} ${alternatives[0]}\``
			: "; log in with /login in pi";
		out.push({ provider: ref.provider, detail: `no login for ${ref.provider} on this machine (${configured})${hint}` });
	}
	return out;
}

/** Providers of the configured classifier models, in order, without duplicates. */
export function classifierProviders(classifiers: string[]): string[] {
	const providers: string[] = [];
	for (const ref of classifiers) {
		const provider = parseModelRef(ref)?.provider;
		if (provider && !providers.includes(provider)) providers.push(provider);
	}
	return providers;
}

/** Every "provider/id" in `pi --list-models`, or `undefined` when pi cannot be run. */
export async function listPiModels(io: CliIO): Promise<Set<string> | undefined> {
	let pi: string;
	try {
		pi = findPi(io.env, loadConfig(cliPaths(io).config).config.pi.command).path;
	} catch {
		return undefined;
	}
	const list = await run(pi, ["--list-models"], { env: { ...io.env, PI_OFFLINE: "1" }, timeoutMs: 60_000 });
	return list.code === 0 ? parseModelList(list.stdout) : undefined;
}

export async function runDoctor(io: CliIO): Promise<Check[]> {
	const checks: Check[] = [];
	const add = (name: string, level: CheckLevel, detail: string): void => {
		checks.push({ name, level, detail });
	};
	const paths = cliPaths(io);
	const loaded = loadConfig(paths.config);
	const config = loaded.config;

	// The agents → agents disk migration (helmd runs it on start): where its backup is, until stage 7.
	const migration = agentsMigrationStatus(paths.home);
	if (migration) add("agents rename", migration.level, migration.detail);

	// Node
	const cliNode = process.version;
	add(
		"node (helm)",
		nodeMajor(cliNode) >= MIN_NODE_MAJOR ? "ok" : "fail",
		`${cliNode} at ${process.execPath}${nodeMajor(cliNode) >= MIN_NODE_MAJOR ? "" : ` (Helm needs Node ${MIN_NODE_MAJOR}+)`}`,
	);
	const daemonNode = resolveNodeBinary({ env: io.env });
	const daemonNodeVersion = await run(daemonNode, ["--version"], { env: io.env, timeoutMs: 10_000 });
	if (daemonNodeVersion.code === 0) {
		const v = daemonNodeVersion.stdout.trim();
		add(
			"node (helmd)",
			nodeMajor(v) >= MIN_NODE_MAJOR ? "ok" : "fail",
			`${v} from "${daemonNode}"${nodeMajor(v) >= MIN_NODE_MAJOR ? "" : ` (set ${ENV.node} to a Node ${MIN_NODE_MAJOR}+ binary)`}`,
		);
	} else add("node (helmd)", "fail", `could not run "${daemonNode}" (set ${ENV.node})`);

	// pi
	let pi: string | undefined;
	try {
		const found = findPi(io.env, config.pi.command);
		pi = found.path;
		const version = await piVersion(found.path, io.env);
		const skipped = found.skipped.length ? `; skipped ${found.skipped.join(", ")} (node_modules)` : "";
		add(
			"pi",
			version ? "ok" : "fail",
			`${found.path} (from ${found.source}), version ${version ?? "unknown: --version failed"}${skipped}`,
		);
	} catch (error) {
		add("pi", "fail", (error as Error).message);
	}

	// Helm itself
	const entry = extensionEntryPath();
	add(
		"helm",
		existsSync(entry) ? "ok" : "fail",
		`${helmVersion()}, extension ${entry}${existsSync(entry) ? "" : " (missing)"}`,
	);
	add(
		"config",
		loaded.warnings.length ? "warn" : "ok",
		`${paths.config}${existsSync(paths.config) ? "" : " (not present; defaults)"}${loaded.warnings.length ? `: ${loaded.warnings.join("; ")}` : ""}`,
	);
	const root = effectiveProjectsRoot(config.projects.root);
	add(
		"projects root",
		"ok",
		root
			? `${root}${config.projects.root ? "" : " (default)"}`
			: "not set (config projects.root); relative project names need it",
	);

	// socket
	const socketBytes = Buffer.byteLength(paths.socket);
	if (socketBytes > MAX_SOCKET_PATH_BYTES) {
		add("socket", "fail", `${paths.socket} is ${socketBytes} bytes, over ${MAX_SOCKET_PATH_BYTES}; set ${ENV.socket}`);
	} else if (existsSync(paths.socket)) {
		const mode = statSync(paths.socket).mode & 0o777;
		add("socket", mode === 0o600 ? "ok" : "warn", `${paths.socket} (mode ${mode.toString(8)})`);
	} else add("socket", "ok", `${paths.socket} (not present)`);

	// helmd
	if (await socketAlive(paths.socket)) {
		try {
			const client = await HelmClient.connect({
				socketPath: paths.socket,
				hello: { role: "cli", client: { name: "helm-doctor", version: helmVersion() } },
				reconnect: false,
				requestTimeoutMs: 15_000,
			});
			try {
				const d = client.hello.daemon;
				const same = d.version === helmVersion();
				add(
					"helmd",
					same ? "ok" : "warn",
					`running, version ${d.version}, pid ${d.pid}, protocol ${PROTOCOL_VERSION}${same ? "" : ` (this helm is ${helmVersion()}; restart helmd: helm daemon stop)`}`,
				);
				checks.push(...(await limitChecks(client)));
			} finally {
				await client.close();
			}
		} catch (error) {
			add("helmd", "fail", `socket answers but hello failed: ${(error as Error).message}`);
		}
	} else {
		const pid = readPid(paths.pid);
		add(
			"helmd",
			"ok",
			`not running${pid ? ` (stale pid file ${pid})` : ""}; Orchestrator or \`helm daemon start\` starts it`,
		);
	}

	// models and classifier credentials, through pi
	if (pi) {
		const list = await run(pi, ["--list-models"], { env: { ...io.env, PI_OFFLINE: "1" }, timeoutMs: 60_000 });
		if (list.code === 0) {
			const available = parseModelList(list.stdout);
			const wanted: Array<[string, string]> = [
				["dispatch", config.models.dispatch],
				["agent", config.models.agent],
				["thread coding", config.models.thread.coding],
				["thread simple", config.models.thread.simple],
				["thread trivial", config.models.thread.trivial],
				["question", config.models.question],
			];
			const map = loadProviderMap(paths.configLocal);
			for (const [use, configured] of wanted) {
				const model = mapModelString(configured, map, available);
				const shown = model === configured ? model : `${configured} → ${model}`;
				add(
					`model ${use}`,
					available.has(model) ? "ok" : "fail",
					available.has(model) ? shown : `${shown} is not in \`pi --list-models\` (unknown model or no credentials)`,
				);
			}
			for (const warning of providerLoginWarnings(
				wanted.map(([, m]) => m),
				available,
				map,
			))
				add(`provider ${warning.provider}`, "warn", warning.detail);
		} else add("models", "fail", `pi --list-models failed: ${(list.stderr || list.error || "").trim()}`);

		const ready: string[] = [];
		const missing: string[] = [];
		const cfMode = cloudflareAuthSummary(io.env).mode;
		for (const provider of classifierProviders(config.router.classifiers)) {
			const check = await run(pi, ["auth", "check", "--provider", provider, "--json"], {
				env: { ...io.env, PI_OFFLINE: "1" },
				timeoutMs: 20_000,
			});
			let status = "unknown";
			try {
				status = (JSON.parse(check.stdout) as { status?: string }).status ?? status;
			} catch {
				// not JSON: keep unknown
			}
			if (status !== "ready" && provider === "cloudflare-workers-ai" && cfMode === "oauth")
				status = "ready, OAuth login";
			(status.startsWith("ready") ? ready : missing).push(`${provider} (${status})`);
		}
		add(
			"classifier credentials",
			ready.length ? "ok" : "warn",
			ready.length
				? `ready: ${ready.join(", ")}${missing.length ? `; missing: ${missing.join(", ")}` : ""}`
				: `none (${missing.join(", ")}): every message escalates to the Orchestrator model`,
		);
	}
	if (classifierProviders(config.router.classifiers).includes("cloudflare-workers-ai")) {
		const cf = cloudflareAuthSummary(io.env);
		add("cloudflare auth", cf.ok ? "ok" : "warn", `${cf.mode}: ${cf.detail}`);
	}
	if (pi) checks.push(...(await profileChecks(io, pi, config)));
	checks.push(...(await serviceChecks(io)));
	checks.push(...(await videoChecks(io)));
	const build = buildOutputCheck(await measureBuildOutput(paths.worktreesDir));
	add("worktree build output", build.level, build.detail);
	const gateway = [
		"CLOUDFLARE_GATEWAY_ID",
		"CLOUDFLARE_GATEWAY_TOKEN",
		"CLOUDFLARE_ACCOUNT_ID",
		"CLOUDFLARE_API_KEY",
	].map((name) => `${name} ${io.env[name] ? "set" : "unset"}`);
	add(
		"cloudflare ai gateway",
		"ok",
		io.env.CLOUDFLARE_GATEWAY_ID ? `in use: ${gateway.join(", ")}` : `not configured (${gateway.join(", ")})`,
	);
	return checks;
}

/** One check per subscription login (Claude, ChatGPT): allowance left in its windows. Nothing from an older helmd. */
export async function limitChecks(client: Pick<HelmClient, "request">): Promise<Check[]> {
	let result: UsageLimitsResult;
	try {
		result = await client.request("usage.limits", {});
	} catch {
		return []; // an older helmd, or the request failed: other checks cover helmd
	}
	return result.logins.map((l): Check => {
		const name = `subscription ${l.provider}${l.profileId === MAIN_PROFILE_ID ? "" : ` (${l.profileName ?? l.profileId})`}`;
		if (l.status === "expired")
			return { name, level: "warn", detail: "login token expired; Pi refreshes it on the next call that uses it" };
		if (l.status === "error")
			return { name, level: "warn", detail: `no limits yet: ${limitsWaitingText(l) || (l.error ?? "unknown")}` };
		const parts = l.windows.map((w) => {
			if (windowStartedOver(w)) return `${w.label} started over, not checked since`;
			const reset = formatResetIn(w.resetsAt);
			return `${w.label} ${Math.round(Math.max(0, 100 - w.utilization))}% left${reset ? ` (resets ${reset})` : ""}`;
		});
		if (l.extraUsage) parts.push(`extra usage ${formatExtraUsage(l.extraUsage)}`);
		const old = limitsAgeText(l);
		if (old) parts.push(old);
		const tight = l.windows.some((w) => w.utilization >= 90 && !windowStartedOver(w));
		const who = l.account ? `${l.account}: ` : "";
		return { name, level: tight ? "warn" : "ok", detail: `${who}${parts.join(", ") || "no active limit windows"}` };
	});
}

/** `pi auth check` status of one provider with an agent directory, without refreshing tokens. */
async function authStatus(pi: string, env: NodeJS.ProcessEnv, provider: string): Promise<string> {
	const check = await run(pi, ["auth", "check", "--provider", provider, "--json", "--no-refresh"], {
		env: { ...env, PI_OFFLINE: "1" },
		timeoutMs: 20_000,
	});
	try {
		return (JSON.parse(check.stdout) as { status?: string; authType?: string }).status ?? "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * Per-profile readiness: for each profile (when any besides \`main\` exists), whether its agent
 * directory exists and Pi finds credentials there for the providers of the configured agent and
 * thread models. Reads the profile files; changes nothing.
 */
export async function profileChecks(io: CliIO, pi: string, config: HelmConfig): Promise<Check[]> {
	const paths = cliPaths(io);
	const registry = readProfiles(paths);
	if (registry.problem) return [{ name: "profiles", level: "fail", detail: registry.problem }];
	if (registry.profiles.length <= 1) return [];
	const providers = classifierProviders([
		config.models.agent,
		config.models.thread.coding,
		config.models.thread.simple,
		config.models.thread.trivial,
	]);
	const checks: Check[] = [];
	for (const profile of registry.profiles) {
		const dir = profileAgentDir(paths, profile.id, io.env);
		const name = `profile ${profile.id}${registry.defaultId === profile.id ? " (default)" : ""}`;
		if (profile.id !== MAIN_PROFILE_ID && !existsSync(dir)) {
			checks.push({ name, level: "warn", detail: `${dir} does not exist yet (helmd creates it when it starts)` });
			continue;
		}
		const env = profile.id === MAIN_PROFILE_ID ? io.env : { ...io.env, PI_CODING_AGENT_DIR: dir };
		const statuses: string[] = [];
		let ready = 0;
		for (const provider of providers) {
			// `pi auth check` knows no extension's login: a Claude account is read from the profile's file.
			const account = provider === CLAUDE_PROVIDER && claudeLogin(paths, profile.id, io.env) === "account";
			const status = account
				? claudePluginPath(io.env)
					? "ready"
					: "plugin missing"
				: await authStatus(pi, env, provider);
			if (status === "ready") ready++;
			statuses.push(`${provider} ${status}`);
		}
		const mode = existsSync(join(dir, "auth.json")) ? statSync(join(dir, "auth.json")).mode & 0o777 : undefined;
		const perms = mode !== undefined && mode & 0o077 ? `; auth.json is mode ${mode.toString(8)}, expected 600` : "";
		checks.push({
			name,
			level: ready === providers.length && !perms ? "ok" : "warn",
			detail: `${statuses.join(", ")}${perms}${ready < providers.length ? ` (helm profile login ${profile.id}, or helm profile edit ${profile.id} --api-key <provider>)` : ""}`,
		});
	}
	return checks;
}

export async function doctorCommand(io: CliIO, opts: { json: boolean; fix?: boolean }): Promise<number> {
	const fixed = opts.fix ? await fixVideo(io, { quiet: opts.json }) : undefined;
	const checks = await runDoctor(io);
	if (fixed) checks.push(fixed);
	const failed = checks.some((c) => c.level === "fail");
	if (opts.json) printJson(io, { ok: !failed, checks });
	else {
		const mark: Record<CheckLevel, string> = { ok: "✓", warn: "!", fail: "✗" };
		const width = Math.max(...checks.map((c) => c.name.length));
		io.stdout(`${checks.map((c) => `${mark[c.level]} ${c.name.padEnd(width)}  ${c.detail}`).join("\n")}\n`);
	}
	return failed ? 1 : 0;
}

/** The agents-rename migration as a doctor line; none on a home that never had `agents/`. */
export function agentsMigrationStatus(home: string): { level: CheckLevel; detail: string } | undefined {
	let marker: MigrationMarker | undefined;
	try {
		marker = readJson<MigrationMarker>(markerPath(home));
	} catch (error) {
		return { level: "warn", detail: `${markerPath(home)} is unreadable: ${(error as Error).message}` };
	}
	if (!marker) {
		return existsSync(join(home, LEGACY_AGENTS_DIR))
			? {
					level: "warn",
					detail: `${join(home, LEGACY_AGENTS_DIR)} is not migrated yet (helmd moves it on its next start)`,
				}
			: undefined;
	}
	if (!marker.finishedAt) {
		return {
			level: "warn",
			detail: `stopped after ${marker.done.at(-1) ?? "its start"}; helmd resumes it on its next start (backup ${marker.backup ?? "not made yet"})`,
		};
	}
	return { level: "ok", detail: `migrated ${marker.finishedAt}; backup in ${marker.backup ?? "?"}` };
}
