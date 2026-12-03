/**
 * The text helmd itself sends into threads: a captain's first message, crew reports, the notice
 * after a cancelled dialog, restart notes, and the note about a message the user moved away.
 * Kept in one place so the wording is easy to tune. Every message helmd sends a thread starts
 * with `[helm]` (the captain and crew prompts tell the models so); the scheduler's message does
 * too (scheduler.ts).
 */

import { type Artifact, type ArtifactComment, artifactLink } from "../../protocol/artifacts.ts";
import type { Captain, DigestItem, Thread, ThreadState } from "../../protocol/model.ts";
import { truncateText } from "../../store/store.ts";

/** How much of a crew thread's last reply goes into a report; the rest is a `crew_read` away. */
export const REPORT_REPLY_MAX_CHARS = 2000;

/**
 * A new captain's first message: who it is and how to get set up. With `userText` (the user
 * created the captain with a first message), that message follows, and the captain answers it;
 * the whole text is delivered as the user's message so the answer reaches Dispatch.
 */
export function firstCaptainMessage(captain: Captain, drivePath: string, userText?: string): string {
	const lines = [
		`[helm] You are the new captain "${captain.name}" (id \`${captain.id}\`${captain.alias ? `, alias @${captain.alias}` : ""}). This is your first turn.`,
		"",
		`Your purpose: ${captain.purpose}`,
		"",
		`Your Drive is ${drivePath}. Its AGENTS.md holds your rules, CREW.md the rules every crew thread reads, and NOTES.md your plan.`,
	];
	if (captain.projectDir) lines.push(`Crew threads start from the project at ${captain.projectDir}.`);
	lines.push(
		"",
		"Get set up: write your rules (which models to use for what, what needs the user's approval) into AGENTS.md, the crew rules into CREW.md, and a first plan into NOTES.md. Then set your digest with a one-line headline. Do not start crew threads until there is work to do.",
		"",
	);
	if (userText?.trim()) {
		lines.push(
			"Then answer the user's first message below; your reply is shown to them. Keep it to a few sentences.",
			"",
			"The user's first message:",
			"",
			userText.trim(),
		);
	} else {
		lines.push("Reply with two or three sentences on how you will run this area.");
	}
	return lines.join("\n");
}

/**
 * The user's answer to a needs-you item (`needsYou.answer`), delivered to the captain as the
 * user's message. Quotes the item and the answer and says what to do next.
 */
export function needsYouAnswerMessage(
	item: Pick<DigestItem, "id" | "text" | "options">,
	answer: { option?: string; text?: string },
): string {
	const quote = (text: string): string =>
		text
			.trim()
			.split("\n")
			.map((line) => `> ${line}`)
			.join("\n");
	const lines = [`[helm] The user answered your needs-you item \`${item.id}\`: "${item.text}"`, ""];
	if (answer.option) lines.push(`They picked: **${answer.option}**`);
	if (answer.text?.trim()) {
		if (answer.option) lines.push("");
		lines.push(answer.option ? "And wrote:" : "Their answer:", "", quote(answer.text));
	}
	lines.push(
		"",
		`Act on it, then resolve the item (needs_you resolve, itemId \`${item.id}\`). Until you do, the user sees it as answered and waiting for you. If the answer raises a new question, add a new item instead of leaving this one open.`,
	);
	return lines.join("\n");
}

/** Longest quote of a moved message in the note to the captain it was taken from. */
const MOVED_QUOTE_CHARS = 200;

/** Told (as a steer) to the captain a message was rerouted away from (`routing.correct`). */
export function movedMessageNote(text: string, to: Pick<Captain, "name">): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const quote = flat.length > MOVED_QUOTE_CHARS ? `${flat.slice(0, MOVED_QUOTE_CHARS)}…` : flat;
	return `[helm] The user moved their message "${quote}" to captain ${to.name}. It was not for you: stop any work you started for it (stop or archive crew threads you started for it) and do not reply about it.`;
}

