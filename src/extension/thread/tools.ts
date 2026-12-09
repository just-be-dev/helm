/**
 * The thread's tools: `report` (leave a write-up in the agent's Drive), `ask_agent`
 * (set the thread to needs_input with a question) and `artifact_publish` (shared with agents).
 * Guided review: `review_skeleton`, `review_guide` and `review_reply` (`review.*`).
 * All write Helm state, so they go through helmd (`thread.report`, `thread.ask`, `artifact.publish`).
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isAbsolute, resolve } from "node:path";
import { Type } from "typebox";
import {
	ARTIFACT_REPLY_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
	artifactPublish,
	artifactReply,
	SHARE_FILE_TOOL_NAME,
	shareFile,
} from "../agent/artifact-tool.ts";
import { MECHANICAL_KINDS, REVIEW_LIMITS, type ReviewSkeleton } from "../../protocol/review.ts";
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
	/** This thread's id (from `HELM_THREAD_ID`); omitted means "mine" for a thread connection. */
	threadId?: string;
}

function report(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: "report",
		label: "Report",
		description: `Save a write-up as a Markdown file in your agent's Drive (reports/), for material too long for your final message: detailed findings, research notes, an analysis, a list of failures with logs. (A deliverable the user should read or see, such as a design doc or a diagram, is an artifact: use artifact_publish.) Your agent is not told when you save it: Helm only lists the file's path under the report your agent gets when your turn ends.

So this does not replace your final message: still end your turn with a short report that says what the file holds and gives its path. Write the file for a reader who did not watch you work.`,
		promptSnippet: "Save a long write-up (findings, research, logs) to the agent's Drive",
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
		name: "ask_agent",
		label: "Ask agent",
		description: `Ask your agent a question you cannot answer yourself: a decision that is not yours (unclear requirement, a choice with real tradeoffs, a destructive or irreversible step, a change of scope) or something you lack (access, credentials, information only they have). Your thread is marked as waiting for input and the agent is told.

After calling ask_agent, stop working on what depends on the answer and end your turn with a short message that restates the question and the options you see. The answer arrives as your next message. Do not ask about things you can find out or reasonably decide yourself.`,
		promptSnippet: "Ask your agent for a decision you should not make yourself, then end your turn",
		parameters: Type.Object({
			question: Type.String({ description: "The question, with the options you see and what you recommend." }),
		}),
		async execute(_id, params) {
			const request: { question: string; threadId?: string } = { question: params.question };
			if (ctx.threadId) request.threadId = ctx.threadId;
			await callHelm(ctx.client, "thread.ask", request);
			return textResult(
				"Your agent has the question. End your turn now with a short message restating it; the answer arrives as your next message.",
				{ question: params.question },
			);
		},
	});
}

export const REVIEW_SKELETON_TOOL_NAME = "review_skeleton";
export const REVIEW_GUIDE_TOOL_NAME = "review_guide";
export const REVIEW_REPLY_TOOL_NAME = "review_reply";

/** Skeleton hunks the tool shows in full before it only lists ids (keeps a huge diff out of context). */
const SKELETON_EXCERPT_HUNKS = 200;

/** The skeleton as text: per file, every hunk id with its stats, mechanical tag and a short excerpt. */
export function formatSkeleton(skeleton: ReviewSkeleton): string {
	const t = skeleton.totals;
	const lines = [
		`Branch \`${skeleton.branch}\` against \`${skeleton.baseRef}\`: base ${skeleton.base.slice(0, 7)}, head ${skeleton.head}, ${skeleton.commits} commit${skeleton.commits === 1 ? "" : "s"}.`,
		`${t.files} files, ${t.hunks} hunks (+${t.added} -${t.removed}), ${t.mechanical} tagged mechanical.`,
		"",
	];
	let shown = 0;
	for (const file of skeleton.files) {
		const from = file.oldPath ? ` (from ${file.oldPath})` : "";
		lines.push(`## ${file.path}${from} [${file.status}] +${file.added} -${file.removed}`);
		for (const h of file.hunks) {
			const tag = h.mechanical ? ` mechanical:${h.mechanical}` : "";
			lines.push(`- ${h.id} +${h.added} -${h.removed}${tag}${h.header ? ` ${h.header}` : ""}`);
			if (!h.mechanical && shown < SKELETON_EXCERPT_HUNKS) {
				shown++;
				for (const e of h.excerpt) lines.push(`    ${e}`);
			}
		}
	}
	return lines.join("\n");
}

