/**
 * The summary prompt of Helm's background compaction: a thin checkpoint. The summary carries only
 * what the model needs to keep going (goal, state, decisions, next step, preferences, files,
 * errors) plus pointers, history refs (`helm-102:3f9a1c0e`) to the moments it may need again; the
 * details stay in helmd's history index, which the model reads with `history_read` / `history_search`.
 * Also the "update" variant that merges the previous summary with the newer history, the hard size
 * cap, the recall note the summary ends with and the deterministic Helm state block of agents.
 */

import type { CompactionRole } from "../../protocol/config.ts";
import { REQUEST_BLOCK_END, REQUEST_BLOCK_START } from "./user-request.ts";

/** The headings every summary must have, in this order. */
export const SUMMARY_SECTIONS = [
	"Goal",
	"Current State",
	"Decisions",
	"Next Step",
	"User Preferences",
	"Files & Branches",
	"Errors",
	"Pointers",
] as const;

/** Hard cap of the model-written part of a summary, in tokens (characters / 4). */
export const SUMMARY_MAX_TOKENS = 2000;
/** At most this many pointers. */
export const MAX_POINTERS = 15;

export const SUMMARY_SYSTEM_PROMPT =
	"You write thin context checkpoints. You read a conversation between a user and an AI agent and write a short structured checkpoint that lets the agent continue the work. The full conversation stays searchable by the agent, so the checkpoint keeps only what is needed to continue plus pointers to where details are. Do NOT continue the conversation and do NOT answer questions in it. Output only the checkpoint.";

const TEMPLATE = `## Goal
- What the user wants overall / the task, in one to three bullets.

## Current State
- Where the work stands right now: done, in progress (exact state: uncommitted, committed on branch X, pushed, merged, deployed), blocked on whom.

## Decisions
- **Decision**: why (only decisions still in force).

## Next Step
1. The next concrete steps, in order, and open items.

## User Preferences
- Preferences and constraints the user stated in this stretch ("- none" when none).

## Files & Branches
- path or branch: why it matters (at most 10).

## Errors
- Unresolved errors only, with the exact message ("- none" when none).

## Pointers
- \`<ref>\`: what is there, in one line (e.g. "full test failure output", "user's answer on the token scope").`;

function rules(pointers: boolean): string {
	const pointerRules = pointers
		? `- Every message in the conversation starts with its history ref in brackets, like [ref helm-102:3f9a1c0e]. Under Pointers, list up to ${MAX_POINTERS} refs to moments the agent may need again (a user's answer or instruction, a key tool result, a failure output, a report, a design discussion), copying the ref exactly from the conversation or the previous checkpoint. One line each, written \`helm-102:3f9a1c0e\`: what is there. Point to moments worth rereading, not routine steps (file reads, listings and searches can simply be redone).
- Do not copy details a pointer can recover: tool output, file contents, logs, long lists. Point to them instead.`
		: `- Under Pointers write "- none".
- Do not copy tool output, file contents or logs.`;
	return `Rules:
- Be brief: the whole checkpoint must stay under ${SUMMARY_MAX_TOKENS} tokens (aim for 600-1200). Terse bullets, no prose paragraphs, no step-by-step narration of what was done.
- Keep every heading, even when a section is empty (write "- none").
${pointerRules}
- Preserve exact identifiers needed to continue: file paths, branch names, commit hashes, thread ids, ids, URLs.
- Carry forward user requests that are not done yet; drop ones that are finished or withdrawn.
- Do not include standing instructions (system prompt, AGENTS.md, THREADS.md, rules files): they are supplied again separately.
- Do not mention that this is a summary or a compaction.`;
}

const ROLE_NOTES: Record<CompactionRole, string> = {
	agent: `This agent is a Helm agent: a long-lived coordinator that starts threads (ids like "board-12"), reads their reports and asks the user through needs-you items. NOTES.md (its plan and memory) and RECENT.md (Helm's summary of its recent work) in its Drive hold the plan; both are re-read after this checkpoint, so do not copy them.
- In Current State, name each active thread by id with what it was asked and its last known result, in one line each.
- Record every question to the user that is still open, and answers the user gave in this stretch (point to the answer).`,
	thread: `This agent is a Helm thread: it works on one task in a git worktree and its final message is a report to its agent. Its task statement is supplied again separately: summarise it in one line under Goal.
- In Current State, record files changed, tests and checks run with their result (pass/fail, not their output), commits on the branch and what is left.`,
	dispatch: `This agent is Helm's Orchestrator: it routes the user's messages to agents and answers questions about them.
- Record which agent the user last talked to, open questions and pending routing decisions.`,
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
	/** Whether the conversation carries history refs (then the summary lists pointers). */
	pointers?: boolean;
}

