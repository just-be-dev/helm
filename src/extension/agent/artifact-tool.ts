/**
 * `artifact_publish`, shared by agents and threads (docs/DESIGN.md "Artifacts"): publish a
 * document, page, diagram or image for the user; the Helm app shows it in a panel.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Type } from "typebox";
import { ARTIFACT_KINDS } from "../../protocol/artifacts.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";
import {
	corteNotReadyMessage,
	ensureCorte,
	FILM_ENTRY,
	type FilmRunner,
	filmVoiceNote,
	linkToolchain,
	renderFilm,
	scaffoldFilm,
} from "./video/film.ts";

export const ARTIFACT_TOOL_NAME = "artifact_publish";

export interface ArtifactToolContext {
	client: ClientSource;
	/** The agent's Drive: a relative `film` is a directory in it (`films/<id>`). */
	drivePath?: () => Promise<string>;
	/** Tests: how a film is rendered (default: spawn corte with `process.env`). */
	film?: { run?: FilmRunner; env?: NodeJS.ProcessEnv };
}

export function artifactPublish(ctx: ArtifactToolContext) {
	return defineHelmTool({
		name: ARTIFACT_TOOL_NAME,
		label: "Publish artifact",
		description: `Publish a deliverable the user should read or see (design doc, plan, diagram, chart, screenshot) as markdown, mermaid, svg, an image, an mp4 or an HTML page (inline everything: no network). The Helm app shows it in a panel and keeps every version; publish again with the same id for a new version. Notes about your own work go in report or your final message instead.

In markdown, a design doc can show a PROPOSED flow with a \`\`\`callstack diff, \`\`\`mermaid diff or \`\`\`services fence (same syntax as review guides); label it proposed.

To show images in a markdown document, publish each as an image artifact first, then embed it with ![alt](helm://artifact/<agentId>/<id>) (add ?v=<n> to pin a version; the latest otherwise). An image file next to the document you write also works, as a relative path (![alt](shots/x.png)): Helm keeps a copy with the document, so the file may go afterwards; fix and publish again when the result says an image was not kept. Other sources (absolute paths, http URLs, data URLs) show only their alt text.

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

Keep ids and option keys stable across versions, and keep a "Settled" list of the decided ones (question → choice) at the top of every new version. Once decided, publish the next version with "settled: <key, keys or text>" in its props; "optional: true" marks one the document does not wait on. Helm adds and closes the needs-you item for open decisions itself. Link the result in your message as [Title](helm://artifact/…).

For a video, make a corte film and pass \`film\` (the helm-video skill says how): Helm renders it and derives the scenes and transcript.`,
		parameters: Type.Object({
			title: Type.String({ description: "Short title shown on the artifact's card." }),
			kind: stringEnum(ARTIFACT_KINDS, {
				description:
					"markdown, html, svg, mermaid (the diagram source, no ``` fence) image (needs path) or video (a film, or path to an mp4).",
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
						'Video only, without film: a JSON scene manifest (a file, or the JSON itself starting with {), { "scenes": [{ "id", "name", "start", "end" (seconds), "source"?: { "file", "line" } }], "transcript"?: [{ "start", "end", "text", "kind"?: "voiceover" | "caption" | "on-screen", "scene"?, "speaker"? }] }, so comments name scenes and source lines. Give the transcript (every narrated line and caption, flat, in film time) whenever the video has narration or text: the user reads it beside the video, comments on it and edits lines, which come back to you as change requests.',
				}),
			),
			film: Type.Optional(
				Type.String({
					description:
						"Video only: a corte film directory (with Film.ts), relative to your agent's Drive (e.g. \"films/launch\") or absolute. Helm renders it and publishes the mp4 with scenes and transcript taken from the film; give no path, manifest or transcript. A directory without Film.ts gets Helm's starter film instead of a publish.",
				}),
			),
			transcript: Type.Optional(
				Type.String({
					description:
						"Video only: a WebVTT (.vtt) or SRT (.srt) file of the narration or captions, when the manifest has no transcript (cues with a <v Name> voice count as voiceover).",
				}),
			),
		}),
		async execute(_id, params, signal, update, tool) {
			const request: Parameters<typeof callHelm<"artifact.publish">>[2] = { title: params.title, kind: params.kind };
			if (params.body !== undefined) request.body = params.body;
			if (params.path !== undefined) {
				request.path = isAbsolute(params.path) ? params.path : resolve(tool?.cwd ?? process.cwd(), params.path);
			}
			const abs = (p: string) => (isAbsolute(p) ? p : resolve(tool?.cwd ?? process.cwd(), p));
			if (params.poster !== undefined) request.poster = abs(params.poster);
			// A manifest starting with `{` is the JSON itself, not a path.
			if (params.manifest !== undefined)
				request.manifest = params.manifest.trimStart().startsWith("{") ? params.manifest : abs(params.manifest);
			if (params.transcript !== undefined) request.transcript = abs(params.transcript);
			if (params.id !== undefined) request.id = params.id;
			if (params.note !== undefined) request.note = params.note;
			const filmWarnings: string[] = [];
			let filmNote = "";
			if (params.film !== undefined) {
				if (params.kind !== "video") throw new Error("film goes with kind video.");
				if (
					params.path !== undefined ||
					params.body !== undefined ||
					params.manifest !== undefined ||
					params.transcript !== undefined
				)
					throw new Error("film makes the video and its manifest: give no path, body, manifest or transcript with it.");
				const say = (text: string) => update?.({ content: [{ type: "text", text }], details: undefined });
				const base = isAbsolute(params.film)
					? ""
					: ctx.drivePath
						? await ctx.drivePath()
						: (tool?.cwd ?? process.cwd());
				const dir = resolve(base, params.film);
				const corte = await ensureCorte(() => callHelm(ctx.client, "video.ensureCorte", {}), {
					onWait: () =>
						say("Helm is installing corte or the narration voice (the first time downloads the speech models)…"),
				});
				if (!corte.ready || !corte.command) throw new Error(corteNotReadyMessage(corte));
				if (!existsSync(join(dir, FILM_ENTRY))) {
					scaffoldFilm(dir);
					linkToolchain(dir, corte.nodeModules);
					return textResult(
						`Nothing published: ${dir} had no ${FILM_ENTRY}, so Helm set it up from its starter film (three narrated shots), linked to Helm's corte. Write the film there (Film.ts; corte's own skill at ${corte.skills}/corte/SKILL.md has the craft), check it with \`${corte.command} timeline Film.ts\` and \`${corte.command} strip Film.ts --shot <key> --frames 0,30 --output out/strip.png\` in that directory, then call artifact_publish again with the same film. The narrator is cast with \`helmVoice()\` (the voice the user configured in Helm${corte.voice ? `, now "${corte.voice.name}" by ${corte.voice.engine === "omnivoice" ? "OmniVoice, the user's cloned voice" : "Kokoro"}` : ""}): keep it and name no voice of your own.`,
						{ dir, corte },
					);
				}
				say(`Rendering ${dir}…`);
				const rendered = await renderFilm({
					dir,
					corte,
					...(ctx.film?.run ? { run: ctx.film.run } : {}),
					...(ctx.film?.env ? { env: ctx.film.env } : {}),
					...(signal ? { signal } : {}),
					onProgress: (line) => say(line),
				});
				request.path = rendered.video;
				request.manifest = rendered.manifestPath;
				filmWarnings.push(...rendered.warnings);
				filmNote = ` Helm rendered ${dir} and took ${rendered.scenes} scenes and ${rendered.lines} transcript lines from it; for a change, edit the film and publish again with the same film and id.${rendered.voice ? filmVoiceNote(rendered.voice) : ""}`;
			}
			const result = await callHelm(ctx.client, "artifact.publish", request);
			const v = result.version.version;
			const allWarnings = [...filmWarnings, ...(result.warnings ?? [])];
			const warnings = allWarnings.length ? `\nWarnings: ${allWarnings.join("; ")}.` : "";
			return textResult(
				`Published "${result.artifact.title}" as artifact ${result.artifact.id}, version ${v}. Link it in your message as [${result.artifact.title}](${result.link}). To update it later, publish again with id "${result.artifact.id}".${filmNote}${warnings}`,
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
