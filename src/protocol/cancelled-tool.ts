/**
 * The note helmd leaves for a thread's Pi when a single tool call is cancelled
 * (`thread.cancelTool`): `<HELM_SHELLS_DIR>/cancelled-<hash of the tool call id>`, whose text is who
 * cancelled it. helmd writes it before it kills the command; Helm's extension reads it in `tool_result`
 * and tells the model why the command ended (`src/extension/tool-cancel`).
 */

import { createHash } from "node:crypto";

/** The environment variable naming a thread's shell-record directory (`run/shells/<thread>`). */
export const ENV_SHELLS_DIR = "HELM_SHELLS_DIR";

/** Tool call ids are the provider's: hashed, so any id makes a valid file name. */
export function cancelledToolFile(toolCallId: string): string {
	return `cancelled-${createHash("sha256").update(toolCallId).digest("hex").slice(0, 32)}`;
}
