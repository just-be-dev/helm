/**
 * The thread's tools: `report` (leave a write-up in the agent's Drive), `ask_agent`
 * (set the thread to needs_input with a question) and `artifact_publish` (shared with agents).
 * Guided review: `review_skeleton`, `review_guide` and `review_reply` (`review.*`).
 * All write Helm state, so they go through helmd (`thread.report`, `thread.ask`, `artifact.publish`).
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";
import {
	ARTIFACT_REPLY_TOOL_NAME,
	ARTIFACT_TOOL_NAME,
	artifactPublish,
	artifactReply,
	SHARE_FILE_TOOL_NAME,
	shareFile,
} from "../agent/artifact-tool.ts";
import { MECHANICAL_KINDS, REVIEW_FILE_LIMITS, REVIEW_LIMITS, type ReviewSkeleton } from "../../protocol/review.ts";
import { BACKGROUND_TOOL_NAMES, backgroundTools } from "../shared/background-tools.ts";
import { COMMAND_TOOL_NAME, proposeCommand } from "../agent/command-tool.ts";
import { PULL_REQUEST_TOOL_NAME, pullRequestTool } from "../agent/pull-request-tool.ts";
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
	/** The agent's Drive (a relative `film` of artifact_publish is in it). */
	drivePath?: () => Promise<string>;
}

function report(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: "report",
		label: "Report",
		description: `Save a Markdown write-up too long for your final message (findings, research notes, failure logs) in your agent's Drive (reports/). Your agent is not told: Helm lists the file's path under the report your agent gets when your turn ends, so still end your turn with a short report naming the file. A deliverable for the user is an artifact (artifact_publish) instead.`,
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
		description: `Ask your agent for a decision that is not yours (unclear requirement, real tradeoffs, a destructive or irreversible step, a change of scope) or for something you lack (access, credentials). Marks your thread as waiting for input. Then stop work that depends on it and end your turn restating the question and the options; the answer is your next message. Do not ask what you can find out or decide yourself.`,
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

/** A skeleton text longer than this goes to a file; the tool returns its path and a summary. */
export const SKELETON_INLINE_MAX = 12_000;
/** Files the summary of a skeleton written to a file lists. */
const SKELETON_SUMMARY_FILES = 40;

/** The short form of a big skeleton: header, then per file its hunk counts (no ids, no excerpts). */
export function summarizeSkeleton(skeleton: ReviewSkeleton, text: string, path: string): string {
	const [first = "", second = ""] = text.split("\n", 2);
	const lines = [
		first,
		second,
		"",
		`The full skeleton (every hunk id with excerpts, ${text.length} characters) is in ${path}: read it in parts with offset/limit, or grep it for ids.`,
		"",
	];
	for (const file of skeleton.files.slice(0, SKELETON_SUMMARY_FILES)) {
		const mech = file.hunks.filter((h) => h.mechanical).length;
		const n = file.hunks.length;
		lines.push(
			`- ${file.path} [${file.status}] +${file.added} -${file.removed}, ${n} hunk${n === 1 ? "" : "s"}${mech ? ` (${mech} mechanical)` : ""}`,
		);
	}
	if (skeleton.files.length > SKELETON_SUMMARY_FILES)
		lines.push(`- … ${skeleton.files.length - SKELETON_SUMMARY_FILES} more files`);
	return lines.join("\n");
}

function reviewSkeleton(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: REVIEW_SKELETON_TOOL_NAME,
		label: "Review skeleton",
		description: `Your branch's whole diff against its base as hunk ids, line counts, short excerpts and \`mechanical\` tags. Call it before review_guide, which references these ids only.`,
		parameters: Type.Object({}),
		async execute() {
			const request: { threadId?: string } = {};
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "review.skeleton", request);
			const full = formatSkeleton(result.skeleton);
			const tail = `\n\nPass head "${result.skeleton.head}" to review_guide. For a big guide, write it to a file and pass its path.`;
			const details = { threadId: result.threadId, head: result.skeleton.head, totals: result.skeleton.totals };
			if (full.length <= SKELETON_INLINE_MAX) return textResult(full + tail, details);
			// Not Helm state: a scratch copy for the thread to read in parts, outside its worktree.
			const dir = join(tmpdir(), "helm-review");
			mkdirSync(dir, { recursive: true });
			const path = join(dir, `${result.threadId}-${result.skeleton.head.slice(0, 12)}-skeleton.md`);
			writeFileSync(path, `${full}\n`);
			return textResult(summarizeSkeleton(result.skeleton, full, path) + tail, { ...details, path });
		},
	});
}