/** Told (as a steer) to the captain one part of a split message was rerouted away from. */
export function movedPartNote(part: string, to: Pick<Captain, "name">): string {
	const flat = part.replace(/\s+/g, " ").trim();
	const quote = flat.length > MOVED_QUOTE_CHARS ? `${flat.slice(0, MOVED_QUOTE_CHARS)}…` : flat;
	return `[helm] The user moved one part of their split message, "${quote}", to captain ${to.name}. That part is not for you: stop any work you started for it and do not reply about it. Any other part of that message that is yours still stands.`;
}

export interface ReportItem {
	/**
	 * `tasks`: not a crew report but helmd telling the captain that tasks became ready (`text` is
	 * the list); `threadId` is then the captain's own thread. Absent: a crew report.
	 */
	kind?: "tasks";
	threadId: string;
	name: string;
	state: ThreadState;
	/** Final assistant text of the run. */
	text: string;
	needs?: string;
	error?: string;
	/** Report files the thread wrote during the run (crew.report), and artifacts it published (Markdown links). */
	files?: string[];
	/** Free-form note from helmd (restart, crash, loop guard). */
	note?: string;
	/** What the thread runs on and spent so far: "model (kind), thinking t, n turns, $x" (`formatRunLine`). */
	run?: string;
	/** The thread's task: how many tasks wait on it, and how to mark it done (docs/design/tasks.md). */
	task?: string;
	/** Set by the report loop guard: this report does not wake the captain by itself. */
	quiet?: boolean;
	time: string;
}

function stateLabel(item: ReportItem): string {
	switch (item.state) {
		case "idle":
			return "finished its turn";
		case "needs_input":
			return "needs input";
		case "error":
			return "failed";
		case "interrupted":
			return "was interrupted";
		case "stopped":
			return "stopped";
		case "running":
			return "is still running";
		default:
			return item.state;
	}
}

/** A `Supervisor.noteArtifact` entry among a run's report files. */
function isArtifactEntry(file: string): boolean {
	return file.startsWith("[") && file.includes("](helm://artifact/");
}

export function reportMessage(items: ReportItem[]): string {
	const crew = items.filter((item) => item.kind !== "tasks").length;
	const header =
		crew === 0
			? "[helm] Tasks"
			: crew === 1 && items.length === 1
				? "[helm] Crew report"
				: `[helm] Crew reports (${items.length}, batched while you were busy)`;
	const blocks = items.map((item) => (item.kind === "tasks" ? `## Tasks now ready\n\n${item.text}` : crewBlock(item)));
	return [header, ...blocks].join("\n\n");
}

function crewBlock(item: ReportItem): string {
	const lines = [`## ${item.name} (\`${item.threadId}\`) ${stateLabel(item)}`];
	if (item.run) lines.push(`Ran on: ${item.run}`);
	if (item.note) lines.push(`Note: ${item.note}`);
	if (item.needs) lines.push(`Question: ${item.needs}`);
	if (item.error) lines.push(`Error: ${item.error}`);
	if (item.text) {
		const text = truncateText(item.text, REPORT_REPLY_MAX_CHARS);
		lines.push("", text);
		if (text.length < item.text.length) {
			lines.push("", `(Truncated: ${item.text.length} characters. Use crew_read on ${item.threadId} for the rest.)`);
		}
	} else if (item.state === "idle") {
		lines.push("", "(No reply text.)");
	}
	const artifacts = (item.files ?? []).filter(isArtifactEntry);
	const files = (item.files ?? []).filter((f) => !isArtifactEntry(f));
	if (files.length > 0) lines.push("", `Report files: ${files.join(", ")}`);
	if (artifacts.length > 0) lines.push("", `Artifacts published: ${artifacts.join(", ")}`);
	if (item.task) lines.push("", item.task);
	return lines.join("\n");
}

export function dialogNotice(thread: Thread, title: string): string {
	const how =
		thread.role === "crew"
			? "If you need a decision, call the ask_captain tool with your question, and finish your turn."
			: "If you need the user's decision, add it to your needs-you list (needs_you tool) and say so in your reply.";
	return `[helm] An extension asked for a dialog ("${title}"), but no one is at this thread's keyboard, so helm cancelled it. ${how}`;
}

