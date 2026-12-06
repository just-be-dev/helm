/**
 * The step boundary of a pause (docs/DESIGN.md "Pause"). helmd pauses a thread by setting
 * `Thread.pause` in its record; this hook stops the run there: at `turn_end`, once the model step
 * and its tool calls have finished and before the next model call, it aborts the run when the
 * thread's record says it is paused. The session ends with every tool call answered, so nothing
 * needs repair; the resume continues with a short note.
 *
 * A turn with no tool results ends the run anyway, so it is left alone (an abort there would make
 * a finished run look stopped).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HelmEnv } from "../../protocol/env.ts";
import type { HelmPaths } from "../../store/paths.ts";
import { threadPaused } from "../../store/thread-pause.ts";

export function registerPauseGate(
	pi: ExtensionAPI,
	helm: { env: HelmEnv; paths: HelmPaths },
	isPaused: () => boolean = () => {
		const { agentId, threadId } = helm.env;
		return agentId !== undefined && threadId !== undefined && threadPaused(helm.paths, agentId, threadId);
	},
): void {
	pi.on("turn_end", (event, ctx) => {
		if (!event.toolResults || event.toolResults.length === 0) return;
		if (isPaused()) ctx.abort();
	});
}
