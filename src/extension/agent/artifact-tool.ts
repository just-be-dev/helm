/**
 * `artifact_publish`, shared by agents and threads (docs/DESIGN.md "Artifacts"): publish a
 * document, page, diagram or image for the user; the Helm app shows it in a panel.
 */

import { isAbsolute, resolve } from "node:path";
import { Type } from "typebox";
import { ARTIFACT_KINDS } from "../../protocol/artifacts.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

export const ARTIFACT_TOOL_NAME = "artifact_publish";

export function artifactPublish(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: ARTIFACT_TOOL_NAME,
		label: "Publish artifact",
		description: `Publish something for the user to look at: a document (markdown), a diagram (mermaid or svg), an image (png, jpeg, gif, webp), a video (mp4) or an HTML page. The Helm app shows it in a panel and keeps every version; publishing again with the same id adds a version.

Use it for a deliverable the user should read or see (a design doc, a plan, an architecture diagram, a chart, a screenshot); use report (in a thread) or your final message for notes about your own work. HTML pages cannot load anything from the network: put styles, scripts and images inline.

A markdown document can ask the user to decide something in place: a decision block, which the app draws as a card the user answers (their answers come back to you in one message, with their comments).

::decision{#storage}
Where do we keep the drafts?

\`\`\`yaml [props]
type: choose            # choose (one), multi (any), or text (free answer; "default:" suggests one)
options:
  - key: sqlite
    label: SQLite file
    why: One file, no server.
    recommended: true
  - key: kv
    label: Workers KV
\`\`\`
::

The id is stable across versions (answers key on it; keep option keys stable too). When a decision is made, publish the next version with "settled: sqlite" (a key, a list of keys, or the text) in its props; "optional: true" marks one the document does not wait on. A malformed block fails the publish with its line. Helm puts one needs-you item on your digest for a document with open decisions and closes it when they are answered, so do not add your own needs-you item for them; just link the document in your reply.

The result has a link (helm://artifact/…). Put it in your message as a Markdown link, e.g. [Design notes](helm://artifact/…), so the user can open it; Helm also lists it in your report.`,
		promptSnippet: "Publish a document, diagram, image or HTML page for the user (versioned, shown in the Helm app)",
		parameters: Type.Object({
			title: Type.String({ description: "Short title shown on the artifact's card." }),
			kind: stringEnum(ARTIFACT_KINDS, {
				description:
					"markdown, html, svg, mermaid (the diagram source, no ``` fence) image (needs path) or video (path to an mp4).",
			}),
			body: Type.Optional(Type.String({ description: "The content, for markdown, html, svg and mermaid." })),
			path: Type.Optional(
				Type.String({
					description: "A file to publish instead of body (required for images). Relative to your working directory.",
				}),
			),
			id: Type.Optional(
				Type.String({
					description:
						"To publish a new version of an artifact: its id (from the earlier result). Omit for a new artifact.",
				}),
			),
			note: Type.Optional(Type.String({ description: "For a new version: what changed." })),
			poster: Type.Optional(
				Type.String({ description: "Video only: a poster image (default: Helm takes a frame with ffmpeg)." }),
			),
			manifest: Type.Optional(
				Type.String({
					description:
						'Video only: a JSON scene manifest, { "scenes": [{ "id", "name", "start", "end" (seconds), "source"?: { "file", "line" } }] }, so comments name scenes and source lines.',
				}),
			),
		}),
		async execute(_id, params, _signal, _update, tool) {
			const request: Parameters<typeof callHelm<"artifact.publish">>[2] = { title: params.title, kind: params.kind };
			if (params.body !== undefined) request.body = params.body;
			if (params.path !== undefined) {
				request.path = isAbsolute(params.path) ? params.path : resolve(tool?.cwd ?? process.cwd(), params.path);
			}
			const abs = (p: string) => (isAbsolute(p) ? p : resolve(tool?.cwd ?? process.cwd(), p));
			if (params.poster !== undefined) request.poster = abs(params.poster);
			if (params.manifest !== undefined) request.manifest = abs(params.manifest);
			if (params.id !== undefined) request.id = params.id;
			if (params.note !== undefined) request.note = params.note;
			const result = await callHelm(ctx.client, "artifact.publish", request);
			const v = result.version.version;
			const warnings = result.warnings?.length ? `\nWarnings: ${result.warnings.join("; ")}.` : "";
			return textResult(
				`Published "${result.artifact.title}" as artifact ${result.artifact.id}, version ${v}. Link it in your message as [${result.artifact.title}](${result.link}). To update it later, publish again with id "${result.artifact.id}".${warnings}`,
				result,
			);
		},
	});
}

