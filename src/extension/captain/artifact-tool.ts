/**
 * `artifact_publish`, shared by captains and crew (docs/DESIGN.md "Artifacts"): publish a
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
		description: `Publish something for the user to look at: a document (markdown), a diagram (mermaid or svg), an image (png, jpeg, gif, webp) or an HTML page. The Helm app shows it in a panel and keeps every version; publishing again with the same id adds a version.

Use it for a deliverable the user should read or see (a design doc, a plan, an architecture diagram, a chart, a screenshot); use report (crew) or your final message for notes about your own work. HTML pages cannot load anything from the network: put styles, scripts and images inline.

The result has a link (helm://artifact/…). Put it in your message as a Markdown link, e.g. [Design notes](helm://artifact/…), so the user can open it; Helm also lists it in your report.`,
		promptSnippet: "Publish a document, diagram, image or HTML page for the user (versioned, shown in the Helm app)",
		parameters: Type.Object({
			title: Type.String({ description: "Short title shown on the artifact's card." }),
			kind: stringEnum(ARTIFACT_KINDS, {
				description: "markdown, html, svg, mermaid (the diagram source, no ``` fence) or image (needs path).",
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
		}),
		async execute(_id, params, _signal, _update, tool) {
			const request: Parameters<typeof callHelm<"artifact.publish">>[2] = { title: params.title, kind: params.kind };
			if (params.body !== undefined) request.body = params.body;
			if (params.path !== undefined) {
				request.path = isAbsolute(params.path) ? params.path : resolve(tool?.cwd ?? process.cwd(), params.path);
			}
			if (params.id !== undefined) request.id = params.id;
			if (params.note !== undefined) request.note = params.note;
			const result = await callHelm(ctx.client, "artifact.publish", request);
			const v = result.version.version;
			return textResult(
				`Published "${result.artifact.title}" as artifact ${result.artifact.id}, version ${v}. Link it in your message as [${result.artifact.title}](${result.link}). To update it later, publish again with id "${result.artifact.id}".`,
				result,
			);
		},
	});
}
