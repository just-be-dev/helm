/**
 * helmd plugin: `models.list`, the models an agent's profile can use (the app's model dropdowns).
 *
 * Runs `pi --list-models` with the profile's agent directory (`profileChildEnv`), so the list is
 * Pi's registry, extension providers included, filtered to the providers that profile has
 * credentials for. Claude is listed once, as `anthropic/…`, from the provider the profile runs it on
 * (an account: `pi-sub-anthropic`; the model lists of the two differ a little). Answers are cached per profile for five minutes; concurrent asks share one run.
 */

import { execFile } from "node:child_process";
import { formatModelRef, parseModelRef } from "../../protocol/config.ts";
import { ENV } from "../../protocol/env.ts";
import { forbidden, invalidParams, notFound } from "../../protocol/errors.ts";
import { type Agent, THINKING_LEVELS, type ThinkingLevel, type ThreadModelChoice } from "../../protocol/model.ts";
import { type ModelsListResult, parsePiModelTable, type AvailableModel } from "../../protocol/models.ts";
import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import {
	mapModelRef,
	CLAUDE_ACCOUNT_PROVIDER,
	CLAUDE_PROVIDER,
	neutralModel,
	neutralProvider,
	type ProviderMap,
} from "../../protocol/provider-map.ts";
import { sameModel } from "../../protocol/thread-models.ts";
import { loadProviderMap } from "../../store/config.ts";
import { profileChildEnv, profileProviderMap, readProfiles, requireClaudePlugin } from "../../store/profiles.ts";
import type { DaemonPlugin } from "../context.ts";

/** Run `pi --list-models` (or a fake in tests): stdout on success, else an Error. */
export type ListModels = (command: string, env: NodeJS.ProcessEnv, args?: readonly string[]) => Promise<string>;

export interface ModelsPluginOptions {
	/** Default: run the Pi command. */
	listModels?: ListModels;
	/** How long an answer is reused. Default five minutes. */
	ttlMs?: number;
	/** Base environment. Default `process.env`. */
	env?: NodeJS.ProcessEnv;
	now?: () => number;
}

const runPiListModels: ListModels = (command, env, args = []) =>
	new Promise((resolve, reject) => {
		execFile(
			command,
			["--list-models", ...args],
			{ env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) reject(new Error(String(stderr).trim() || error.message));
				else resolve(String(stdout));
			},
		);
	});

/**
 * Only the Claude models of the provider that runs them, under the neutral name; everything else as it
 * is, all of it when the machine's map sends Claude to some other provider. Pure.
 */
