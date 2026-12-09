/**
 * One-click fixes for Orchestrator notices. Pi's notices tell the user what to do ("Run /mcp to fix.");
 * a slash command cannot be run from the Helm app, so helmd recognises the notices it can fix and
 * attaches the shell command that does it. The app shows one button per action and runs the
 * command in its inline terminal.
 *
 * Pi passes notices over RPC as text only (`ui.notify`), so each recogniser parses text. To add
 * one (e.g. "run /login"), add a kind to `DispatchNoticeAction` and a function to `RECOGNISERS`.
 */
import type { DispatchNoticeAction } from "../../protocol/dispatch.ts";

type Recogniser = (text: string) => DispatchNoticeAction[];

/** A name safe to put in a shell command unquoted. */
const SAFE_NAME = /^[A-Za-z0-9_.@-]+$/;

/**
 * Pi's MCP status notice (`reportProblems` in Pi's MCP extension):
 * "MCP servers need attention:\n  platform: needs sign-in\nRun /mcp to fix."
 */
const mcpLogin: Recogniser = (text) => {
	if (!/need attention/i.test(text) && !/needs sign-in/i.test(text)) return [];
	const names: string[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*([^\s:]+): needs sign-in\b/.exec(line);
		if (!m || m[1] === "config") continue;
		const name = m[1] ?? "";
		if (SAFE_NAME.test(name) && !names.includes(name)) names.push(name);
	}
	return names.map((name) => ({
		kind: "mcp-login",
		label: `Sign in to ${name}`,
		command: `pi mcp login ${name}`,
		target: name,
	}));
};

const RECOGNISERS: Recogniser[] = [mcpLogin];

/** The fixes `text` offers, in order (empty when none). */
export function noticeActions(text: string): DispatchNoticeAction[] {
	return RECOGNISERS.flatMap((r) => r(text));
}
