/**
 * helmd plugin: `models.list`, the models an agent's profile can use (the app's model dropdowns).
 *
 * Runs `pi --list-models` with the profile's agent directory (`profileChildEnv`), so the list is
 * Pi's registry, extension providers included, filtered to the providers that profile has
 * credentials for. Answers are cached per profile for five minutes; concurrent asks share one run.
 */

import { execFile } from "node:child_process";
import { ENV } from "../../protocol/env.ts";
import { invalidParams, notFound } from "../../protocol/errors.ts";
import { type ModelsListResult, parsePiModelTable } from "../../protocol/models.ts";
import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import { profileChildEnv, readProfiles } from "../../store/profiles.ts";
import type { DaemonPlugin } from "../context.ts";

/** Run `pi --list-models` (or a fake in tests): stdout on success, else an Error. */
export type ListModels = (command: string, env: NodeJS.ProcessEnv) => Promise<string>;

export interface ModelsPluginOptions {
	/** Default: run the Pi command. */
	listModels?: ListModels;
	/** How long an answer is reused. Default five minutes. */
	ttlMs?: number;
	/** Base environment. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	now?: () => number;
}

const runPiListModels: ListModels = (command, env) =>
	new Promise((resolve, reject) => {
		execFile(
			command,
			["--list-models"],
			{ env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) reject(new Error(String(stderr).trim() || error.message));
				else resolve(String(stdout));
			},
		);
	});

interface Entry {
	at: number;
	result: Promise<ModelsListResult>;
}

export function modelsPlugin(options: ModelsPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const listModels = options.listModels ?? runPiListModels;
		const ttlMs = options.ttlMs ?? 5 * 60_000;
		const now = options.now ?? Date.now;
		const baseEnv = options.env ?? process.env;
		const cache = new Map<string, Entry>();

		const load = async (profileId: string): Promise<ModelsListResult> => {
			const piBin = baseEnv[ENV.piBin];
			const command = piBin && piBin.length > 0 ? piBin : ctx.config().pi.command;
			try {
				const env = { ...baseEnv, ...profileChildEnv(ctx.paths, profileId, baseEnv), PI_OFFLINE: "1" };
				return { models: parsePiModelTable(await listModels(command, env)), profileId };
			} catch (error) {
				cache.delete(profileId); // do not keep a failure for five minutes
				const message = error instanceof Error ? error.message : String(error);
				ctx.log.warn(`models.list: pi --list-models failed: ${message}`);
				return { models: [], profileId, error: `pi --list-models failed: ${message}` };
			}
		};

		ctx.handlers.register("models.list", async (params) => {
			const p = params ?? {};
			if (p.refresh !== undefined && typeof p.refresh !== "boolean") throw invalidParams("refresh must be a boolean");
			if (p.agentId !== undefined && typeof p.agentId !== "string") throw invalidParams("agentId must be a string");
			let profileId = MAIN_PROFILE_ID;
			if (p.agentId !== undefined) {
				const agent = ctx.store.getAgent(p.agentId);
				if (!agent) throw notFound(`agent ${p.agentId}`);
				profileId = agent.profile ?? MAIN_PROFILE_ID;
			}
			if (p.profileId !== undefined) {
				if (typeof p.profileId !== "string") throw invalidParams("profileId must be a string");
				if (p.profileId !== MAIN_PROFILE_ID && !readProfiles(ctx.paths).profiles.some((x) => x.id === p.profileId))
					throw notFound(`profile ${p.profileId}`);
				profileId = p.profileId;
			}
			const hit = cache.get(profileId);
			if (hit && p.refresh !== true && now() - hit.at < ttlMs) return hit.result;
			const result = load(profileId);
			cache.set(profileId, { at: now(), result });
			return result;
		});
		return () => cache.clear();
	};
}

export const defaultModelsPlugin: DaemonPlugin = modelsPlugin();