function reviewSkeleton(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: REVIEW_SKELETON_TOOL_NAME,
		label: "Review skeleton",
		description: `Get the deterministic skeleton of your branch for a review guide: the whole diff of your branch against its base (all commits together), every hunk with its id, line counts, a short excerpt, and the classifier's \`mechanical\` tag (generated, lockfile, snapshot, rename, whitespace, docs, repeated edits). Call it before review_guide; the guide references these hunk ids only.`,
		promptSnippet: "Get your branch's diff skeleton (hunk ids) before writing a review guide",
		parameters: Type.Object({}),
		async execute() {
			const request: { threadId?: string } = {};
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "review.skeleton", request);
			const text = `${formatSkeleton(result.skeleton)}\n\nPass head "${result.skeleton.head}" to review_guide.`;
			return textResult(text, {
				threadId: result.threadId,
				head: result.skeleton.head,
				totals: result.skeleton.totals,
			});
		},
	});
}

const HunkRefSchema = Type.Object({
	id: Type.String({ description: "A hunk id from review_skeleton." }),
	note: Type.Optional(Type.String({ description: "Optional short note shown above the hunk." })),
});

function reviewGuide(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: REVIEW_GUIDE_TOOL_NAME,
		label: "Review guide",
		description: `Submit the review guide for your branch: your story of the whole branch diff, which the user follows in the Helm app's review view. Call review_skeleton first and reference its hunk ids only (never paste diff text). helmd checks the guide against the real diff: every id must exist and appear once, at most ${REVIEW_LIMITS.groups} groups of at most ${REVIEW_LIMITS.hunksPerGroup} hunks, and a hunk the classifier did not tag mechanical cannot go into \`mechanical\`. Hunks you leave out land in an "Unassigned" group. When it is refused, the result lists every error: fix them and submit once more.`,
		promptSnippet: "Submit your branch's review guide (groups of hunk ids, overview, checks) before reporting it ready",
		parameters: Type.Object({
			head: Type.String({ description: "The head sha review_skeleton returned." }),
			title: Type.String({ description: `Short title (at most ${REVIEW_LIMITS.title} characters).` }),
			overview: Type.String({
				description: `Markdown, at most ${REVIEW_LIMITS.overview} characters: what was asked, what changed, what behaves differently, what to check.`,
			}),
			groups: Type.Array(
				Type.Object({
					id: Type.String({ description: 'Short id, e.g. "g1".' }),
					title: Type.String(),
					summary: Type.String({ description: "One sentence." }),
					attention: Type.Union([Type.Literal("judgment"), Type.Literal("skim")]),
					risk: Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
					why: Type.String({
						description: `Markdown, the reason for the risk (at most ${REVIEW_LIMITS.why} characters).`,
					}),
					hunks: Type.Array(HunkRefSchema),
				}),
				{ description: "Groups by meaning, ordered by review leverage, the core change first." },
			),
			mechanical: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String(),
						reason: Type.String({ description: 'e.g. "40 files: identical rename".' }),
						kind: Type.Union(MECHANICAL_KINDS.map((k) => Type.Literal(k))),
						hunks: Type.Array(Type.String()),
						sample: Type.Array(Type.String(), { description: "A few ids from hunks to spot-check." }),
					}),
					{ description: "Optional: mechanical hunks you leave out are grouped by kind automatically." },
				),
			),
			checks: Type.Optional(
				Type.Array(Type.String(), { description: 'Checks you ran and their results, e.g. "mise run check passed".' }),
			),
		}),
		async execute(_id, params) {
			const { head, ...guide } = params;
			const request: { guide: unknown; head: string; threadId?: string } = { guide, head };
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "review.submitGuide", request);
			const warnings = result.warnings.length ? `\nWarnings:\n${result.warnings.map((w) => `- ${w}`).join("\n")}` : "";
			if (!result.accepted)
				return textResult(
					`Review guide refused. Fix these and call review_guide once more:\n${result.errors.map((e) => `- ${e}`).join("\n")}${warnings}`,
					result,
				);
			return textResult(
				`Review guide stored for head ${result.head.slice(0, 7)}: ${result.link}. Mention this link in your report.${warnings}`,
				{ accepted: true, threadId: result.threadId, head: result.head, link: result.link, warnings: result.warnings },
			);
		},
	});
}

