/**
 * What on a profile still runs on a provider: its agents' own models, their thread defaults and
 * thread model lists, open threads and tasks, and the helper calls made on the profile's login.
 * A login problem lives only as long as something here names its provider (`auth-health.ts`), and
 * the app shows these names beside it.
 */

import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import { parseModelRef } from "../../protocol/config.ts";
import { loadProviderMap } from "../../store/config.ts";
import { profileProviderMap } from "../../store/profiles.ts";
import type { DaemonContext } from "../context.ts";
import { profileHasLogin } from "../side-models.ts";

const THREAD_KINDS = ["coding", "simple", "trivial"] as const;

/**
 * The users of any of `providers` on the profile, as short names; empty: nothing needs them.
 * `missing`: the profile has no login for them (not an expired or rejected one).
 */
export function providerUsers(
	ctx: DaemonContext,
	env: NodeJS.ProcessEnv,
	profileId: string,
	providers: ReadonlySet<string>,
	missing: boolean,
): string[] {
	const agents = ctx.store.listAgents().filter((a) => (a.profile ?? MAIN_PROFILE_ID) === profileId);
	if (agents.length === 0) return [];
	const map = loadProviderMap(ctx.paths.configLocal);
	const mapped = profileProviderMap(ctx.paths, profileId, map, env).providers ?? {};
	// A model runs on its provider, or on the one this machine maps it to.
	const uses = (provider: string): boolean => providers.has(provider) || providers.has(mapped[provider] ?? provider);
	const usesModel = (model: string): boolean => uses(parseModelRef(model)?.provider ?? model);
	const config = ctx.config();
	const users: string[] = [];

	for (const agent of agents) {
		if (uses(agent.model.provider)) users.push(agent.id);
		const kinds = THREAD_KINDS.filter((kind) => uses(agent.threadModels[kind].provider));
		if (kinds.length > 0) users.push(`${agent.id} thread defaults (${kinds.join(", ")})`);
		const allowed = agent.threadAllowed ?? config.models.threadAllowed ?? [];
		if (allowed.some((entry) => uses(entry.model.provider))) users.push(`${agent.id} thread model list`);
		for (const thread of ctx.store.listThreads({ agentId: agent.id, role: "thread" }))
			if (uses(thread.model.provider)) users.push(thread.id);
		for (const task of ctx.store.listTasks({ agentId: agent.id }))
			if ((task.status === "pending" || task.status === "active") && task.model && uses(task.model.provider))
				users.push(`task ${task.id}`);
	}

	// Helper calls run on the login of the agent they are about, on their first model it has a login
	// for (`side-models.ts`). A model whose login is missing is skipped there, so it does not count;
	// the last resort is the agent's or thread's own model, listed above.
	const hasLogin = profileHasLogin(ctx, profileId, env);
	const { models, compaction, recentWork } = config;
	const helper = (label: string, ...tried: string[]): void => {
		const first = tried.find((m) => hasLogin(m) && !(missing && usesModel(m)));
		if (first !== undefined && usesModel(first)) users.push(label);
	};
	if (models.activity) helper("activity summaries (Helper models)", models.activity, models.thread.trivial);
	helper("UI questions (Helper models)", models.question);
	if (compaction.enabled) helper("compaction (compaction.model)", compaction.model);
	if (recentWork.enabled) {
		if (recentWork.model) helper("recent work summaries (recentWork.model)", recentWork.model);
		else helper("recent work summaries (compaction.model)", compaction.model);
	}
	return users;
}