export const ARTIFACT_REPLY_TOOL_NAME = "artifact_reply";

/**
 * `artifact_reply` (agent and threads): answer a question the user asked on an artifact
 * (`artifact.reply`); the answer shows under the question in the Helm app.
 */
export function artifactReply(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: ARTIFACT_REPLY_TOOL_NAME,
		label: "Reply on artifact",
		description: `Answer a question the user asked on an artifact (a "[helm] The user asked …" or "followed up …" message names the artifact id and the question's comment id). The answer shows under the question in the Helm app, as a side thread on that passage.

A question asks for an answer, not a change: never revise the artifact or publish a new version because of it. If your answer suggests a change, put the change in \`proposal\` (one short paragraph or a list) and do not tell the user to leave a comment: the app shows it under your answer with Accept and Dismiss, and an accepted proposal comes back to you as the user's comment on that passage, to revise for then.`,
		promptSnippet: "Answer the user's question on an artifact, shown under the question (no new version)",
		parameters: Type.Object({
			id: Type.String({ description: "The artifact id." }),
			commentId: Type.String({ description: "The question's comment id, from the message that asked it." }),
			text: Type.String({ description: "Your answer, in markdown." }),
			proposal: Type.Optional(
				Type.String({
					description:
						"The change to the artifact your answer suggests, if any, as one short paragraph or a list (markdown). The user accepts it in one click.",
				}),
			),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "artifact.reply", {
				id: params.id,
				commentId: params.commentId,
				text: params.text,
				...(params.proposal?.trim() ? { proposal: params.proposal } : {}),
			});
			return textResult(
				`Replied to question ${result.comment.id} on artifact ${params.id}; the user sees it under the question${result.reply.proposal ? ", with your proposed change to accept or dismiss" : ""}.`,
				result,
			);
		},
	});
}

export const SHARE_FILE_TOOL_NAME = "share_file";

/** `share_file` (agent and threads): list a file the thread made among its output files (`output.add`). */
export function shareFile(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: SHARE_FILE_TOOL_NAME,
		label: "Share file",
		description: `List a file you made (a screenshot, a generated document, an export, a log) among your output files, so the user can open it from the Helm app. The file stays where it is; Helm records its path and does not copy it.

Use it for files worth opening later, not for every file you touch. Reports you write with the report tool and artifacts you publish are listed already.`,
		promptSnippet: "List a file you made (screenshot, generated doc, export) so the user can open it from the Helm app",
		parameters: Type.Object({
			path: Type.String({ description: "The file, relative to your working directory or absolute." }),
			title: Type.Optional(Type.String({ description: "A short description shown instead of the file name." })),
		}),
		async execute(_id, params, _signal, _update, tool) {
			const path = isAbsolute(params.path) ? params.path : resolve(tool?.cwd ?? process.cwd(), params.path);
			const request: Parameters<typeof callHelm<"output.add">>[2] = { path };
			if (params.title !== undefined) request.title = params.title;
			const result = await callHelm(ctx.client, "output.add", request);
			return textResult(`Listed ${result.file.path} among your output files.`, result);
		},
	});
}