export function oneClaude(models: AvailableModel[], provider: string): AvailableModel[] {
	if (neutralProvider(provider) !== CLAUDE_PROVIDER) return models;
	return models
		.filter((m) => neutralProvider(m.provider) !== CLAUDE_PROVIDER || m.provider === provider)
		.map((m) => (m.provider === provider ? { ...m, id: neutralModel(m.id), provider: neutralProvider(provider) } : m))
		.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}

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

		const mapOf = (profileId: string): ProviderMap =>
			profileProviderMap(ctx.paths, profileId, loadProviderMap(ctx.paths.configLocal), baseEnv);

		const load = async (profileId: string): Promise<ModelsListResult> => {
			const piBin = baseEnv[ENV.piBin];
			const command = piBin && piBin.length > 0 ? piBin : ctx.config().pi.command;
			try {
				const env = { ...baseEnv, ...profileChildEnv(ctx.paths, profileId, baseEnv), PI_OFFLINE: "1" };
				const claude = mapOf(profileId).providers?.[CLAUDE_PROVIDER] ?? CLAUDE_PROVIDER;
				const args = claude === CLAUDE_ACCOUNT_PROVIDER ? ["-e", requireClaudePlugin(baseEnv)] : [];
				return { models: oneClaude(parsePiModelTable(await listModels(command, env, args)), claude), profileId };
			} catch (error) {
				cache.delete(profileId); // do not keep a failure for five minutes
				const message = error instanceof Error ? error.message : String(error);
				const what = `pi --list-models failed: ${message}`;
				ctx.log.warn(`models.list: ${what}`);
				return { models: [], profileId, error: what };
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
		// An agent allows a model for its own threads (`thread_model_allow`): only one its profile runs.
		ctx.handlers.register("agent.allowThreadModel", async (params, h) => {
			if (h.conn.role !== "agent" || !h.conn.agentId) throw forbidden("only an agent may allow a model for itself");
			if (params.agentId !== undefined && params.agentId !== h.conn.agentId)
				throw forbidden("an agent may only change its own thread model allowlist");
			const agentId = h.conn.agentId;
			if (typeof params.model !== "string") throw invalidParams("model must be a string");
			// Stored by its neutral name, also when the agent named the provider that runs it.
			const ref = parseModelRef(neutralModel(params.model.trim()));
			if (!ref) throw invalidParams(`model must be provider/id, got "${params.model}"`);
			if (params.maxThinking !== undefined && !THINKING_LEVELS.includes(params.maxThinking as ThinkingLevel))
				throw invalidParams(`maxThinking must be one of ${THINKING_LEVELS.join(", ")}`);
			const before = ctx.store.getAgent(agentId);
			if (!before) throw notFound(`agent ${agentId}`);
			const profileId = before.profile ?? MAIN_PROFILE_ID;
			const hit = cache.get(profileId);
			let available = hit && now() - hit.at < ttlMs ? await hit.result : undefined;
			if (!available || available.error) {
				const result = load(profileId);
				cache.set(profileId, { at: now(), result });
				available = await result;
			}
			if (available.error) throw invalidParams(`cannot check the models of profile ${profileId}: ${available.error}`);
			// Allowed by its neutral name; the profile's login or the machine's map decides what runs it.
			// The list already names a Claude account's models `anthropic/…`.
			const map = mapOf(profileId);
			const listed = map.providers?.[CLAUDE_PROVIDER] === CLAUDE_ACCOUNT_PROVIDER && ref.provider === CLAUDE_PROVIDER;
			const runs = mapModelRef(
				ref,
				listed ? undefined : map,
				available.models.map((m) => m.id),
			).ref;
			const known = available.models.find((m) => m.provider === runs.provider && m.name === runs.id);
			if (!known) {
				// The same model id on another provider the profile has credentials for (e.g. pi-sub-anthropic).
				const elsewhere = available.models.filter((m) => m.name === ref.id).map((m) => m.id);
				throw invalidParams(
					`${formatModelRef(ref)} is not a model the agent's profile (${profileId}) can run${elsewhere.length ? `; available as ${elsewhere.join(", ")}` : "; see models.list"}`,
				);
			}
			// Read again after the await so a concurrent update is not overwritten.
			const agent = ctx.store.getAgent(agentId) as Agent;
			const list = [...(agent.threadAllowed ?? ctx.config().models.threadAllowed ?? [])];
			const at = list.findIndex((e) => sameModel(e.model, ref));
			const old = at >= 0 ? list[at] : undefined;
			if (old && old.maxThinking === params.maxThinking) return { agent, changed: false };
			const request = params.request?.replace(/\s+/g, " ").trim().slice(0, 500);
			const entry: ThreadModelChoice = {
				...(old ?? {}),
				model: ref,
				allowedBy: {
					agentId,
					name: agent.name,
					at: new Date().toISOString(),
					...(request ? { request } : {}),
				},
			};
			if (params.maxThinking !== undefined) entry.maxThinking = params.maxThinking;
			else delete entry.maxThinking;
			if (at >= 0) list[at] = entry;
			else list.push(entry);
			const next: Agent = { ...agent, threadAllowed: list, updatedAt: entry.allowedBy?.at ?? agent.updatedAt };
			ctx.store.saveAgent(next);
			ctx.log.info(`agent ${agentId} allowed ${formatModelRef(ref)} for its threads`);
			ctx.publish({ type: "agent.changed", agentId, change: "updated", agent: next, threadModelAllowed: entry });
			return { agent: next, changed: true };
		});
		return () => cache.clear();
	};
}

export const defaultModelsPlugin: DaemonPlugin = modelsPlugin();