const HunkRefSchema = Type.Object({
	id: Type.String({ description: "A hunk id from review_skeleton." }),
	note: Type.Optional(Type.String({ description: "Optional short note shown above the hunk." })),
	notes: Type.Optional(
		Type.Array(
			Type.Object({
				line: Type.Number({ description: "A new-side line number inside the hunk." }),
				text: Type.String({ description: "Markdown, drawn under that line." }),
			}),
			{ description: "Optional notes on single lines of the hunk." },
		),
	),
});

/**
 * How to write a guide a cold reader can follow: scenarios first, real names, verified claims,
 * and the visual picked by what changed (the app draws the mermaid types named here natively).
 */
export const REVIEW_WRITING_GUIDANCE = `Writing the guide:
- Scenarios first. Name the 1–3 things a user or caller does that behave differently, with before and after for each; the overview leads with them in plain sentences, then what to check.
- Each group's why says in one sentence, for a reader new to the code, why the group exists; then the risk. The first group holds the entry point.
- Keep the decisions the task or user made: "decided: X, because Y".
- Use the real function, file and type names; label anything not built *proposed*.
- Verify every claim against the code before you write it; name what you did not check in \`checks\`.
- Scope honestly: say what the branch does not do. Do not invent risks.
- Write [[path#symbol]] (or [[path]]) where the prose names a changed function or file: it becomes a link to its hunk. Refs that land nowhere come back as warnings.
- Put a remark about one line in a line note (\`notes: [{ line, text }]\`, line a new-side number inside the hunk; in a file, \`  - L42: text\` under the hunk) rather than in the hunk's note: a subtle condition, a magic number, a line easy to miss.

Pick the visual by what changed, or none:
- behavior along a code path (bug fix, new validation, changed control flow): a \`\`\`callstack diff [<scenario>] block, one per scenario: the calls as a tree (├── └── │), each row starting with + (added), - (removed) or a space (unchanged), an optional "# comment", and [[path#symbol]] on a row to make it a click to that function's hunk (helmd warns when a ref does not resolve); at most 12 rows;
- a change that crosses processes (protocol, mail, sync; app ↔ helmd ↔ pi child ↔ store): a \`\`\`services [<scenario>] block: \`participant <id> "Label"\` lines (at most 5), then one message per line, \`<from> -> <to>: <label> [[path#symbol]]\` (\`-->\` for a reply), each followed by the state it changes as indented \`<participant>.<key>: <change>\` lines (\`store.tasks: +helm-12\`); the app numbers the messages and draws participant columns with the state beside each step; a message's ref makes it a click to its hunk; at most ~15 messages;
- a data model: an erDiagram or a table;
- a structure or flow that changes (a state machine, components, a data model): a \`\`\`mermaid diff block, the diagram once with each line starting with + (added), - (removed) or a space (unchanged); the app draws added nodes and edges green, removed ones red (edges dotted). Colours work in flowchart, stateDiagram-v2, classDiagram and erDiagram (edges only in flowcharts); to relabel a node, put it on its own -/+ lines;
- app or UI changes: before/after screenshots. Run \`mise run review:capture <scene>…\` (scenes from \`blood/out/release/helm-blood --list-scenes\`, built by \`mise run blood:release\`; add one for a new view) to render them at the base and at HEAD into .review-assets/, then put a block in the overview or the group's why:
  :::gallery side-by-side [<what it shows>]
  ![Before: <caption>](before/<scene>-dark.png "<one sentence: what to look at>")
  ![After: <caption>](after/<scene>-dark.png "<one sentence: what to look at>")
  :::
  Every image needs a caption and what to look at; write none as the src for a side that does not exist (a scene new on the branch has no before). A capture is not proof: list the checks that ran (app tests, app:overflow) in \`checks\`;
- refactors, docs, config, small changes: no visual. A plain list beats a diagram for a simple sequence.
A diagram is a fenced \`\`\`mermaid block in the overview or a group's why, drawn zoomable; keep it under ~12 nodes. The app draws flowchart (graph), sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram (also gantt, pie, mindmap, timeline, gitGraph, block-beta); anything else shows as code.`;

