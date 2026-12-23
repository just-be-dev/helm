/**
 * The background summary call: the configured cheap model through Pi's model registry (the
 * child's own credentials), the session's model when that one is not available or the child's
 * profile has no login for it. Never another profile's login.
 */

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "../../protocol/config.ts";
import { mapModelRef, type ProviderMap } from "../../protocol/provider-map.ts";
import { loadProviderMap, readPiModelsCache } from "../../store/config.ts";
import { helmPaths } from "../../store/paths.ts";
import { childProfileId, PI_AGENT_DIR_ENV, profileProviderMap } from "../../store/profiles.ts";
import type { SummaryRequest, SummaryResult } from "./controller.ts";
import { addUsage } from "./plan.ts";
import {
	buildSummaryPrompt,
	capSummary,
	cleanPointers,
	hasTemplate,
	lengthNudge,
	pointersOf,
	SUMMARY_MAX_TOKENS,
	SUMMARY_SYSTEM_PROMPT,
	summaryTokens,
	TEMPLATE_NUDGE,
} from "./prompt.ts";

/** What the summariser needs from Pi's ExtensionContext. */
export interface SummaryContext {
	model: Model<Api> | undefined;
	modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		/** Whether the child's Pi directory has a login or key for the model's provider. */
		hasConfiguredAuth(model: Model<Api>): boolean;
		complete(
			model: Model<Api>,
			context: { systemPrompt?: string; messages: unknown[] },
			options?: { maxTokens?: number; signal?: AbortSignal },
		): Promise<AssistantMessage>;
	};
}

/** Output limit of the summary call: room for the capped summary plus slack (the cap is enforced after). */
const MAX_SUMMARY_TOKENS = 4096;
/** Characters per token assumed when fitting the transcript into the summary model's window. */
const CHARS_PER_TOKEN = 3.5;

export function resolveSummaryModel(
	ctx: SummaryContext,
	configured: string,
	map?: ProviderMap,
): Model<Api> | undefined {
	const parsed = parseModelRef(configured);
	const ref = parsed ? mapModelRef(parsed, map, map?.providers ? readModelsCache() : undefined).ref : undefined;
	const found = ref ? ctx.modelRegistry.find(ref.provider, ref.id) : undefined;
	return found && ctx.modelRegistry.hasConfiguredAuth(found) ? found : (ctx.model ?? found);
}

/** This machine's provider map as it applies to this child's profile, or none when Helm's home cannot be read. */
function machineProviderMap(): ProviderMap | undefined {
	try {
		const paths = helmPaths();
		const dir = process.env[PI_AGENT_DIR_ENV];
		const profile = childProfileId(paths, dir ? { [PI_AGENT_DIR_ENV]: dir } : undefined);
		return profileProviderMap(paths, profile, loadProviderMap(paths.configLocal));
	} catch {
		return undefined;
	}
}

function readModelsCache(): string[] | undefined {
	try {
		return readPiModelsCache(helmPaths().piModelsCache);
	} catch {
		return undefined;
	}
}

