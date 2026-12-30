/**
 * helmd's side of the provider map (`src/protocol/provider-map.ts`): wraps the Pi child factory so
 * every child helmd starts (agents, threads, the router, UI questions, summaries, Orchestrator) runs
 * its model through the provider its profile is signed in to (a Claude account: `pi-sub-anthropic`)
 * or this machine's map names. `config.local.json` and auth.json are read on every start, so a login
 * or `helm config providers set` applies to the next child without a restart.
 *
 * A child whose profile runs Claude on `pi-sub-anthropic` gets that extension with `-e`, whatever
 * its own model is (its compaction may use Claude) and whatever `--no-extensions` says. Without the
 * extension the child is not started: the error says so, and no other login is used.
 *
 * The id fallback needs `pi --list-models`; helmd runs it once when a map is set (and again when the
 * map changes) and caches it in `run/pi-models.json`, which the CLI reads too.
 */

import { execFile } from "node:child_process";
import type { PiChildFactory, PiChildOptions } from "../pi-child/types.ts";
import { ENV } from "../protocol/env.ts";
import { parsePiModelTable } from "../protocol/models.ts";
import { mapModelRef, type ProviderMap, CLAUDE_ACCOUNT_PROVIDER, CLAUDE_PROVIDER } from "../protocol/provider-map.ts";
import { loadProviderMap, readPiModelsCache, writePiModelsCache } from "../store/config.ts";
import { ensureDir } from "../store/fs.ts";
import type { HelmPaths } from "../store/paths.ts";
import {
	childProfileId,
	profileProviderMap,
	claudePluginPath,
	PI_AGENT_DIR_ENV,
	requireClaudePlugin,
} from "../store/profiles.ts";
import type { Logger } from "./log.ts";

/** Runs `pi --list-models` and returns its stdout. An abort of `signal` ends it; it settles once Pi is gone. */
export type ListPiModels = (childEnv?: Record<string, string>, signal?: AbortSignal) => Promise<string>;

/** How long an aborted `pi --list-models` gets after SIGTERM before SIGKILL. */
const KILL_AFTER_MS = 2000;

/** An API key the plugin would use without a login. Emptied in children: an account login never falls back to a key. */
const PLUGIN_KEY_ENV = "PI_SUB_ANTHROPIC_API_KEY";

export interface ProviderMapperOptions {
	/** For the profile logins (a profile's own login for a provider is not mapped away). */
	paths: HelmPaths;
	configLocal: string;
	cachePath: string;
	runDir: string;
	log: Pick<Logger, "info" | "warn">;
	env?: NodeJS.ProcessEnv;
	/** Default: run `pi --list-models` (`HELM_PI_BIN` or `pi`). */
	listModels?: ListPiModels;
	now?: () => Date;
}

