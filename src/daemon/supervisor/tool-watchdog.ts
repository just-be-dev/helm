/**
 * Long tool-call watchdog: a thread's tool call that runs longer than
 * `limits.toolCallAlertMinutes` is reported to its agent, once per call. Nothing is killed;
 * the agent decides (thread_stop, with `commandOnly` for just the command; thread_send interrupt).
 *
 * The watchdog follows the supervisor's child events (`tool_execution_start`/`_end`, a run's
 * end, the child's exit) and is checked on a timer; `check(now)` is pure bookkeeping, so tests
 * drive it with a fake clock.
 */

import type { PiChildEvent } from "../../pi-child/types.ts";

export interface OpenCall {
	threadId: string;
	toolCallId: string;
	toolName: string;
	args: unknown;
	startedMs: number;
	alerted: boolean;
}

export class ToolWatchdog {
	private readonly calls = new Map<string, Map<string, OpenCall>>();
	private readonly now: () => number;

	constructor(options: { now?: () => number } = {}) {
		this.now = options.now ?? Date.now;
	}

	onChildEvent(threadId: string, event: PiChildEvent): void {
		if (event.type === "settled" || event.type === "exit" || event.type === "run_start") {
			this.calls.delete(threadId);
			return;
		}
		if (event.type !== "pi_event") return;
		// SAFETY: tool_execution_* events carry these fields (Pi docs/rpc.md); others are ignored below.
		const e = event.event as unknown as { type: string; toolCallId?: unknown; toolName?: unknown; args?: unknown };
		const id = String(e.toolCallId ?? "");
		if (e.type === "tool_execution_start") {
			let open = this.calls.get(threadId);
			if (!open) {
				open = new Map();
				this.calls.set(threadId, open);
			}
			open.set(id, {
				threadId,
				toolCallId: id,
				toolName: String(e.toolName ?? "tool"),
				args: e.args,
				startedMs: this.now(),
				alerted: false,
			});
		} else if (e.type === "tool_execution_end") {
			this.calls.get(threadId)?.delete(id);
		}
	}

	/** Forget a thread (archived). */
	forget(threadId: string): void {
		this.calls.delete(threadId);
	}

	/** Calls that crossed `thresholdMs` since the last check; each is returned once. `thresholdMs` <= 0: none. */
	check(thresholdMs: number, nowMs = this.now()): OpenCall[] {
		if (!(thresholdMs > 0)) return [];
		const due: OpenCall[] = [];
		for (const open of this.calls.values()) {
			for (const call of open.values()) {
				if (call.alerted || nowMs - call.startedMs < thresholdMs) continue;
				call.alerted = true;
				due.push(call);
			}
		}
		return due;
	}

	/** The open calls of a thread (tests, diagnostics). */
	open(threadId: string): OpenCall[] {
		return [...(this.calls.get(threadId)?.values() ?? [])];
	}
}

/** "1h 05m", "21m". */
export function formatMinutes(ms: number): string {
	const m = Math.floor(ms / 60_000);
	return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

/** The command of a bash call (or the tool and its arguments), on one line, at most `max` characters. */
export function callSummary(toolName: string, args: unknown, max = 200): string {
	const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const raw = typeof a.command === "string" ? a.command : `${toolName} ${JSON.stringify(args ?? {})}`;
	const flat = raw.replace(/\s+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The note of the agent's report about a long call. */
export function longCallNote(call: OpenCall, nowMs: number, cpu?: { percent: number; processes: number }): string {
	const what = call.toolName === "bash" ? "a shell command" : `a ${call.toolName} tool call`;
	const timeout =
		call.args && typeof call.args === "object" && typeof (call.args as { timeout?: unknown }).timeout === "number"
			? ` (its timeout: ${(call.args as { timeout: number }).timeout}s)`
			: " (no timeout)";
	const load =
		cpu && cpu.processes > 0
			? ` Its processes (${cpu.processes}) use ${Math.round(cpu.percent)}% CPU now.`
			: cpu
				? " No process of it is visible now."
				: "";
	return `${what} has been running for ${formatMinutes(nowMs - call.startedMs)}${timeout}: \`${callSummary(call.toolName, call.args)}\`.${load} helm does not stop it. If it hangs, ${call.toolName === "bash" ? "cancel only this command (thread_stop with commandOnly; the run goes on)" : "send thread_send with mode interrupt"} or stop the whole run (thread_stop). A steer waits until the call ends.`;
}
