/**
 * The summary prompt of Helm's background compaction (opencode's checkpoint template, adapted):
 * fixed sections, terse rules, and an "update" variant that merges the previous summary with the
 * newer history. Also the deterministic Helm state block a captain's summary ends with.
 */

import type { CompactionRole } from "../../protocol/config.ts";

/** The headings every summary must have, in this order. */
export const SUMMARY_SECTIONS = [
	"Objective",
	"Requirements",
	"Decisions",
	"Work State",
	"Next Move",
	"Relevant Files",
	"Important Context",
] as const;

export const SUMMARY_SYSTEM_PROMPT =
	"You write context checkpoints. You read a conversation between a user and an AI agent and write a structured summary that lets the agent continue the work without the original history. Do NOT continue the conversation and do NOT answer questions in it. Output only the summary.";

const TEMPLATE = `## Objective
- What the user wants overall, in one to three bullets.

## Requirements
- Constraints, preferences and acceptance criteria the user stated.

## Decisions
- **Decision**: why (only decisions still in force).

## Work State
### Completed
- Done and verified work (commits, merged branches, passing checks).
### Active
- Work in progress, with its exact state (uncommitted, committed on branch X, pushed, merged).
### Blocked
- What waits on whom.

## Next Move
1. The next concrete steps, in order.

## Relevant Files
- path: why it matters (at most 15).

## Important Context
- Exact identifiers, commands, error messages, ids, URLs and numbers needed to continue.`;

const RULES = `Rules:
- Terse bullets, no prose paragraphs. Keep every heading, even when a section is empty (write "- none").
- Preserve exact file paths, commands, error messages, thread ids, branch names, commit hashes and URLs.
- Carry forward user requests that are not done yet; drop ones that are finished or withdrawn.
- Preserve workflow state: what is uncommitted, committed, pushed, merged, deployed.
- Do not include standing instructions (system prompt, AGENTS.md, THREADS.md, rules files): they are supplied again separately.
- Do not mention that this is a summary or a compaction.`;

const ROLE_NOTES: Record<CompactionRole, string> = {
	captain: `This agent is a Helm captain: a long-lived coordinator that starts crew threads (ids like "board-12"), reads their reports, asks the user through needs-you items and keeps its long-term memory in NOTES.md (re-read after this checkpoint).
- In Work State, name each crew thread by id with what it was asked and its last known result.
- Record every question to the user that is still open, and the answers the user gave.
- Keep it short (aim for 2-4k tokens): NOTES.md holds the long-term memory.`,
	crew: `This agent is a Helm crew thread: it works on one task in a git worktree and its final message is a report to its captain. Its task statement is supplied again separately.
- In Work State, record files changed, tests and checks run with their results, commits on the branch and what is left.`,
	dispatch: `This agent is Helm's Dispatch: it routes the user's messages to captains and answers questions about them.
- Record which captain the user last talked to, open questions and pending routing decisions.`,
};

/** Wrapped around the conversation so the model treats it as data. */
function conversationBlock(conversation: string): string {
	return `<conversation>\n${conversation}\n</conversation>`;
}

export interface SummaryPromptInput {
	role: CompactionRole;
	/** The serialized conversation to summarise. */
	conversation: string;
	/** The summary of the previous compaction, when there was one (update mode). */
	previousSummary?: string;
}

/** The user message of the summary request. */
export function buildSummaryPrompt(input: SummaryPromptInput): string {
	const role = ROLE_NOTES[input.role];
	const previous = input.previousSummary ? stripStateBlock(input.previousSummary).trim() : "";
	if (previous) {
		return `Update the checkpoint below with the newer conversation that follows it. The result replaces both: merge them into one checkpoint with the same template. Newer history takes precedence; drop what it made obsolete.

${role}

<previous-checkpoint>
${previous}
</previous-checkpoint>

${conversationBlock(input.conversation)}

Write the updated checkpoint with exactly this template:

${TEMPLATE}

${RULES}`;
	}
	return `Write a checkpoint of the conversation below.

${role}

${conversationBlock(input.conversation)}

Write the checkpoint with exactly this template:

${TEMPLATE}

${RULES}`;
}

/** The follow-up when a reply skipped the template. */
export const TEMPLATE_NUDGE = `Your reply did not follow the template. Rewrite it with exactly these headings, in this order: ${SUMMARY_SECTIONS.map((s) => `## ${s}`).join(", ")}. Output only the checkpoint.`;

/** Whether a reply has every heading of the template. */
export function hasTemplate(text: string): boolean {
	return SUMMARY_SECTIONS.every((section) => new RegExp(`^##\\s+${section}\\s*$`, "im").test(text));
}

// ---------------------------------------------------------------- the Helm state block

export const STATE_BLOCK_START = "<helm-state>";
export const STATE_BLOCK_END = "</helm-state>";

/** Remove a Helm state block (it is rebuilt from helmd, never carried through the model). */
export function stripStateBlock(summary: string): string {
	const start = summary.indexOf(STATE_BLOCK_START);
	if (start < 0) return summary;
	const end = summary.indexOf(STATE_BLOCK_END, start);
	const tail = end < 0 ? "" : summary.slice(end + STATE_BLOCK_END.length);
	return `${summary.slice(0, start).trimEnd()}${tail}`.trimEnd();
}

/** The summary with the state block appended (replacing any old one). */
export function withStateBlock(summary: string, block: string | undefined): string {
	const base = stripStateBlock(summary).trimEnd();
	if (!block?.trim()) return base;
	return `${base}\n\n${STATE_BLOCK_START}\n${block.trim()}\n${STATE_BLOCK_END}`;
}