const defaultListModels =
	(env: NodeJS.ProcessEnv): ListPiModels =>
	(childEnv = {}, signal) =>
		new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(new Error("cancelled"));
				return;
			}
			const plugin = claudePluginPath(env);
			let killTimer: NodeJS.Timeout | undefined;
			// Not execFile's own `signal`: that calls back at once, while Pi may still be writing.
			const onAbort = () => {
				child.kill("SIGTERM");
				killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
				// Something Pi started may hold these open; the callback waits for them.
				child.stdout?.destroy();
				child.stderr?.destroy();
			};
			const child = execFile(
				env[ENV.piBin] ?? "pi",
				["--list-models", ...(plugin ? ["-e", plugin] : [])],
				{ env: { ...env, ...childEnv, PI_OFFLINE: "1" }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
				(error, stdout, stderr) => {
					clearTimeout(killTimer);
					signal?.removeEventListener("abort", onAbort);
					if (error) reject(new Error(String(stderr).trim() || error.message));
					else resolve(String(stdout));
				},
			);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

export class ProviderMapper {
	private readonly options: ProviderMapperOptions;
	private readonly logged = new Set<string>();
	private available: string[] | undefined;
	/** Provider sets a list was asked for. */
	private readonly refreshed = new Set<string>();
	private refreshing: Promise<void> | undefined;
	private readonly closing = new AbortController();

	constructor(options: ProviderMapperOptions) {
		this.options = options;
		this.available = readPiModelsCache(options.cachePath);
	}

	/** helmd stops: end a running refresh and wait for it, so nothing is written after the shutdown. */
	async dispose(): Promise<void> {
		this.closing.abort();
		await this.refreshing;
	}

	map(): ProviderMap {
		return loadProviderMap(this.options.configLocal);
	}

	/**
	 * Refresh the model list when a map is set and changed since the last refresh. `map`: the one of
	 * the child being started (its Pi directory in `childEnv`), default this machine's own login's.
	 */
	refresh(map?: ProviderMap, childEnv?: Record<string, string>): Promise<void> {
		const { signal } = this.closing;
		if (signal.aborted) return Promise.resolve();
		const own = map ?? profileProviderMap(this.options.paths, undefined, this.map(), this.env);
		const targets = [...new Set(Object.values(own.providers ?? {}))].sort();
		if (targets.length === 0) return Promise.resolve();
		const dir = childEnv?.[PI_AGENT_DIR_ENV];
		const key = targets.join(",");
		if (this.refreshed.has(key)) return Promise.resolve();
		if (this.refreshing) return this.refreshing;
		this.refreshed.add(key);
		const list = this.options.listModels ?? defaultListModels(this.env);
		this.refreshing = list(dir ? { [PI_AGENT_DIR_ENV]: dir } : undefined, signal)
			.then((stdout) => {
				if (signal.aborted) return;
				const listed = parsePiModelTable(stdout);
				const providers = new Set(listed.map((m) => m.provider));
				// Another profile's list may have named providers this one has no login for.
				const kept = (this.available ?? []).filter((m) => !providers.has(m.slice(0, m.indexOf("/"))));
				const models = [...listed.map((m) => m.id), ...kept];
				this.available = models;
				ensureDir(this.options.runDir);
				writePiModelsCache(this.options.cachePath, models, (this.options.now?.() ?? new Date()).toISOString());
			})
			.catch((error: unknown) => {
				if (signal.aborted) return;
				this.refreshed.delete(key);
				this.options.log.warn(`provider map: pi --list-models failed: ${(error as Error).message}`);
			})
			.finally(() => {
				this.refreshing = undefined;
			});
		return this.refreshing;
	}

	private get env(): NodeJS.ProcessEnv {
		return this.options.env ?? process.env;
	}

	/** Wrap a child factory so it maps the child's model for its profile (`profileProviderMap`) and loads the plugin. */
	wrap(factory: PiChildFactory): PiChildFactory {
		return (options) => {
			const map = profileProviderMap(
				this.options.paths,
				childProfileId(this.options.paths, options.env),
				this.map(),
				this.env,
			);
			if (map.providers) void this.refresh(map, options.env);
			const mapped = options.model ? mapModelRef(options.model, map, this.available) : undefined;
			if (mapped?.substitution && !this.logged.has(mapped.substitution)) {
				this.logged.add(mapped.substitution);
				this.options.log.info(`provider map: ${mapped.substitution}`);
			}
			const next: PiChildOptions = mapped ? { ...options, model: mapped.ref } : options;
			if (
				map.providers?.[CLAUDE_PROVIDER] !== CLAUDE_ACCOUNT_PROVIDER &&
				mapped?.ref.provider !== CLAUDE_ACCOUNT_PROVIDER
			)
				return factory(next);
			return factory({
				...next,
				extensions: [...(options.extensions ?? []), requireClaudePlugin(this.env)],
				...(this.env[PLUGIN_KEY_ENV] ? { env: { ...options.env, [PLUGIN_KEY_ENV]: "" } } : {}),
			});
		};
	}
}
