/**
 * `propose_command`, shared by agents and threads (docs/DESIGN.md "Proposed commands"): propose a
 * shell command for the user to run. It shows as a command card (Run, Copy, Decline) in the Helm
 * app; nothing runs until the user clicks Run, and the exit status comes back as a `[helm]` note.
 */

import { isAbsolute, resolve } from "node:path";
import { Type } from "typebox";
import { COMMAND_SHELLS } from "../../protocol/model.ts";
import { type ClientSource, callHelm, defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

export const COMMAND_TOOL_NAME = "propose_command";

export function proposeCommand(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: COMMAND_TOOL_NAME,
		label: "Propose command",
		description: `Propose a shell command for the user to run themselves: one that needs their machine, their login or their say-so (a browser or 2FA login, rotating a credential, a deploy, an install, anything you may not or cannot run). The user sees a card with the exact command, why, and where it runs, and clicks Run (it opens in their terminal, where they can answer prompts), Copy, or Decline. Nothing runs without their click.

Use this instead of writing "please run …" in a needs-you item or a message. Do not use it for commands you can run yourself.

When it ends you get "[helm] The user ran your proposed command …: exit <status>" with the last lines of its output (unless shareOutput is false), or "[helm] The user declined …". The card resolves by itself; do not resolve it. Set shareOutput: false when the command prints secrets (tokens, keys).`,
		promptSnippet: "Propose a shell command for the user to run with one click (instead of asking them to run it)",
		parameters: Type.Object({
			command: Type.String({
				description:
					"Exactly what to run, as one script (may span lines). Shown verbatim and run as is; no placeholders.",
			}),
			why: Type.String({ description: "Why it is needed and what it will do, in a sentence or two, for the user." }),
			cwd: Type.Optional(
				Type.String({
					description: "Directory to run in (absolute, ~/…, or relative to yours). Default: your working directory.",
				}),
			),
			title: Type.Optional(Type.String({ description: "One line for the card. Default: Run `<first line>`." })),
			shareOutput: Type.Optional(
				Type.Boolean({
					description: "Default true: the last lines of output come back to you. False when it prints secrets.",
				}),
			),
			shell: Type.Optional(stringEnum(COMMAND_SHELLS, { description: "The interpreter. Default zsh." })),
		}),
		async execute(_id, params, _signal, _update, tool) {
			const request: Parameters<typeof callHelm<"command.propose">>[2] = { command: params.command, why: params.why };
			const base = tool?.cwd ?? process.cwd();
			if (params.cwd?.trim()) {
				const cwd = params.cwd.trim();
				request.cwd = isAbsolute(cwd) || cwd === "~" || cwd.startsWith("~/") ? cwd : resolve(base, cwd);
			} else {
				request.cwd = base;
			}
			if (params.title !== undefined) request.title = params.title;
			if (params.shareOutput !== undefined) request.shareOutput = params.shareOutput;
			if (params.shell !== undefined) request.shell = params.shell;
			const result = await callHelm(ctx.client, "command.propose", request);
			const command = result.item.command;
			const where = command?.cwdNote ? `${command.cwd} (${command.cwdNote})` : (command?.cwd ?? "");
			return textResult(
				`Proposed as needs-you item ${result.item.id}: "${result.item.text}", to run in ${where}. The user decides when; you get a [helm] note with the result. Do not wait on it if other work can go on.`,
				result,
			);
		},
	});
}
