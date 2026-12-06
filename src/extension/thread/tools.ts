/**
 * The crew thread's tools: `report` (leave a write-up in the agent's Drive), `ask_captain`
 * (set the thread to needs_input with a question) and `artifact_publish` (shared with agents).
 * All write Helm state, so they go through helmd (`thread.report`, `thread.ask`, `artifact.publish`).
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	ARTIFACT_REPLY_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
	artifactPublish,
	artifactReply,
	SHARE_FILE_TOOL_NAME,
	shareFile,
} from "../agent/artifact-tool.ts";
import { COMMAND_TOOL_NAME, proposeCommand } from "../agent/command-tool.ts";
import { type ClientSource, callHelm, defineHelmTool, textResult } from "../agent/tool-kit.ts";
import {
	HISTORY_READ_TOOL_NAME,
	HISTORY_SEARCH_TOOL_NAME,
	historyRead,
	historySearch,
} from "../shared/history-tools.ts";

export interface ThreadToolContext {
	client: ClientSource;
	/** This thread's id (from `HELM_THREAD_ID`); omitted means "mine" for a crew connection. */
	threadId?: string;
}

function report(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: "report",
		label: "Report",
		description: `Save a write-up as a Markdown file in your captain's Drive (reports/), for material too long for your final message: detailed findings, research notes, an analysis, a list of failures with logs. (A deliverable the user should read or see, such as a design doc or a diagram, is an artifact: use artifact_publish.) Your captain is not told when you save it: Helm only lists the file's path under the report your captain gets when your turn ends.

So this does not replace your final message: still end your turn with a short report that says what the file holds and gives its path. Write the file for a reader who did not watch you work.`,
		promptSnippet: "Save a long write-up (findings, research, logs) to the captain's Drive",
		parameters: Type.Object({
			title: Type.String({ description: 'Short title, e.g. "Flaky e2e test: root cause".' }),
			body: Type.String({ description: "The report, in Markdown." }),
		}),
		async execute(_id, params) {
			const request: { title: string; body: string; threadId?: string } = { title: params.title, body: params.body };
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "thread.report", request);
			return textResult(`Report saved to ${result.path}. Mention this path in your final message.`, result);
		},
	});
}

function askAgent(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: "ask_captain",
		label: "Ask captain",
		description: `Ask your captain a question you cannot answer yourself: a decision that is not yours (unclear requirement, a choice with real tradeoffs, a destructive or irreversible step, a change of scope) or something you lack (access, credentials, information only they have). Your thread is marked as waiting for input and the captain is told.

After calling ask_captain, stop working on what depends on the answer and end your turn with a short message that restates the question and the options you see. The answer arrives as your next message. Do not ask about things you can find out or reasonably decide yourself.`,
		promptSnippet: "Ask your captain for a decision you should not make yourself, then end your turn",
		parameters: Type.Object({
			question: Type.String({ description: "The question, with the options you see and what you recommend." }),
		}),
		async execute(_id, params) {
			const request: { question: string; threadId?: string } = { question: params.question };
			if (ctx.threadId) request.threadId = ctx.threadId;
			await callHelm(ctx.client, "thread.ask", request);
			return textResult(
				"Your captain has the question. End your turn now with a short message restating it; the answer arrives as your next message.",
				{ question: params.question },
			);
		},
	});
}

export function threadTools(ctx: ThreadToolContext): ToolDefinition[] {
	// SAFETY: each definition is fully typed by defineHelmTool; the array only erases the per-tool parameter types.
	return [
		report(ctx),
		askAgent(ctx),
		artifactPublish(ctx),
		artifactReply(ctx),
		shareFile(ctx),
		proposeCommand(ctx),
		historySearch(ctx, "thread"),
		historyRead(ctx),
	] as unknown as ToolDefinition[];
}

export const THREAD_TOOL_NAMES = [
	"report",
	"ask_captain",
	ARTIFACT_TOOL_NAME,
	ARTIFACT_REPLY_TOOL_NAME,
	SHARE_FILE_TOOL_NAME,
	COMMAND_TOOL_NAME,
	HISTORY_SEARCH_TOOL_NAME,
	HISTORY_READ_TOOL_NAME,
] as const;