/** The user message of the summary request. */
export function buildSummaryPrompt(input: SummaryPromptInput): string {
	const role = ROLE_NOTES[input.role];
	const ruleText = rules(input.pointers === true);
	const previous = input.previousSummary ? stripHelmBlocks(input.previousSummary).trim() : "";
	if (previous) {
		return `Update the checkpoint below with the newer conversation that follows it. The result replaces both: merge them into one checkpoint with the same template. Newer history takes precedence; drop what it made obsolete, including pointers that no longer matter.

${role}

<previous-checkpoint>
${previous}
</previous-checkpoint>

${conversationBlock(input.conversation)}

Write the updated checkpoint with exactly this template:

${TEMPLATE}

${ruleText}`;
	}
	return `Write a checkpoint of the conversation below.

${role}

${conversationBlock(input.conversation)}

Write the checkpoint with exactly this template:

${TEMPLATE}

${ruleText}`;
}

/** The follow-up when a reply skipped the template. */
export const TEMPLATE_NUDGE = `Your reply did not follow the template. Rewrite it with exactly these headings, in this order: ${SUMMARY_SECTIONS.map((s) => `## ${s}`).join(", ")}. Output only the checkpoint.`;

/** The follow-up when a reply is over the size cap. */
export function lengthNudge(tokens: number): string {
	return `Your checkpoint is about ${tokens} tokens; the limit is ${SUMMARY_MAX_TOKENS}. Rewrite it shorter with the same headings: cut narration and detail that a pointer can recover. Output only the checkpoint.`;
}

