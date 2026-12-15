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
		description: `Publish a deliverable the user should read or see (design doc, plan, diagram, chart, screenshot) as markdown, mermaid, svg, an image, an mp4 or an HTML page (inline everything: no network). The Helm app shows it in a panel and keeps every version; publish again with the same id for a new version. Notes about your own work go in report or your final message instead.

A markdown document can ask the user to decide in place with a decision block (a card; the answers come back to you in one message):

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

Keep ids and option keys stable across versions. Once decided, publish the next version with "settled: <key, keys or text>" in its props; "optional: true" marks one the document does not wait on. Helm adds and closes the needs-you item for open decisions itself. Link the result in your message as [Title](helm://artifact/…).`,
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
						'Video only: a JSON scene manifest, { "scenes": [{ "id", "name", "start", "end" (seconds), "source"?: { "file", "line" } }], "transcript"?: [{ "start", "end", "text", "kind"?: "voiceover" | "caption" | "on-screen", "scene"?, "speaker"? }] }, so comments name scenes and source lines. Give the transcript (every narrated line and caption, flat, in film time) whenever the video has narration or text: the user reads it beside the video, comments on it and edits lines, which come back to you as change requests.',
				}),
			),
			transcript: Type.Optional(
				Type.String({
					description:
						"Video only: a WebVTT (.vtt) or SRT (.srt) file of the narration or captions, when the manifest has no transcript (cues with a <v Name> voice count as voiceover).",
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
			if (params.transcript !== undefined) request.transcript = abs(params.transcript);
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
		description: `Answer a question the user asked on an artifact (a "[helm] The user asked …" or "followed up …" message gives the artifact and comment ids); shown under the question. Never revise or republish the artifact for a question: put a suggested change in \`proposal\`, which the user can accept in one click (it then comes back to you as their comment).`,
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
		description: `List a file you made that is worth opening later (screenshot, generated document, export, log) among your output files in the Helm app; the path is recorded, the file not copied. Reports and artifacts are listed already.`,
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
