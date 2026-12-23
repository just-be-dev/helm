/**
 * What on a profile still runs on a provider: its agents' own models, their thread defaults and
 * thread model lists, open threads and tasks, and the helper calls made on the profile's login.
 * A login problem lives only as long as something here names its provider (`auth-health.ts`), and
 * the app shows these names beside it.
 */

import { MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import { loadProviderMap } from "../../store/config.ts";
import { missingModelLogin, profileProviderMap } from "../../store/profiles.ts";
import type { DaemonContext } from "../context.ts";

const THREAD_KINDS = ["coding", "simple", "trivial"] as const;

/** The users of any of `providers` on the profile, as short names; empty: nothing needs them. */
export function providerUsers(
	ctx: DaemonContext,
	env: NodeJS.ProcessEnv,
	profileId: string,
	providers: ReadonlySet<string>,
): string[] {
	const agents = ctx.store.listAgents().filter((a) => (a.profile ?? MAIN_PROFILE_ID) === profileId);
	if (agents.length === 0) return [];
	const map = loadProviderMap(ctx.paths.configLocal);
	const mapped = profileProviderMap(ctx.paths, profileId, map, env).providers ?? {};
	// A model runs on its provider, or on the one this machine maps it to.
	const uses = (provider: string): boolean => providers.has(provider) || providers.has(mapped[provider] ?? provider);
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

	// Helper calls run on the login of the agent they are about.
	const providerOf = (model: string): string => model.split("/")[0] ?? model;
	const activity = config.models.activity;
	if (activity) {
		const missing = (p: string): boolean => missingModelLogin(ctx.paths, profileId, p, map, env) !== undefined;
		const first = providerOf(activity);
		const fallback = providerOf(config.models.thread.trivial);
		// Without a login for its model a summary falls back to the trivial thread model.
		const tried = !missing(first) ? [first] : missing(fallback) ? [first, fallback] : [fallback];
		if (tried.some(uses)) users.push("activity summaries (Helper models)");
	}
	if (config.recentWork.enabled) {
		const own = config.recentWork.model;
		if (uses(providerOf(own || config.compaction.model)))
			users.push(`recent work summaries (${own ? "recentWork.model" : "compaction.model"})`);
	}
	return users;
}
