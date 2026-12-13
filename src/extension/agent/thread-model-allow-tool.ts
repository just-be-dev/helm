/**
 * `thread_model_allow`: an agent adds a model the user explicitly asked for to its own thread
 * allowlist. helmd's `agent.allowThreadModel` checks the model against the agent's profile
 * (`models.list`), records who added it, and publishes the change so Orchestrator shows a line.
 */

import { Type } from "typebox";
import { formatModelRef } from "../../protocol/config.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "../../protocol/model.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

export const THREAD_MODEL_ALLOW_TOOL_NAME = "thread_model_allow";

export function threadModelAllow(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: THREAD_MODEL_ALLOW_TOOL_NAME,
		label: "Allow thread model",
		description: `Add a model to your own thread model allowlist, so thread_start and thread_send can use it. Use it ONLY when the user explicitly asked in this conversation for that model (or a model by name or family, e.g. "use Fable for the review"); never on your own judgment, and never to get around a refusal. Otherwise ask the user with a needs-you item to change the list with /agent set. The model must be one your profile can run; when the same model exists on several providers, pick the one the error or models list names as available. The user sees a line in Orchestrator and can remove it with /agent set --disallow; mention it in your reply.`,
		promptSnippet: "Allow a model the user explicitly asked for on your own thread allowlist",
		parameters: Type.Object({
			model: Type.String({ description: 'The model as "provider/id", e.g. "pi-sub-anthropic/claude-fable-5-2".' }),
			maxThinking: Type.Optional(
				stringEnum(THINKING_LEVELS, { description: "Highest thinking level threads may use with it. Default: any." }),
			),
			userRequest: Type.String({ description: "The user's words that asked for this model, word for word." }),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "agent.allowThreadModel", {
				model: params.model.trim(),
				...(params.maxThinking ? { maxThinking: params.maxThinking as ThinkingLevel } : {}),
				...(params.userRequest?.trim() ? { request: params.userRequest.trim() } : {}),
			});
			const entry = result.agent.threadAllowed?.find((e) => formatModelRef(e.model) === params.model.trim());
			const cap = entry?.maxThinking ? ` (max thinking ${entry.maxThinking})` : "";
			const text = result.changed
				? `Allowed ${params.model.trim()}${cap} for your threads. The user sees a line in Orchestrator; tell them in your reply too.`
				: `${params.model.trim()} was already allowed with that cap; nothing changed.`;
			return textResult(text, result);
		},
	});
}