/** Whether a reply has every heading of the template. */
export function hasTemplate(text: string): boolean {
	return SUMMARY_SECTIONS.every((section) => new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`, "im").test(text));
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Tokens of a summary as the cap counts them (characters / 4). */
export function summaryTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------- pointers and the cap

/** A history ref: `<threadId>:<entryId>` (thread ids contain `-`, entry ids are hex-like). */
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9]+$/;

export function isHistoryRef(text: string): boolean {
	return REF.test(text);
}

export interface Pointer {
	ref: string;
	what: string;
}

/** One pointer line: `- \`ref\`: what` (backticks, brackets, a "ref " prefix and the colon optional). */
const POINTER_LINE =
	/^\s*(?:[-*]|\d+\.)\s+(?:\*\*)?\[?(?:ref\s+)?`?([A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9]+)`?\]?(?:\*\*)?\s*(?:[:–—-]\s*)?(.*)$/i;

const BARE_POINTER_LINE = /^\s*(?:[-*]|\d+\.)\s+\[?(?:ref\s+)?`?([A-Za-z0-9]{6,})`?\]?\s*(?:[:–—-]\s*)?(.*)$/i;

export function parsePointer(line: string): Pointer | undefined {
	const m = POINTER_LINE.exec(line);
	if (!m?.[1] || !isHistoryRef(m[1])) return undefined;
	return { ref: m[1], what: (m[2] ?? "").trim() };
}

export function formatPointer(p: Pointer): string {
	return p.what ? `- \`${p.ref}\`: ${p.what}` : `- \`${p.ref}\``;
}

interface Section {
	heading: string;
	lines: string[];
}

function splitSections(text: string): { head: string[]; sections: Section[] } {
	const head: string[] = [];
	const sections: Section[] = [];
	for (const line of text.split("\n")) {
		if (/^##\s+\S/.test(line)) sections.push({ heading: line.trim(), lines: [] });
		else if (sections.length > 0) sections[sections.length - 1]!.lines.push(line);
		else head.push(line);
	}
	return { head, sections };
}

function joinSections(head: string[], sections: Section[]): string {
	const parts = [head.join("\n").trim(), ...sections.map((s) => `${s.heading}\n${trimLines(s.lines).join("\n")}`)];
	return parts.filter(Boolean).join("\n\n");
}

function trimLines(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && !lines[start]!.trim()) start++;
	while (end > start && !lines[end - 1]!.trim()) end--;
	return lines.slice(start, end);
}

/**
 * Normalise the Pointers section: keep well-formed refs (those in `known` when given), at most
 * `MAX_POINTERS`, no duplicates, one `- \`ref\`: what` line each; "- none" when nothing is left.
 */
export function cleanPointers(summary: string, known?: ReadonlySet<string>): string {
	const { head, sections } = splitSections(summary);
	const section = sections.find((s) => /^##\s+Pointers\s*$/i.test(s.heading));
	if (!section) return summary;
	// A bare entry id (the model dropped the thread part) is completed from the known refs.
	const byEntry = new Map<string, string>();
	for (const ref of known ?? []) byEntry.set(ref.slice(ref.lastIndexOf(":") + 1), ref);
	const seen = new Set<string>();
	const kept: string[] = [];
	for (const line of section.lines) {
		const bare = BARE_POINTER_LINE.exec(line);
		const full = bare?.[1] ? byEntry.get(bare[1]) : undefined;
		const p = full ? { ref: full, what: (bare?.[2] ?? "").trim() } : parsePointer(line);
		if (!p || seen.has(p.ref) || (known && !known.has(p.ref))) continue;
		seen.add(p.ref);
		if (kept.length < MAX_POINTERS) kept.push(formatPointer(p));
	}
	section.lines = kept.length > 0 ? kept : ["- none"];
	return joinSections(head, sections);
}

/** The refs listed under Pointers. */
export function pointersOf(summary: string): Pointer[] {
	const section = splitSections(stripHelmBlocks(summary)).sections.find((s) => /^##\s+Pointers\s*$/i.test(s.heading));
	return (section?.lines ?? []).map(parsePointer).filter((p): p is Pointer => p !== undefined);
}

const CUT_MARK = "- […cut to fit the size cap]";

/**
 * Enforce the hard cap: while the summary is over `maxTokens`, drop the last line of its longest
 * section (headings stay, so the template survives). Text without headings is cut at a line.
 */
export function capSummary(summary: string, maxTokens = SUMMARY_MAX_TOKENS): string {
	const maxChars = maxTokens * 4;
	if (summary.length <= maxChars) return summary;
	const { head, sections } = splitSections(summary);
	if (sections.length === 0) {
		const cut = summary.slice(0, maxChars - CUT_MARK.length - 1);
		const nl = cut.lastIndexOf("\n");
		return `${nl > maxChars / 2 ? cut.slice(0, nl) : cut}\n${CUT_MARK}`;
	}
	// The content of each section, without a cut mark added earlier.
	const content = sections.map((s) => trimLines(s.lines));
	const cut = new Set<number>();
	const render = () => {
		sections.forEach((s, i) => {
			s.lines = cut.has(i) ? [...content[i]!, CUT_MARK] : content[i]!;
		});
		return joinSections(head, sections);
	};
	const size = (i: number) => content[i]!.reduce((n, l) => n + l.length + 1, 0);
	let text = render();
	while (text.length > maxChars) {
		let longest = -1;
		for (let i = 0; i < content.length; i++) if (size(i) > 0 && (longest < 0 || size(i) > size(longest))) longest = i;
		if (longest < 0) break;
		const lines = content[longest]!;
		const removed = lines.pop()!;
		// One huge line: shorten it rather than dropping the section's only content.
		if (lines.length === 0 && removed.length > 400) lines.push(`${removed.slice(0, Math.floor(removed.length / 2))}…`);
		cut.add(longest);
		text = render();
	}
	return text.length > maxChars ? text.slice(0, maxChars) : text;
}

// ---------------------------------------------------------------- recall note and state block

export const RECALL_BLOCK_START = "<helm-recall>";
export const RECALL_BLOCK_END = "</helm-recall>";
export const STATE_BLOCK_START = "<helm-state>";
export const STATE_BLOCK_END = "</helm-state>";

/**
 * The fixed note at the end of every summary: details are not lost, they are in the history.
 * `threadId` is the session's own history thread (`<agent>-agent` for an agent, the thread id).
 */
export function recallNote(role: CompactionRole, threadId: string | undefined): string | undefined {
	if (role === "dispatch" || !threadId) return undefined;
	const lines = [
		"This checkpoint is deliberately thin: tool output, file contents and step-by-step detail are left out.",
		`When you need a detail, call history_read with a ref from Pointers (e.g. ref: "${threadId}:<entry>") or history_search (thread: "${threadId}") instead of redoing the work.`,
	];
	if (role === "agent") lines.push("Your plan and memory are in NOTES.md and RECENT.md in your Drive.");
	return lines.join("\n");
}

function stripBlock(summary: string, start: string, end: string): string {
	const at = summary.indexOf(start);
	if (at < 0) return summary;
	const close = summary.indexOf(end, at);
	const tail = close < 0 ? "" : summary.slice(close + end.length);
	return `${summary.slice(0, at).trimEnd()}${tail}`.trimEnd();
}

/** Remove a Helm state block (it is rebuilt from helmd, never carried through the model). */
export function stripStateBlock(summary: string): string {
	return stripBlock(summary, STATE_BLOCK_START, STATE_BLOCK_END);
}

/** Remove the quoted user request, the recall note and the state block: what the model wrote. */
export function stripHelmBlocks(summary: string): string {
	const rest = stripBlock(stripStateBlock(summary), RECALL_BLOCK_START, RECALL_BLOCK_END);
	return stripBlock(rest, REQUEST_BLOCK_START, REQUEST_BLOCK_END);
}

/** The summary with the state block appended (replacing any old one). */
export function withStateBlock(summary: string, block: string | undefined): string {
	const base = stripStateBlock(summary).trimEnd();
	if (!block?.trim()) return base;
	return `${base}\n\n${STATE_BLOCK_START}\n${block.trim()}\n${STATE_BLOCK_END}`;
}

/**
 * The final summary: what the model wrote, the user's request quoted verbatim (agents, a block from
 * `formatRequestBlock`), the recall note, then the state block.
 */
export function finishSummary(
	summary: string,
	note: string | undefined,
	block: string | undefined,
	request?: string,
): string {
	let base = stripHelmBlocks(summary).trimEnd();
	if (request?.trim()) base = `${base}\n\n${request.trim()}`;
	if (note?.trim()) base = `${base}\n\n${RECALL_BLOCK_START}\n${note.trim()}\n${RECALL_BLOCK_END}`;
	return withStateBlock(base, block);
}