function reviewGuide(ctx: ThreadToolContext) {
	return defineHelmTool({
		name: REVIEW_GUIDE_TOOL_NAME,
		label: "Review guide",
		description: `Submit your branch's review guide, which the user follows in the Helm app: hunk ids from review_skeleton only (no diff text), each id once, at most ${REVIEW_LIMITS.groups} groups of at most ${REVIEW_LIMITS.hunksPerGroup} hunks; only hunks tagged mechanical may go in \`mechanical\`; hunks left out land in "Unassigned".

Give the guide inline (title, overview, groups, …) or, better for a big guide, as a file: pass \`path\` (and head) only. A file is fixed in place after a refusal instead of re-sent, and allows longer text (overview ${REVIEW_FILE_LIMITS.overview}, why ${REVIEW_FILE_LIMITS.why}, notes ${REVIEW_FILE_LIMITS.note} characters; inline: ${REVIEW_LIMITS.overview}, ${REVIEW_LIMITS.why}, ${REVIEW_LIMITS.note}). Text over a limit is cut with a warning, not refused. Write the file outside your commits (e.g. /tmp), as JSON with the inline fields, or as Markdown:

# <title>
## Overview
<markdown>
## Group g1: <title>
summary: <one sentence>
attention: judgment|skim
risk: high|medium|low
<why, markdown>
hunks:
- <hunk id> <optional note>
  - L<line>: <optional note on that line>
## Mechanical m1: <reason>
kind: ${MECHANICAL_KINDS.join("|")}
hunks:
- <hunk id>
## Checks
- <check and result>

${REVIEW_WRITING_GUIDANCE}

A refusal lists every error at once (unknown ids with the nearest real ones, hunks no group places): fix them all and submit again.`,
		parameters: Type.Object({
			head: Type.String({ description: "The head sha review_skeleton returned." }),
			path: Type.Optional(
				Type.String({
					description:
						"A JSON or Markdown guide file (relative to your working directory or absolute), instead of the fields below.",
				}),
			),
			title: Type.Optional(Type.String({ description: `Short title (at most ${REVIEW_LIMITS.title} characters).` })),
			overview: Type.Optional(
				Type.String({
					description: `Markdown, at most ${REVIEW_LIMITS.overview} characters (longer is cut): the scenarios that behave differently (before and after), the decisions kept, what changed, what to check.`,
				}),
			),
			groups: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String({ description: 'Short id, e.g. "g1".' }),
						title: Type.String(),
						summary: Type.String({ description: "One sentence." }),
						attention: Type.Union([Type.Literal("judgment"), Type.Literal("skim")]),
						risk: Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
						why: Type.String({
							description: `Markdown, at most ${REVIEW_LIMITS.why} characters: one sentence on why this group exists, then the reason for the risk.`,
						}),
						hunks: Type.Array(HunkRefSchema),
					}),
					{ description: "Groups by meaning, ordered by review leverage, the core change first." },
				),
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
		async execute(_id, params, _signal, _update, tool) {
			const { head, path, ...guide } = params;
			const request: { guide?: unknown; path?: string; head: string; threadId?: string } = { head };
			if (path !== undefined) {
				request.path = isAbsolute(path) ? path : resolve(tool?.cwd ?? process.cwd(), path);
				const extra = Object.keys(guide);
				if (extra.length > 0) {
					return textResult(
						`Review guide refused: give either path or the inline fields, not both (also got ${extra.join(", ")}). Put everything in the file and call review_guide with path and head only.`,
						{ accepted: false },
					);
				}
			} else request.guide = guide;
			if (ctx.threadId) request.threadId = ctx.threadId;
			const result = await callHelm(ctx.client, "review.submitGuide", request);
			const warnings = result.warnings.length ? `\nWarnings:\n${result.warnings.map((w) => `- ${w}`).join("\n")}` : "";
			if (!result.accepted) {
				const fix = request.path
					? `Fix all of these in ${request.path} and call review_guide again with the same path`
					: "Fix all of these and call review_guide once more (for a big guide, write it to a file and pass path)";
				return textResult(
					`Review guide refused. ${fix}:\n${result.errors.map((e) => `- ${e}`).join("\n")}${warnings}`,
					result,
				);
			}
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
		description: `Answer a review comment on your branch (from a "[helm] The user left … review comment" message; ids in brackets); shown under the comment. Address a change request on the branch; reply only to a question, or briefly to say how you addressed it.`,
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
		description: `Show the user a one-line status in the Helm app at milestones (plan made, first build green, tests green), optionally with an image shown as a thumbnail. Only the latest line is kept; your agent is not told, so it does not replace your report.`,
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
		...backgroundTools(ctx),
		pullRequestTool(ctx),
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
	...BACKGROUND_TOOL_NAMES,
	PULL_REQUEST_TOOL_NAME,
	HISTORY_SEARCH_TOOL_NAME,
	HISTORY_READ_TOOL_NAME,
	REVIEW_SKELETON_TOOL_NAME,
	REVIEW_GUIDE_TOOL_NAME,
	REVIEW_REPLY_TOOL_NAME,
] as const;
