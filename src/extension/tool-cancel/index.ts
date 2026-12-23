/**
 * A shell command cancelled on its own (`thread.cancelTool`): helmd killed the command's processes, so
 * Pi's bash tool reports a command that died. This says who cancelled it, so the model does not
 * take it for a crash and run it again. The run itself goes on.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { cancelledToolFile, ENV_SHELLS_DIR } from "../../protocol/cancelled-tool.ts";

/** Who cancelled the call ("The user"), or undefined when nobody did. */
export function cancelledBy(toolCallId: string, dir: string | undefined): string | undefined {
	if (!dir) return undefined;
	try {
		return readFileSync(join(dir, cancelledToolFile(toolCallId)), "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

export function registerToolCancel(pi: ExtensionAPI, dir = process.env[ENV_SHELLS_DIR]): void {
	pi.on("tool_result", (event): ToolResultEventResult | undefined => {
		if (event.toolName !== "bash") return undefined;
		const by = cancelledBy(event.toolCallId, dir);
		if (!by) return undefined;
		const note = `${by} cancelled this command while it ran. Only this command was stopped; your run continues. Do not run it again unless asked; go on without it or say what you need.`;
		return { content: [...event.content, { type: "text", text: note }], isError: true };
	});
}