function reviewReply(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: REVIEW_REPLY_TOOL_NAME,
		label: "Reply on review",
		description: `Answer a question the user left as a review comment on your branch (a "[helm] The user left … review comment" message; each comment's id is in brackets). The answer shows under the comment in the Helm app's review view. A comment that asks for a change is addressed on the branch instead; reply only when it asks something, or to say briefly how you addressed it.`,
		promptSnippet: "Answer the user's question on a review comment, shown under the comment",
		parameters: Type.Object({
			commentId: Type.String({ description: "The comment id, from the message that carried it." }),
			text: Type.String({ description: "Your answer, in markdown." }),
		}),
		async execute(_id, params) {
			const request: { commentId: string; text: string; threadId?: string } = {
				commentId: params.commentId,
				text: params.text,
			};
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "review.reply", request);
			return textResult(`Replied to review comment ${params.commentId}; the user sees it under the comment.`, result);
		},
	});
}

const PROGRESS_TOOL_NAME = "progress";

/** `progress`: a one-line status the user sees in the Helm app while the thread works (`thread.progress`). */
function progress(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: PROGRESS_TOOL_NAME,
		label: "Progress",
		description: `Show the user a one-line status of your work in the Helm app, e.g. "plan made: 3 files to change", "first build green", "tests green, taking screenshot". Optionally attach an image (a first screenshot), shown as a thumbnail. Only the latest line is kept.

Call it at milestones (plan made, first build green, tests green, screenshot taken), not for every step. It is for the user only: your agent is not woken or told, so it does not replace your final report.`,
		promptSnippet: "Show the user a one-line progress status (optionally a screenshot) at milestones",
		parameters: Type.Object({
			text: Type.String({ description: 'One short line, e.g. "tests green, taking screenshot".' }),
			image: Type.Optional(
				Type.String({
					description: "An image file (png, jpeg, gif, webp), relative to your working directory or absolute.",
				}),
			),
		}),
		async execute(_id, params, _signal, _update, tool) {
			const request: { text: string; image?: string; threadId?: string } = { text: params.text };
			if (params.image !== undefined) {
				request.image = isAbsolute(params.image) ? params.image : resolve(tool?.cwd ?? process.cwd(), params.image);
			}
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "thread.progress", request);
			return textResult(`Progress shown to the user: ${result.progress.text}`, result);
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
		progress(ctx),
		proposeCommand(ctx),
		historySearch(ctx, "thread"),
		historyRead(ctx),
		reviewSkeleton(ctx),
		reviewGuide(ctx),
		reviewReply(ctx),
	] as unknown as ToolDefinition[];
}

export const THREAD_TOOL_NAMES = [
	"report",
	"ask_agent",
	ARTIFACT_TOOL_NAME,
	ARTIFACT_REPLY_TOOL_NAME,
	SHARE_FILE_TOOL_NAME,
	PROGRESS_TOOL_NAME,
	COMMAND_TOOL_NAME,
	HISTORY_SEARCH_TOOL_NAME,
	HISTORY_READ_TOOL_NAME,
	REVIEW_SKELETON_TOOL_NAME,
	REVIEW_GUIDE_TOOL_NAME,
	REVIEW_REPLY_TOOL_NAME,
] as const;