/** Keep the newest part of a transcript that is too long for the summary model. */
export function fitTranscript(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const cut = text.length - maxChars;
	const nextLine = text.indexOf("\n", cut);
	const start = nextLine >= 0 && nextLine - cut < 2000 ? nextLine + 1 : cut;
	return `[... ${start} earlier characters of the conversation omitted ...]\n${text.slice(start)}`;
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

function failure(message: AssistantMessage): string | undefined {
	if (message.stopReason === "error") return message.errorMessage ?? "the summary model failed";
	if (message.stopReason === "aborted") return "aborted";
	return undefined;
}

/** Write a summary. Throws on failure (the controller counts it). */
export async function summarizeWithModel(ctx: SummaryContext, request: SummaryRequest): Promise<SummaryResult> {
	const model = resolveSummaryModel(ctx, request.model, machineProviderMap());
	if (!model) throw new Error(`no summary model (${request.model} not found and the session has none)`);
	const window = typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : 200_000;
	const budgetTokens = Math.max(20_000, window - MAX_SUMMARY_TOKENS - 8_000 - 4_000);
	const { transcript, refs } = serializeWithRefs(request);
	const prompt: { role: CompactionPromptRole; previousSummary?: string; conversation: string; pointers: boolean } = {
		role: request.role,
		conversation: fitTranscript(transcript, Math.floor(budgetTokens * CHARS_PER_TOKEN)),
		pointers: refs.size > 0,
	};
	if (request.previousSummary) {
		prompt.previousSummary = request.previousSummary;
		for (const p of pointersOf(request.previousSummary)) refs.add(p.ref);
	}
	const user = {
		role: "user" as const,
		content: [{ type: "text" as const, text: buildSummaryPrompt(prompt) }],
		timestamp: Date.now(),
	};
	const messages: unknown[] = [user];
	const options = { maxTokens: MAX_SUMMARY_TOKENS, signal: request.signal };
	let usage: unknown;
	let last: AssistantMessage | undefined;
	const ask = async (followUp?: { reply: AssistantMessage; text: string }): Promise<string> => {
		if (followUp)
			messages.push(followUp.reply, {
				role: "user",
				content: [{ type: "text", text: followUp.text }],
				timestamp: Date.now(),
			});
		const reply = await ctx.modelRegistry.complete(model, { systemPrompt: SUMMARY_SYSTEM_PROMPT, messages }, options);
		usage = addUsage(usage, reply.usage);
		const problem = failure(reply);
		if (problem) throw new Error(problem);
		last = reply;
		return textOf(reply);
	};
	let text = await ask();
	if (!hasTemplate(text)) {
		text = await ask({ reply: last!, text: TEMPLATE_NUDGE });
		if (!hasTemplate(text)) throw new Error("the summary did not follow the template twice");
	}
	text = cleanPointers(text, refs.size > 0 ? refs : undefined);
	const tokens = summaryTokens(text);
	if (tokens > SUMMARY_MAX_TOKENS) {
		// One request to shorten it; the hard cap below holds either way.
		const shorter = cleanPointers(
			await ask({ reply: last!, text: lengthNudge(tokens) }),
			refs.size > 0 ? refs : undefined,
		);
		if (hasTemplate(shorter) && shorter.length < text.length) text = shorter;
	}
	return { summary: capSummary(text), model: `${model.provider}/${model.id}`, usage };
}

/**
 * The transcript with each session entry's history ref before its messages (`[ref helm-102:3f9a1c0e]`),
 * when the request names the history thread; the plain transcript otherwise. Also the refs it shows.
 */
export function serializeWithRefs(request: Pick<SummaryRequest, "messages" | "entryIds" | "historyThreadId">): {
	transcript: string;
	refs: Set<string>;
} {
	// SAFETY: the controller passes the messages of Pi's session projection (AgentMessage[]).
	const serialize = (messages: unknown[]) =>
		serializeConversation(convertToLlm(messages as Parameters<typeof convertToLlm>[0]));
	const refs = new Set<string>();
	const ids = request.entryIds;
	if (!request.historyThreadId || !ids || ids.length !== request.messages.length)
		return { transcript: serialize(request.messages), refs };
	const parts: string[] = [];
	let i = 0;
	while (i < request.messages.length) {
		const id = ids[i]!;
		let j = i;
		while (j < request.messages.length && ids[j] === id) j++;
		const text = serialize(request.messages.slice(i, j));
		if (text.trim()) {
			const ref = `${request.historyThreadId}:${id}`;
			refs.add(ref);
			parts.push(`[ref ${ref}]\n${text}`);
		}
		i = j;
	}
	return { transcript: parts.join("\n\n"), refs };
}

type CompactionPromptRole = SummaryRequest["role"];
