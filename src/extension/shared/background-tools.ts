/**
 * `background`, `background_read` and `background_stop`, shared by agents and threads
 * (docs/DESIGN.md "Background commands"): hand helmd a long command and go on, or end the turn; the
 * result comes back as one `[helm]` message.
 */

import { Type } from "typebox";
import { BACKGROUND_DEADLINE_MINUTES, BACKGROUND_MAX_DEADLINE_MINUTES } from "../../protocol/model.ts";
import { formatTimeForAgent } from "../../protocol/time.ts";
import { type ClientSource, callHelm, defineHelmTool, textResult } from "../agent/tool-kit.ts";

export const BACKGROUND_TOOL_NAMES = ["background", "background_read", "background_stop"] as const;

/** For the system prompts: how to wait. `role` decides who hears about the turn. */
export function backgroundPrompt(role: "agent" | "thread"): string {
	const turnEnd =
		role === "thread"
			? "or end your turn: that means you wait for it, so your agent gets no report until the turn that takes the result. If you do not need the result any more, background_stop it before your final message."
			: "or end your turn: you stay free for messages and are woken when it ends.";
	return `Do not wait in the foreground for anything over about a minute (CI, a long build or test run, a deploy): no \`sleep\`, polling loop or \`--watch\` in the shell, and no \`&\` or \`nohup\` (Helm kills those when your turn ends). Hand the command to \`background\`: keep working on something else, ${turnEnd} Its result arrives once as a \`[helm]\` message; do not poll background_read for it. Set \`once\` for anything that must not run twice (a deploy, a migration). Never use it to watch other threads or tasks: their reports arrive by themselves.`;
}

function background(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: "background",
		label: "Background command",
		description: `Run a long shell command (CI watch, build, test run, deploy) in Helm's daemon instead of blocking on it. Returns at once with an id. Keep working, or end your turn to wait: when it ends you get one [helm] message with the exit status and last output, also after a restart of Helm or the machine. If it is killed it is started again from the beginning, unless \`once\`. At most 3 at a time. Not for commands under a minute, servers, or watching other threads.`,
		parameters: Type.Object({
			command: Type.String({
				description:
					"Runs with bash in your working directory, without input. It must end by itself when what you wait for is over, e.g. `gh pr checks 10 --watch`.",
			}),
			waitingOn: Type.String({
				description:
					'What you wait on, shown to the user after "Waiting on": a few words, e.g. "CI for PR #10", "the full test run".',
			}),
			deadlineMinutes: Type.Optional(
				Type.Number({
					description: `Helm ends it after this long and tells you. Default ${BACKGROUND_DEADLINE_MINUTES}, at most ${BACKGROUND_MAX_DEADLINE_MINUTES}.`,
				}),
			),
			once: Type.Optional(
				Type.Boolean({
					description:
						"It must not run twice (a deploy, a migration): if it is killed you are told, and it is not run again.",
				}),
			),
		}),
		async execute(_id, params) {
			const result = await callHelm(ctx.client, "background.start", params);
			const b = result.background;
			return textResult(
				`Started ${b.id}, waiting on ${b.waitingOn} (until ${formatTimeForAgent(b.deadlineAt)} at the latest). Go on with other work, or end your turn to wait; the result comes as a [helm] message.`,
				result,
			);
		},
	});
}

function backgroundRead(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: "background_read",
		label: "Read background command",
		description:
			"The output so far of one of your background commands. For a look in between; its result comes by itself, so do not poll.",
		parameters: Type.Object({ id: Type.String({ description: "The id `background` returned." }) }),
		async execute(_id, params) {
			const r = await callHelm(ctx.client, "background.read", { id: params.id });
			const until = r.deadlineAt ? `, until ${formatTimeForAgent(r.deadlineAt)} at the latest` : "";
			return textResult(
				`${r.id} (${r.waitingOn}): ${r.status}, started ${formatTimeForAgent(r.startedAt)}${until}.\n\n${r.output || "(No output.)"}\n\nWhole output: ${r.outputPath}`,
				r,
			);
		},
	});
}

function backgroundStop(ctx: { client: ClientSource }) {
	return defineHelmTool({
		name: "background_stop",
		label: "Stop background command",
		description:
			"End one of your background commands, with every process it started, when you no longer need its result. No message follows.",
		parameters: Type.Object({ id: Type.String({ description: "The id `background` returned." }) }),
		async execute(_id, params) {
			const r = await callHelm(ctx.client, "background.stop", { id: params.id });
			return textResult(
				r.stopped ? `Stopped ${r.id}.` : `${r.id} had ended already; its result is on its way or was delivered.`,
				r,
			);
		},
	});
}

export function backgroundTools(ctx: { client: ClientSource }) {
	return [background(ctx), backgroundRead(ctx), backgroundStop(ctx)] as const;
}
