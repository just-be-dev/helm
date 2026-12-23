/**
 * `thread.cancelTool`: end one running shell command of a thread while its run goes on. Pi can only
 * abort a whole run, so helmd ends the command's own processes (`ShellReaper.cancel`); Pi's bash tool
 * then returns, and Helm's extension tells the model who cancelled it (`src/extension/tool-cancel`).
 */

import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { DaemonContext } from "../context.ts";
import type { SupervisorHandlers } from "./handlers.ts";
import type { ShellReaper } from "./shells.ts";
import type { Supervisor } from "./supervisor.ts";
import { callSummary, type OpenCall, type ToolWatchdog } from "./tool-watchdog.ts";

const invalidState = (message: string) => new HelmError(ErrorCode.InvalidState, message);

/** The call to cancel: the one named, else the only running shell command. */
export function pickCall(open: readonly OpenCall[], toolCallId: string | undefined): OpenCall {
	if (toolCallId !== undefined) {
		const call = open.find((c) => c.toolCallId === toolCallId);
		if (!call) throw invalidState("that command is not running any more");
		if (call.toolName !== "bash")
			throw invalidState(
				`only shell commands can be cancelled on their own, not ${call.toolName}; stop the run instead`,
			);
		return call;
	}
	const [only, ...others] = open.filter((c) => c.toolName === "bash");
	if (!only) throw invalidState("no shell command is running");
	if (others.length > 0)
		throw invalidState(
			`several commands are running, name one by toolCallId: ${[only, ...others].map((c) => `${c.toolCallId} (${callSummary(c.toolName, c.args, 80)})`).join("; ")}`,
		);
	return only;
}

export function registerToolCancelHandler(
	ctx: DaemonContext,
	parts: {
		supervisor: Supervisor;
		handlers: SupervisorHandlers;
		shells: ShellReaper | undefined;
		watchdog: ToolWatchdog;
	},
): () => void {
	const { supervisor, handlers, shells, watchdog } = parts;
	ctx.handlers.register("thread.cancelTool", async (params, h) => {
		const thread = handlers.writableThread(h, params.threadId);
		if (!shells) throw invalidState("this helmd does not track shell commands");
		const call = pickCall(watchdog.open(thread.id), params.toolCallId);
		const command = (call.args as { command?: unknown } | undefined)?.command;
		if (typeof command !== "string") throw invalidState("that call has no command");
		const isOpen = () => watchdog.open(thread.id).includes(call);
		const by = h.conn.role === "agent" ? "Your agent" : "The user";
		const { toolCallId, startedMs } = call;
		const result = await shells.cancel(thread.id, { toolCallId, command, startedMs, by }, isOpen);
		if ("refused" in result) {
			if (result.refused === "ended") throw invalidState("that command is not running any more");
			if (result.refused === "ambiguous")
				throw invalidState("the same command runs twice in this thread; stop the run instead");
			throw invalidState("found no process of that command; stop the run instead");
		}
		// The call ended while its processes were being stopped: nothing will read the note any more.
		if (!isOpen()) shells.forgetCancelled(thread.id, toolCallId);
		const summary = callSummary(call.toolName, call.args);
		ctx.log.info(`${thread.id}: cancelled a command (${by}, ${result.killed.length} process(es)): ${summary}`);
		return { threadId: thread.id, toolCallId, command: summary };
	});
	return supervisor.watchChildren((threadId, event) => {
		if (event.type !== "pi_event") return;
		// SAFETY: only `type` and `toolCallId` are read (Pi docs/rpc.md).
		const e = event.event as unknown as { type: string; toolCallId?: unknown };
		if (e.type === "tool_execution_end") shells?.forgetCancelled(threadId, String(e.toolCallId ?? ""));
	});
}
