/**
 * The background summary call: the configured cheap model through Pi's model registry (the
 * child's own credentials), the session's model when that one is not available.
 */

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "../../protocol/config.ts";
import type { SummaryRequest, SummaryResult } from "./controller.ts";
import { buildSummaryPrompt, hasTemplate, SUMMARY_SYSTEM_PROMPT, TEMPLATE_NUDGE } from "./prompt.ts";

/** What the summariser needs from Pi's ExtensionContext. */
export interface SummaryContext {
	model: Model<Api> | undefined;
	modelRegistry: {
		find(provider: string, modelId: string): Model<Api> | undefined;
		complete(
			model: Model<Api>,
			context: { systemPrompt?: string; messages: unknown[] },
			options?: { maxTokens?: number; signal?: AbortSignal },
		): Promise<AssistantMessage>;
	};
}

const MAX_SUMMARY_TOKENS = 8192;
/** Characters per token assumed when fitting the transcript into the summary model's window. */
const CHARS_PER_TOKEN = 3.5;

export function resolveSummaryModel(ctx: SummaryContext, configured: string): Model<Api> | undefined {
	const ref = parseModelRef(configured);
	const found = ref ? ctx.modelRegistry.find(ref.provider, ref.id) : undefined;
	return found ?? ctx.model;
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

function addUsage(a: unknown, b: unknown): unknown {
	if (!a) return b;
	if (!b) return a;
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	const out: Record<string, unknown> = { ...x };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
		if (typeof x[key] === "number" && typeof y[key] === "number") out[key] = (x[key] as number) + (y[key] as number);
	}
	const cx = x.cost as Record<string, number> | undefined;
	const cy = y.cost as Record<string, number> | undefined;
	if (cx && cy) {
		const cost: Record<string, number> = { ...cx };
		for (const key of Object.keys(cx)) if (typeof cy[key] === "number") cost[key] = (cx[key] ?? 0) + cy[key];
		out.cost = cost;
	}
	return out;
}

/** Write a summary. Throws on failure (the controller counts it). */
export async function summarizeWithModel(ctx: SummaryContext, request: SummaryRequest): Promise<SummaryResult> {
	const model = resolveSummaryModel(ctx, request.model);
	if (!model) throw new Error(`no summary model (${request.model} not found and the session has none)`);
	const window = typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : 200_000;
	const budgetTokens = Math.max(20_000, window - MAX_SUMMARY_TOKENS - 8_000 - 4_000);
	// SAFETY: the controller passes the messages of Pi's session projection (AgentMessage[]).
	const transcript = serializeConversation(convertToLlm(request.messages as Parameters<typeof convertToLlm>[0]));
	const prompt: { role: CompactionPromptRole; previousSummary?: string; conversation: string } = {
		role: request.role,
		conversation: fitTranscript(transcript, Math.floor(budgetTokens * CHARS_PER_TOKEN)),
	};
	if (request.previousSummary) prompt.previousSummary = request.previousSummary;
	const user = {
		role: "user" as const,
		content: [{ type: "text" as const, text: buildSummaryPrompt(prompt) }],
		timestamp: Date.now(),
	};
	const messages: unknown[] = [user];
	const options = { maxTokens: MAX_SUMMARY_TOKENS, signal: request.signal };
	let reply = await ctx.modelRegistry.complete(model, { systemPrompt: SUMMARY_SYSTEM_PROMPT, messages }, options);
	let usage: unknown = reply.usage;
	let problem = failure(reply);
	if (problem) throw new Error(problem);
	let text = textOf(reply);
	if (!hasTemplate(text)) {
		messages.push(reply, { role: "user", content: [{ type: "text", text: TEMPLATE_NUDGE }], timestamp: Date.now() });
		reply = await ctx.modelRegistry.complete(model, { systemPrompt: SUMMARY_SYSTEM_PROMPT, messages }, options);
		usage = addUsage(usage, reply.usage);
		problem = failure(reply);
		if (problem) throw new Error(problem);
		text = textOf(reply);
		if (!hasTemplate(text)) throw new Error("the summary did not follow the template twice");
	}
	return { summary: text, model: `${model.provider}/${model.id}`, usage };
}

type CompactionPromptRole = SummaryRequest["role"];
