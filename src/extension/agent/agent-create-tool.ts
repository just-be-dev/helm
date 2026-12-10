/**
 * `agent_create`: an agent creates another agent when the user asks for a new long-lived area of
 * work. helmd's `agent.create` does the work (the same path as the user's: Drive from the
 * templates, digest, its own thread, the setup note), records the creator on the new agent, caps
 * creations at `AGENT_CREATES_PER_DAY` per agent, and refuses a name that is taken (an archived
 * agent's too). The profile is chosen the way Orchestrator chooses it for the user: an explicit one,
 * else the classifier's pick among described profiles, else the default.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { cachedCloudflareToken } from "../../daemon/settings/cloudflare-oauth.ts";
import { piAuthPath } from "../../daemon/settings/pi-auth.ts";
import { parseModelRef } from "../../protocol/config.ts";
import { AGENT_CREATES_PER_DAY, type AgentCreateParams } from "../../protocol/methods.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../../protocol/model.ts";
import { NoClassifier, PiRegistryClassifier, type RouteClassifier } from "../dispatch/classifier.ts";
import { chooseProfile } from "../dispatch/profile-choice.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

export const AGENT_CREATE_TOOL_NAME = "agent_create";

/** Builds the classifier for the profile choice; tests pass their own. */
export type ProfileClassifierFactory = (tool: ExtensionContext | undefined) => Promise<RouteClassifier>;

const cloudflareOAuth = cachedCloudflareToken(piAuthPath(process.env));

/** The router's classifier over this process's model registry, configured from helmd's config. */
export function defaultProfileClassifier(client: ClientSource): ProfileClassifierFactory {
	return async (tool) => {
		if (!tool?.modelRegistry) return new NoClassifier();
		const { config } = await (await client()).request("config.get", {});
		return new PiRegistryClassifier({
			registry: tool.modelRegistry,
			candidates: config.router.classifiers,
			timeoutMs: config.router.timeoutMs,
			cloudflareOAuth,
		});
	};
}

export function agentCreate(ctx: { client: ClientSource; profileClassifier?: ProfileClassifierFactory }) {
	const classifierFor = ctx.profileClassifier ?? defaultProfileClassifier(ctx.client);
	return defineHelmTool({
		name: AGENT_CREATE_TOOL_NAME,
		label: "Create agent",
		description: `Create a new agent: a long-lived agent that owns one area of work, with its own Drive, digest and threads, shown to the user like any agent. Use it when the user asks for a new long-lived area of work (a new project, a new standing responsibility) or clearly wants one; never to split your own work, which belongs in your threads. Check agent_list first: a name that exists, or belongs to an archived agent, is refused (ask the user to restore the archived one instead). At most ${AGENT_CREATES_PER_DAY} per agent in 24 hours.

The new agent starts with a [helm] message saying you created it, quoting \`userRequest\` and carrying your \`firstMessage\` as its brief. The user sees a line in Orchestrator saying you created it; tell them in your reply too.`,
		promptSnippet: "Create a new agent for a new long-lived area of work the user asked for",
		parameters: Type.Object({
			name: Type.String({
				description: "Display name, e.g. 'Malleable' (the same rules as the user's agents; its id is derived from it).",
			}),
			purpose: Type.String({
				description: "One or two sentences: what the new agent owns. The router's main signal.",
			}),
			projectDir: Type.Optional(
				Type.String({
					description:
						"Path of the project its threads work in: absolute, ~/…, or a bare name under the projects root. Helm creates it when missing.",
				}),
			),
			firstMessage: Type.Optional(
				Type.String({
					description:
						"Your brief for the new agent: what the user wants, what you know that it needs (it has seen none of your conversation), and what to do first.",
				}),
			),
			userRequest: Type.Optional(
				Type.String({
					description: "The user's request that led to it, word for word; quoted in the new agent's first message.",
				}),
			),
			profile: Type.Optional(
				Type.String({
					description:
						"Profile (whose account and credentials it runs on), by id or name. Only when the user named one; otherwise Helm picks it from the profiles' descriptions, else the default.",
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
						'Its own model as "provider/id", only when the user asked for one. Default: Helm\'s agent model.',
				}),
			),
			thinking: Type.Optional(stringEnum(THINKING_LEVELS, { description: "Its thinking level. Default: Helm's." })),
		}),
		async execute(_id, params, _signal, _update, tool) {
			const create: AgentCreateParams = { name: params.name, purpose: params.purpose };
			if (params.projectDir?.trim()) create.projectDir = params.projectDir.trim();
			if (params.firstMessage?.trim()) create.firstMessage = params.firstMessage.trim();
			if (params.userRequest?.trim()) create.userRequest = params.userRequest.trim();
			if (params.model?.trim()) {
				const model = parseModelRef(params.model.trim());
				if (!model) throw new Error(`model "${params.model}" is not "provider/id"`);
				create.model = model;
			}
			if (params.thinking) create.thinking = params.thinking as ThinkingLevel;
			const client = await ctx.client();
			const classifier = await classifierFor(tool).catch(() => new NoClassifier());
			const pick = await chooseProfile(
				client,
				classifier,
				{
					name: params.name,
					purpose: params.purpose,
					...(create.firstMessage ? { firstMessage: create.firstMessage } : {}),
				},
				params.profile?.trim() || undefined,
			);
			if (pick.profile) create.profile = pick.profile;
			if (pick.profileChoice) {
				create.profileChoice =
					pick.profileChoice.by === "user" ? { by: "user", reason: "named when it was created" } : pick.profileChoice;
			}
			const result = await callHelm(ctx.client, "agent.create", create);
			const a = result.agent;
			const lines = [
				`Created agent ${a.name} (id ${a.id})${a.profile ? `, profile ${a.profile}` : ""}${a.projectDir ? `, project ${a.projectDir}` : ""}.`,
				result.projectDirCreated ? `Helm created the project directory ${a.projectDir}.` : "",
				result.delivery
					? "Its first message is delivered; it sets itself up now."
					: "Its first message was not delivered yet.",
				"The user sees a line in Orchestrator; tell them in your reply too.",
			];
			return textResult(lines.filter(Boolean).join(" "), result);
		},
	});
}
