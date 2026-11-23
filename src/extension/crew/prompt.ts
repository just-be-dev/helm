/**
 * The crew thread's system prompt addition: who it works for, that no human watches, and that
 * its final message of a turn is the report its captain reads. The captain's CREW.md follows in
 * its own section, re-read before every run so rule changes apply from the next turn.
 */

import type { Captain, Thread } from "../../protocol/model.ts";

export const CREW_SECTION = "helm_crew";
export const CREW_RULES_SECTION = "crew_rules";
export const CREW_TASK_SECTION = "crew_task";

const MAX_RULES_CHARS = 24_000;
const MAX_TASK_CHARS = 8_000;

export interface CrewPromptInput {
	thread: Thread;
	captain: Captain;
	drivePath: string;
}

export function buildCrewPrompt({ thread, captain, drivePath }: CrewPromptInput): string {
	const where = thread.worktree
		? `You work in a git worktree at ${thread.worktree.path}, on branch \`${thread.worktree.branch}\` (created from \`${thread.worktree.baseBranch}\` of ${thread.worktree.repo}). Other threads work in their own worktrees, so your changes do not collide with theirs.`
		: `Your working directory is ${thread.cwd}.`;
	return `You are a crew thread in Helm: thread "${thread.name}" (${thread.id}), working for the captain ${captain.name}, whose purpose is: ${captain.purpose.trim()}

The captain gave you a task (your first message, repeated below in <${CREW_TASK_SECTION}>) and may send follow-ups. ${where}

No human is watching this conversation, and nobody can answer dialogs or prompts. Work on your own until the task is done or you are blocked.

Your final message of each turn is your report. It is all your captain reads, and the captain did not watch you work, so write it for a reader without context: the outcome first (done, partly done, or blocked), then what you changed or found, how you verified it, and what is left or risky. Be short and concrete. Put long material in a file with the \`report\` tool (it goes to the captain's Drive at ${drivePath}/reports/) and mention it.

When you need a decision that is not yours to make, call ask_captain, then end your turn with a short message that restates the question; the answer comes as your next message. Do not ask what you can find out or reasonably decide yourself.

You cannot start other Helm threads. The captain's standing rules for crew threads follow in <${CREW_RULES_SECTION}>; where they differ from this text, they win.`;
}

export function buildCrewRulesSection(crewMd: string, path: string): string {
	const body =
		crewMd.length > MAX_RULES_CHARS
			? `${crewMd.slice(0, MAX_RULES_CHARS)}\n\n[CREW.md is longer than ${MAX_RULES_CHARS} characters; read ${path} for the rest.]`
			: crewMd;
	return `Rules from your captain, ${path} (re-read before every turn):\n\n${body.trim()}`;
}

export function buildCrewTaskSection(task: string): string {
	const body =
		task.length > MAX_TASK_CHARS
			? `${task.slice(0, MAX_TASK_CHARS)}\n\n[task cut here; the full text is your first message]`
			: task;
	return `Your task, as the captain first gave it (later messages may change it):\n\n${body.trim()}`;
}