export const INTERRUPTED_CAPTAIN_NOTE =
	"[helm] helmd restarted while your last turn was running, so that turn was cut short. Check your notes and crew (crew_list), then continue where you left off.";

/** Part of a report (inside the `[helm]` report message), not a message of its own. */
export const INTERRUPTED_CREW_NOTE =
	"helmd restarted while this thread was running; its turn was cut short. Send it a message (crew_send) to resume it.";

/** Sent to a thread a draining restart paused, when the next helmd starts (or the restart is cancelled). */
export const RESUME_AFTER_RESTART_NOTE =
	"[helm] helmd restarted while you were working; your turn was paused between tool calls for it. Continue where you left off.";

/** The same, when the restart was cancelled after the thread was paused. */
export const RESUME_AFTER_CANCELLED_RESTART_NOTE =
	"[helm] helm paused your turn between tool calls for a helmd restart that was then cancelled. Continue where you left off.";

/** Sent to a thread whose run stopped on a network error, once the network is back (docs/DESIGN.md "Offline"). */
export const RESUME_AFTER_NETWORK_NOTE =
	"[helm] Your last run stopped on a network error (the host lost its internet connection). The network is back: continue where you left off.";

export function crashNote(code: number | null, signal: string | null): string {
	return `The Pi process exited unexpectedly (code ${code ?? "none"}${signal ? `, signal ${signal}` : ""}).`;
}

/** Longest quoted passage of a comment in the message (the agent has the whole text). */
const COMMENT_QUOTE_CHARS = 1200;

/**
 * The user's comments on an artifact (`artifact.sendComments`), delivered as the user's message
 * to the thread that published it (or, when that thread is archived or gone, to its captain:
 * `fallbackFrom` names it). Each comment: its version, where the passage is (headings and line),
 * the passage as a quote of its markdown source, and the comment.
 */
export function artifactCommentsMessage(input: {
	artifact: Pick<Artifact, "id" | "title" | "version" | "captainId">;
	comments: readonly Pick<ArtifactComment, "version" | "anchor" | "text">[];
	fallbackFrom?: Pick<Thread, "id" | "name">;
}): string {
	const { artifact, comments } = input;
	const n = comments.length;
	const link = artifactLink(artifact.captainId, artifact.id);
	const lines = [
		`[helm] The user left ${n === 1 ? "a comment" : `${n} comments`} on the artifact "${artifact.title}" (id \`${artifact.id}\`, latest v${artifact.version}, ${link}).`,
	];
	if (input.fallbackFrom) {
		lines.push(
			"",
			`It was published by crew thread "${input.fallbackFrom.name}" (${input.fallbackFrom.id}), which is archived or gone, so the comments came to you: revise it yourself or hand them to a crew thread.`,
		);
	}
	for (const [i, c] of comments.entries()) {
		const old = c.version !== artifact.version ? ` (the latest is v${artifact.version})` : "";
		lines.push("");
		if (!c.anchor) {
			lines.push(`${i + 1}. On the whole document, v${c.version}${old}:`);
		} else {
			const where = c.anchor.headings?.length ? `under "${c.anchor.headings.join(" › ")}", ` : "";
			lines.push(`${i + 1}. On v${c.version}${old}, ${where}line ${c.anchor.line}:`);
			const quote = truncateText(c.anchor.quote.trim(), COMMENT_QUOTE_CHARS);
			lines.push(...quote.split("\n").map((line) => (line ? `   > ${line}` : "   >")));
		}
		lines.push(
			"",
			...c.text
				.trim()
				.split("\n")
				.map((line) => (line ? `   ${line}` : "")),
		);
	}
	lines.push(
		"",
		`Revise the document for these comments, then publish the new version with artifact_publish and the same id (\`${artifact.id}\`), with a note saying what changed. The quotes are the markdown source of the version named; find them there. If a comment needs no change, say why in your reply.`,
	);
	return lines.join("\n");
}
