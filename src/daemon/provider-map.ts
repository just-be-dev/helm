/**
 * helmd's side of the per-machine provider map (`src/protocol/provider-map.ts`): wraps the Pi child
 * factory so every child helmd starts (agents, threads, the router, UI questions, summaries,
 * Orchestrator) runs its model through this machine's provider. `config.local.json` is re-read on
 * every start, so `helm config providers set` applies to the next child without a restart.
 *
 * The id fallback needs `pi --list-models`; helmd runs it once when a map is set (and again when the
 * map changes) and caches it in `run/pi-models.json`, which the CLI reads too.
 */

import { execFile } from "node:child_process";
import type { PiChildFactory } from "../pi-child/types.ts";
import { ENV } from "../protocol/env.ts";
import { parsePiModelTable } from "../protocol/models.ts";
import { mapModelRef, type ProviderMap } from "../protocol/provider-map.ts";
import { loadProviderMap, readPiModelsCache, writePiModelsCache } from "../store/config.ts";
import { ensureDir } from "../store/fs.ts";
import type { HelmPaths } from "../store/paths.ts";
import { childProfileId, profileProviderMap } from "../store/profiles.ts";
import type { Logger } from "./log.ts";

/** Runs `pi --list-models` and returns its stdout. */
export type ListPiModels = () => Promise<string>;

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
	() =>
		new Promise((resolve, reject) => {
			execFile(
				env[ENV.piBin] ?? "pi",
				["--list-models"],
				{ env: { ...env, PI_OFFLINE: "1" }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
				(error, stdout, stderr) => {
					if (error) reject(new Error(String(stderr).trim() || error.message));
					else resolve(String(stdout));
				},
			);
		});

export class ProviderMapper {
	private readonly options: ProviderMapperOptions;
	private readonly logged = new Set<string>();
	private available: string[] | undefined;
	private refreshedFor = "";
	private refreshing: Promise<void> | undefined;

	constructor(options: ProviderMapperOptions) {
		this.options = options;
		this.available = readPiModelsCache(options.cachePath);
	}

	map(): ProviderMap {
		return loadProviderMap(this.options.configLocal);
	}

	/** Refresh the model list when the map is set and changed since the last refresh. */
	refresh(): Promise<void> {
		const map = this.map();
		const key = JSON.stringify(map.providers ?? {});
		if (!map.providers || Object.keys(map.providers).length === 0 || key === this.refreshedFor)
			return Promise.resolve();
		if (this.refreshing) return this.refreshing;
		this.refreshedFor = key;
		const list = this.options.listModels ?? defaultListModels(this.options.env ?? process.env);
		this.refreshing = list()
			.then((stdout) => {
				const models = parsePiModelTable(stdout).map((m) => m.id);
				this.available = models;
				ensureDir(this.options.runDir);
				writePiModelsCache(this.options.cachePath, models, (this.options.now?.() ?? new Date()).toISOString());
			})
			.catch((error: unknown) => {
				this.refreshedFor = "";
				this.options.log.warn(`provider map: pi --list-models failed: ${(error as Error).message}`);
			})
			.finally(() => {
				this.refreshing = undefined;
			});
		return this.refreshing;
	}

	/**
	 * Wrap a child factory so it maps the child's model. A child that runs under a profile with its
	 * own login for the model's provider keeps the provider (`profileProviderMap`).
	 */
	wrap(factory: PiChildFactory): PiChildFactory {
		return (options) => {
			if (!options.model) return factory(options);
			const machine = this.map();
			if (!machine.providers) return factory(options);
			void this.refresh();
			const map = profileProviderMap(
				this.options.paths,
				childProfileId(this.options.paths, options.env),
				machine,
				this.options.env ?? process.env,
			);
			const mapped = mapModelRef(options.model, map, this.available);
			if (mapped.substitution && !this.logged.has(mapped.substitution)) {
				this.logged.add(mapped.substitution);
				this.options.log.info(`provider map: ${mapped.substitution}`);
			}
			return factory({ ...options, model: mapped.ref });
		};
	}
}
