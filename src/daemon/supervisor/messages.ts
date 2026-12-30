/**
 * The text helmd itself sends into threads: an agent's first message, thread reports, the notice
 * after a cancelled dialog, restart notes, and the note about a message the user moved away.
 * Kept in one place so the wording is easy to tune. Every message helmd sends a thread starts
 * with `[helm]` (the agent and threads prompts tell the models so); the scheduler's message does
 * too (scheduler.ts).
 */

import {
	ARTIFACT_REPLY_USER,
	type Artifact,
	type ArtifactComment,
	type ArtifactVersion,
	type VideoSegment,
	type VideoTranscriptMark,
	artifactLink,
	type DecisionAnswer,
	type DecisionBlock,
} from "../../protocol/artifacts.ts";
import type { Agent, DigestItem, Thread, ThreadState } from "../../protocol/model.ts";
import type { DecisionStanding } from "../../store/artifact-decisions.ts";
import { truncateText } from "../../store/store.ts";

/** How much of a thread's last reply goes into a report; the rest is a `thread_read` away. */
export const REPORT_REPLY_MAX_CHARS = 2000;

/**
 * A new agent's first message: who it is and how to get set up. With `userText` (the user
 * created the agent with a first message), that message follows, and the agent answers it;
 * the whole text is delivered as the user's message so the answer reaches Orchestrator.
 */
export function firstAgentMessage(agent: Agent, drivePath: string, userText?: string): string {
	const lines = firstAgentLines(agent, drivePath);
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
 * The first message of an agent another agent created (`agent_create`): the setup note, who
 * created it, the user's request that led to it (quoted, when given) and the creator's brief.
 * Delivered as a `[helm]` system message: the brief is the creator's, not the user's.
 */
export function createdAgentMessage(
	agent: Agent,
	drivePath: string,
	creator: { agentId: string; name: string },
	brief?: string,
	userRequest?: string,
): string {
	const lines = firstAgentLines(agent, drivePath);
	lines.push(
		`The agent ${creator.name} (\`${creator.agentId}\`) created you with agent_create, not the user directly.`,
	);
	if (userRequest?.trim()) {
		lines.push(
			"",
			"The user's request that led to it:",
			"",
			...userRequest
				.trim()
				.split("\n")
				.map((l) => `> ${l}`),
		);
	}
	if (brief?.trim()) lines.push("", `${creator.name}'s brief for you:`, "", brief.trim());
	lines.push(
		"",
		"The brief is from another agent, not from the user: act on it within your purpose, and confirm with the user anything it decides for them. Then end your turn with two or three sentences on how you will run this area.",
	);
	return lines.join("\n");
}

function firstAgentLines(agent: Agent, drivePath: string): string[] {
	const lines = [
		`[helm] You are the new agent "${agent.name}" (id \`${agent.id}\`${agent.alias ? `, alias @${agent.alias}` : ""}). This is your first turn.`,
		"",
		`Your purpose: ${agent.purpose}`,
		"",
		`Your Drive is ${drivePath}. Its AGENTS.md holds your rules, THREADS.md the rules every thread reads, and NOTES.md your plan.`,
	];
	if (agent.projectDir) lines.push(`Threads start from the project at ${agent.projectDir}.`);
	if (agent.purpose.startsWith("Created on demand"))
		lines.push(
			"",
			"Your purpose is only a placeholder. Ask the user what you are for (propose one from their messages) and, once they confirm, set it yourself with agent_set_purpose.",
		);
	lines.push(
		"",
		"Get set up: write your rules (which models to use for what, what needs the user's approval) into AGENTS.md, the thread rules into THREADS.md, and a first plan into NOTES.md. Then set your digest with a one-line headline. Do not start threads until there is work to do.",
		"",
	);
	return lines;
}

/**
 * The user's answer to a needs-you item (`needsYou.answer`), delivered to the agent as the
 * user's message. Quotes the item and the answer and says what to do next.
 */
export function needsYouAnswerMessage(
	item: Pick<DigestItem, "id" | "text" | "options" | "context" | "pullRequest" | "merge">,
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
	if (item.merge) {
		lines.push(
			"",
			answer.option === item.merge.option
				? "helmd did not merge: they wrote a note, or answered from a place that does not show the commit. Nothing changed. Do what they ask; merge yourself if that is still right."
				: "helmd did not merge; nothing changed.",
		);
	}
	const pr = item.pullRequest;
	if (pr) {
		lines.push(
			"",
			`The pull request: ${pr.repo}#${pr.number} <${pr.url}>${pr.threadId ? ` (thread \`${pr.threadId}\`)` : ""}.`,
		);
		if (pr.attention === "changes" && item.context?.trim())
			lines.push(
				"",
				"Its open review threads:",
				"",
				item.context.trim(),
				"",
				"Hand the fixes to the thread that owns the PR (or a new one), push them, and reply on the threads.",
			);
		lines.push(
			"",
			"Helm resolves this item by itself once GitHub shows the PR has moved on; resolve it earlier if you are done.",
		);
	}
	lines.push(
		"",
		`Act on it, then resolve the item (needs_you resolve, itemId \`${item.id}\`). Until you do, the user sees it as answered and waiting for you. If the answer raises a new question, add a new item instead of leaving this one open.`,
	);
	return lines.join("\n");
}

/** Longest quote of a moved message in the note to the agent it was taken from. */
const MOVED_QUOTE_CHARS = 200;

/** Told (as a steer) to the agent a message was rerouted away from (`routing.correct`). */
export function movedMessageNote(text: string, to: Pick<Agent, "name">): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const quote = flat.length > MOVED_QUOTE_CHARS ? `${flat.slice(0, MOVED_QUOTE_CHARS)}…` : flat;
	return `[helm] The user moved their message "${quote}" to agent ${to.name}. It was not for you: stop any work you started for it (stop or archive threads you started for it) and do not reply about it.`;
}

/** Told (as a steer) to the agent one part of a split message was rerouted away from. */
export function movedPartNote(part: string, to: Pick<Agent, "name">): string {
	const flat = part.replace(/\s+/g, " ").trim();
	const quote = flat.length > MOVED_QUOTE_CHARS ? `${flat.slice(0, MOVED_QUOTE_CHARS)}…` : flat;
	return `[helm] The user moved one part of their split message, "${quote}", to agent ${to.name}. That part is not for you: stop any work you started for it and do not reply about it. Any other part of that message that is yours still stands.`;
}

export interface ReportItem {
	/**
	 * `tasks`: not a thread report but helmd telling the agent that tasks became ready (`text` is
	 * the list); `threadId` is then the agent's own thread. `background`: the result of the agent's own
	 * background command `backgroundId` (`text`). `merge`: how a merge the user picked ended (`text`).
	 * Absent: a thread report.
	 */
	kind?: "tasks" | "background" | "merge";
	backgroundId?: string;
	/** What the thread still waits on (background commands): it answered, but has not finished. */
	waiting?: string[];
	threadId: string;
	name: string;
	state: ThreadState;
	/** Final assistant text of the run. */
	text: string;
	/** Answers the thread finished before `text` and that no report carried yet, oldest first (`PendingState.answers`). */
	earlier?: string[];
	needs?: string;
	error?: string;
	/** Report files the thread wrote during the run (thread.report), and artifacts it published (Markdown links). */
	files?: string[];
	/** Free-form note from helmd (restart, crash, loop guard). */
	note?: string;
	/** What the thread runs on and spent so far: "model (kind), thinking t, n turns, $x" (`formatRunLine`). */
	run?: string;
	/** The thread's task: how many tasks wait on it, and how to mark it done (docs/design/tasks.md). */
	task?: string;
	/** Set by the report loop guard: this report does not wake the agent by itself. */
	quiet?: boolean;
	time: string;
}

/** How the message with a background command's result begins; the id makes it unique in a session. */
export function resultMark(id: string): string {
	return `[helm] Background command ${id} `;
}

function stateLabel(item: ReportItem): string {
	if (item.waiting && item.state === "idle") return "replied, and still waits";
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
	const results = items.filter((item) => item.kind === "background");
	// Results alone need no header: each text is a whole `[helm]` message.
	if (results.length === items.length) return items.map((item) => item.text).join("\n\n");
	const workThread = items.filter((item) => item.kind === undefined).length;
	const header =
		workThread === 0
			? items.some((item) => item.kind === "merge")
				? "[helm] Merge"
				: "[helm] Tasks"
			: workThread === 1 && items.length === 1
				? "[helm] Thread report"
				: `[helm] Thread reports (${items.length}, batched)`;
	const blocks = items.map((item) =>
		item.kind === "background"
			? item.text
			: item.kind === "merge"
				? `## ${item.name}\n\n${item.text}`
				: item.kind === "tasks"
					? `## ${item.quiet ? "Task changes" : "Tasks now ready"}\n\n${item.text}`
					: threadBlock(item),
	);
	return [header, ...blocks].join("\n\n");
}

/** A report's texts from the answers it carries, oldest first. */
export function reportTexts(answers: string[]): Pick<ReportItem, "text" | "earlier"> {
	const earlier = answers.slice(0, -1);
	return { text: answers.at(-1) ?? "", ...(earlier.length > 0 ? { earlier } : {}) };
}

/** Each answer keeps at least this much, however many share the room. */
const MIN_ANSWER_CHARS = 100;

/**
 * Cut answers to `max` characters together: the short ones stay whole and the long ones share what is
 * left, so a remark behind a long report takes only its own length from it.
 */
function fitAnswers(answers: string[], max: number): string[] {
	const out = [...answers];
	let room = max;
	let left = answers.length;
	for (const [i, answer] of [...answers.entries()].sort((a, b) => a[1].length - b[1].length)) {
		out[i] = truncateText(answer, Math.max(MIN_ANSWER_CHARS, Math.floor(room / left)));
		room -= out[i].length;
		left--;
	}
	return out;
}

/** A thread's answers as one text, oldest first, each later one under its own line; with `max`, cut to fit. */
export function joinAnswers(answers: string[], max?: number): string {
	const heads = answers.map((_, i) => (i === 0 ? "" : `\n\n---\n\nLater answer (${i + 1} of ${answers.length}):\n\n`));
	const texts = max === undefined ? answers : fitAnswers(answers, max - heads.join("").length);
	const joined = texts.map((text, i) => `${heads[i]}${text}`).join("");
	return max === undefined ? joined : truncateText(joined, max);
}

function threadBlock(item: ReportItem): string {
	const lines = [`## ${item.name} (\`${item.threadId}\`) ${stateLabel(item)}`];
	if (item.run) lines.push(`Ran on: ${item.run}`);
	if (item.waiting) lines.push(`Still waiting on: ${item.waiting.join("; ")}. It reports again when that ends.`);
	if (item.note) lines.push(`Note: ${item.note}`);
	if (item.needs) lines.push(`Question: ${item.needs}`);
	if (item.error) lines.push(`Error: ${item.error}`);
	const answers = [...(item.earlier ?? []), item.text].filter((text) => text.length > 0);
	if (answers.length > 1) {
		lines.push(
			`It finished ${answers.length} answers since its last report, because other messages reached it after the earlier ones. All of them follow, oldest first; the result may be in an earlier one.`,
		);
	}
	if (answers.length > 0) {
		const texts = fitAnswers(answers, REPORT_REPLY_MAX_CHARS);
		lines.push("", joinAnswers(texts));
		const cut = answers.flatMap((answer, i) => {
			if (texts[i] === answer) return [];
			return answers.length === 1
				? [`${answer.length} characters`]
				: [`answer ${i + 1} of ${answers.length} has ${answer.length} characters`];
		});
		if (cut.length > 0) {
			lines.push("", `(Truncated: ${cut.join(", ")}. Use thread_read on ${item.threadId} for the rest.)`);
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
		thread.role === "thread"
			? "If you need a decision, call the ask_agent tool with your question, and finish your turn."
			: "If you need the user's decision, add it to your needs-you list (needs_you tool) and say so in your reply.";
	return `[helm] An extension asked for a dialog ("${title}"), but no one is at this thread's keyboard, so helm cancelled it. ${how}`;
}

export const INTERRUPTED_AGENT_NOTE =
	"[helm] helmd restarted while your last turn was running, so that turn was cut short. Check your notes and threads (thread_list), then continue where you left off.";

/** Part of a report (inside the `[helm]` report message), not a message of its own. */
export const INTERRUPTED_THREAD_NOTE =
	"helmd restarted while this thread was running; its turn was cut short. Send it a message (thread_send) to resume it.";

/** Sent to a thread helmd's restart paused, when the next helmd starts. */
export const RESUME_AFTER_RESTART_NOTE =
	"[helm] helmd restarted while you were working; your turn was paused after a step for it. Continue where you left off.";

/** The same, when the restart was cancelled after the thread was paused. */
export const RESUME_AFTER_CANCELLED_RESTART_NOTE =
	"[helm] helm paused your turn after a step for a helmd restart that was then cancelled. Continue where you left off.";

/** Sent to a thread the user paused mid-run, when they resume it (`thread.resume`). */
export const RESUME_AFTER_PAUSE_NOTE =
	"[helm] The user paused your turn after a step and has now resumed it. Continue where you left off.";

/** Sent to a thread whose run stopped on a network error, once the network is back (docs/DESIGN.md "Offline"). */
export const RESUME_AFTER_NETWORK_NOTE =
	"[helm] Your last run stopped on a network error (the host lost its internet connection). The network is back: continue where you left off.";

/** Sent to a thread whose run stopped because Pi's credential-store lock was held by another Pi process. */
export const RESUME_AFTER_LOCK_NOTE =
	"[helm] Your last run stopped because another Pi process held the credential-store lock (a token refresh). helm retried it: continue where you left off.";

/** Sent to a thread whose run stopped on a login problem, once the user signed in again (`profile.retry`). */
export const RESUME_AFTER_LOGIN_NOTE =
	"[helm] Your last run stopped because the provider login was expired or missing. The user signed in again: continue where you left off.";

export function crashNote(code: number | null, signal: string | null): string {
	return `The Pi process exited unexpectedly (code ${code ?? "none"}${signal ? `, signal ${signal}` : ""}).`;
}

/** Longest quoted passage of a comment in the message (the agent has the whole text). */
const COMMENT_QUOTE_CHARS = 1200;
/** A follow-up quotes the exchange so far: at most this many earlier messages, each cut to this length. */
const FOLLOW_UP_HISTORY = 12;
const FOLLOW_UP_ENTRY_CHARS = 2000;
/** A decision's question, whole (`DECISION_LIMITS.maxQuestionChars`). */
const DECISION_QUESTION_CHARS = 2000;

/** `diagram message "hi" from "A" to "B" (2 of 3)`, `diagram node "Start"`, `diagram as a whole`. */
const DIAGRAM_PART = /^diagram (as a whole$|[a-z ]+ ")/;

type CommentForMessage = Pick<ArtifactComment, "version" | "anchor" | "text"> &
	Partial<Pick<ArtifactComment, "id" | "kind" | "proposedIn" | "video" | "image" | "decision">>;

/** `0:12.4`, `1:02:03.5`: seconds as a clock with tenths. */
export function videoClock(seconds: number): string {
	const tenths = Math.round(seconds * 10);
	const h = Math.floor(tenths / 36000);
	const m = Math.floor((tenths % 36000) / 600);
	const s = ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const pct = (v: number): string => `${Math.round(v * 100)}%`;

/**
 * Where a video comment points: `at 0:12.4 (frame 372, scene intro, Film.ts:140), region 40%,10% 20%x15%`,
 * or `from 0:20.0 to 0:24.5 (frame 600, scene pricing)` for a range.
 */
export function videoPlace(mark: NonNullable<ArtifactComment["video"]>, version?: ArtifactVersion): string {
	const facts = [`frame ${mark.frame}`];
	if (mark.scene) {
		const scene = version?.video?.scenes?.find((s) => s.id === mark.scene);
		facts.push(`scene ${mark.scene}`);
		if (scene?.source) facts.push(scene.source.line ? `${scene.source.file}:${scene.source.line}` : scene.source.file);
	}
	const when = mark.range
		? `from ${videoClock(mark.range.start)} to ${videoClock(mark.range.end)}`
		: `at ${videoClock(mark.t)}`;
	const region = mark.region
		? `, region ${pct(mark.region.x)},${pct(mark.region.y)} ${pct(mark.region.w)}x${pct(mark.region.h)}`
		: mark.point
			? `, point ${pct(mark.point.x)},${pct(mark.point.y)}`
			: "";
	return `${when} (${facts.join(", ")})${region}`;
}

const px = (v: number): string => String(Math.round(v));

/**
 * Where an image comment points, in the image's own pixels from the top-left:
 * `point (412, 96) of 1280×800`, `region x 40, y 120, 300×180 (to 340, 300) of 1280×800`, or
 * `the whole image (1280×800)`.
 */
export function imagePlace(mark: NonNullable<ArtifactComment["image"]>): string {
	const size = `${px(mark.width)}×${px(mark.height)}`;
	if (mark.region) {
		const r = mark.region;
		return `region x ${px(r.x)}, y ${px(r.y)}, ${px(r.w)}×${px(r.h)} px (to ${px(r.x + r.w)}, ${px(r.y + r.h)}) of ${size}`;
	}
	if (mark.point) return `point (${px(mark.point.x)}, ${px(mark.point.y)}) of ${size}`;
	return `the whole image (${size})`;
}

/** The segments a transcript mark is on, from the version (absent in old or foreign versions). */
function markSegments(t: VideoTranscriptMark, version?: ArtifactVersion): VideoSegment[] {
	return version?.video?.transcript?.slice(t.segment, (t.last ?? t.segment) + 1) ?? [];
}

/** `voiceover`, `caption`, `on-screen text`, or `transcript line` when the kinds differ or are unknown. */
function segmentKind(segments: readonly VideoSegment[]): string {
	const kinds = new Set(segments.map((s) => s.kind));
	const [kind] = kinds;
	if (kinds.size !== 1 || kind === undefined) return "transcript line";
	return kind === "on-screen" ? "on-screen text" : kind;
}

/** `from 0:12.0 to 0:18.0 (scene prompt, Film.ts:140; segment 4)`: a transcript mark's place. */
function transcriptWhen(mark: NonNullable<ArtifactComment["video"]>, version?: ArtifactVersion): string {
	const t = mark.transcript as VideoTranscriptMark;
	const facts: string[] = [];
	if (mark.scene) {
		const scene = version?.video?.scenes?.find((s) => s.id === mark.scene);
		facts.push(`scene ${mark.scene}`);
		if (scene?.source) facts.push(scene.source.line ? `${scene.source.file}:${scene.source.line}` : scene.source.file);
	}
	facts.push(t.last !== undefined ? `segments ${t.segment + 1}–${t.last + 1}` : `segment ${t.segment + 1}`);
	const r = mark.range ?? { start: mark.t, end: mark.t };
	return `from ${videoClock(r.start)} to ${videoClock(r.end)} (${facts.join(", ")})`;
}

const inQuotes = (text: string): string => `"${truncateText(text.replace(/\s+/g, " ").trim(), COMMENT_QUOTE_CHARS)}"`;

/**
 * A transcript comment's or edit's head line: `On v1, voiceover from 0:12.0 to 0:18.0 (scene
 * prompt, segment 4), on "…":`, or for an edit `Transcript edit on v1: change the voiceover from
 * 0:12.0 to 0:18.0 (…) from "…" to "…".`
 */
export function transcriptPlace(
	mark: NonNullable<ArtifactComment["video"]>,
	version: ArtifactVersion | undefined,
	label: string,
	versionName: string,
): string {
	const t = mark.transcript as VideoTranscriptMark;
	const kind = segmentKind(markSegments(t, version));
	const when = transcriptWhen(mark, version);
	if (t.edit === undefined) return `${label} ${versionName}, ${kind} ${when}, on ${inQuotes(t.quote)}:`;
	const to = t.edit ? `to ${inQuotes(t.edit)}` : "to nothing (remove it)";
	const head = label === "On" ? `Transcript edit on ${versionName}` : `${label} ${versionName}, a transcript edit`;
	return `${head}: change the ${kind} ${when} from ${inQuotes(t.quote)} ${to}.`;
}

const indent = (text: string): string[] =>
	text
		.trim()
		.split("\n")
		.map((line) => (line ? `   ${line}` : ""));

/** The `::decision` block a comment was made on, in the comment's version. */
function decisionOf(
	c: Pick<CommentForMessage, "version" | "decision">,
	artifact: Partial<Pick<Artifact, "versions">>,
): DecisionBlock | undefined {
	if (!c.decision) return undefined;
	return artifact.versions?.find((v) => v.version === c.version)?.decisions?.find((b) => b.id === c.decision);
}

/** A decision as the user saw it on its card: the question, how it is answered, and every option. */
function decisionLines(block: DecisionBlock): string[] {
	const how = { choose: "pick one", multi: "pick any", text: "free text" }[block.type];
	const out = [`   Decision (${how}): ${oneLine(block.question, DECISION_QUESTION_CHARS)}`];
	for (const o of block.options) {
		const why = o.why ? `: ${oneLine(o.why)}` : "";
		out.push(`   - \`${o.key}\` ${oneLine(o.label)}${o.recommended ? " (you recommend it)" : ""}${why}`);
	}
	if (block.default) out.push(`   Suggested answer: "${oneLine(block.default)}"`);
	return out;
}

/** Where the decision a question was asked on stands, so the question is not read as an answer. */
function standingLine(block: DecisionBlock, standing: DecisionStanding): string {
	const id = `\`${block.id}\``;
	switch (standing.state) {
		case "open":
			return `Decision ${id} is still open: this question is not an answer to it. Do not settle or act on it; the user decides on the card.`;
		case "answered":
			return `The user already answered decision ${id} (${answerText(block, standing.answer?.picks ?? [], standing.answer?.text)}): this question does not change that answer.`;
		case "settled":
			return `Decision ${id} is settled in the latest version: this question does not reopen it.`;
		case "cancelled":
			return `The user cancelled the plan decision ${id} belongs to: this question does not reopen it.`;
		case "gone":
			return `The latest version no longer has decision ${id}: this question is not an answer to it.`;
	}
}

/** Where a comment is: "On v2, under "A › B", line 5:" and its passage quoted. */
function commentPlace(
	c: CommentForMessage,
	artifact: Pick<Artifact, "version"> & Partial<Pick<Artifact, "versions">>,
	numbered: string,
	question: boolean,
): string[] {
	const old = c.version !== artifact.version ? ` (the latest is v${artifact.version})` : "";
	const block = decisionOf(c, artifact);
	const label =
		question && c.id
			? `Question \`${c.id}\`, on`
			: c.proposedIn
				? `A change you proposed in your answer to question \`${c.proposedIn.commentId}\`, accepted by the user, on`
				: "On";
	if (c.video?.transcript) {
		const version = artifact.versions?.find((v) => v.version === c.version);
		return [`${numbered}${transcriptPlace(c.video, version, label, `v${c.version}${old}`)}`];
	}
	if (c.video) {
		const version = artifact.versions?.find((v) => v.version === c.version);
		const snap = c.video.snapshot ? " (snapshot attached)" : "";
		return [`${numbered}${label} v${c.version}${old}, ${videoPlace(c.video, version)}${snap}:`];
	}
	if (c.image) {
		const crop = c.image.crop ? " (crop attached)" : "";
		return [`${numbered}${label} v${c.version}${old}, ${imagePlace(c.image)}${crop}:`];
	}
	if (block)
		return [`${numbered}${label} decision \`${block.id}\` in v${c.version}${old}:`, "", ...decisionLines(block)];
	if (!c.anchor) {
		// A general comment: about the artifact as a whole, pinned to nothing (any kind).
		const latest = c.version !== artifact.version ? `; the latest is v${artifact.version}` : "";
		return [`${numbered}${label} the whole artifact (v${c.version}${latest}):`];
	}
	const where = c.anchor.headings?.length ? `under "${c.anchor.headings.join(" › ")}", ` : "";
	const quote = truncateText(c.anchor.quote.trim(), COMMENT_QUOTE_CHARS);
	// The app names the part of a diagram that was pressed (blood/annotate/node.blood); the quote is its source line.
	const part = DIAGRAM_PART.test(c.anchor.text ?? "") ? `, ${truncateText(c.anchor.text ?? "", 500)}` : "";
	return [
		`${numbered}${label} v${c.version}${old}, ${where}line ${c.anchor.line}${part}:`,
		...quote.split("\n").map((line) => (line ? `   > ${line}` : "   >")),
	];
}

function count(n: number, one: string, many: string): string {
	return n === 1 ? `a ${one}` : `${n} ${many}`;
}

function questionRule(artifactId: string, what: string): string {
	return `Answer ${what} with the artifact_reply tool (id \`${artifactId}\` and the question's comment id), in markdown; the user sees the answer under the question. Do not revise the artifact or publish a new version for a question. If the answer suggests a change, put it in the tool's \`proposal\` (one short paragraph or a list) instead of asking the user to leave a comment: they accept it in one click and it comes back as a comment to revise for.`;
}

/**
 * The user's comments on an artifact (`artifact.sendComments`), delivered as the user's message
 * to the thread that published it (or, when that thread is archived or gone, to its agent:
 * `fallbackFrom` names it). Each comment: its version, where the passage is (headings and line),
 * the passage as a quote of its markdown source, and the comment. Revision comments ask for a new
 * version; questions (`kind: "question"`, with their ids) ask for an answer with `artifact_reply`
 * and no change. A send with both keeps them in two labelled sections.
 */
export function artifactCommentsMessage(input: {
	artifact: Pick<Artifact, "id" | "title" | "version" | "agentId"> & Partial<Pick<Artifact, "kind" | "versions">>;
	comments: readonly CommentForMessage[];
	/** Where a decision stands, for the questions asked on one. */
	standing?: (blockId: string) => DecisionStanding;
	fallbackFrom?: Pick<Thread, "id" | "name">;
}): string {
	const { artifact } = input;
	const questions = input.comments.filter((c) => c.kind === "question");
	const comments = input.comments.filter((c) => c.kind !== "question");
	const link = artifactLink(artifact.agentId, artifact.id);
	const about = `the artifact "${artifact.title}" (id \`${artifact.id}\`, latest v${artifact.version}, ${link})`;
	const what =
		questions.length === 0
			? `left ${count(comments.length, "comment", "comments")} on`
			: comments.length === 0
				? `asked ${count(questions.length, "question", "questions")} about`
				: `left ${count(comments.length, "comment", "comments")} and ${count(questions.length, "question", "questions")} on`;
	const lines = [`[helm] The user ${what} ${about}.`];
	if (input.fallbackFrom) {
		const todo =
			questions.length === 0
				? "so the comments came to you: revise it yourself or hand them to a thread"
				: comments.length === 0
					? "so the questions came to you: answer them yourself"
					: "so they came to you: answer the questions yourself, and revise it yourself or hand the comments to a thread";
		lines.push(
			"",
			`It was published by thread "${input.fallbackFrom.name}" (${input.fallbackFrom.id}), which is archived or gone, ${todo}.`,
		);
	}
	const mixed = questions.length > 0 && comments.length > 0;
	let n = 0;
	const section = (list: readonly CommentForMessage[], question: boolean): void => {
		for (const c of list) {
			n++;
			lines.push("", ...commentPlace(c, artifact, `${n}. `, question));
			if (c.text.trim()) lines.push("", ...(decisionOf(c, artifact) ? ["   The user:", ""] : []), ...indent(c.text));
		}
	};
	const thing = artifact.kind === "image" ? "image" : artifact.kind === "video" ? "video" : "document";
	if (mixed) lines.push("", `## Comments: revise the ${thing} for these`);
	section(comments, false);
	if (mixed) lines.push("", `## Questions: answer these; do not change the ${thing} for them`);
	section(questions, true);
	if (comments.length > 0) {
		const these = mixed ? "the comments" : "these comments";
		lines.push(
			"",
			artifact.kind === "image"
				? `Revise the image for ${these}, then publish the new version with artifact_publish (kind image) and the same id (\`${artifact.id}\`), with a note saying what changed, per comment number. Coordinates are pixels in the version named, from its top-left corner. The attached crops are the regions the comments point at, in order (a point is ringed on its crop). If a comment needs no change, say why in your reply.`
				: artifact.kind === "video"
					? `Revise the video for ${these}: re-render it and publish the new version with artifact_publish (kind video) and the same id (\`${artifact.id}\`), with the scene manifest and a note saying what changed, per comment time. The attached snapshots are the frames the comments point at, in order (a region is drawn on them). If a comment needs no change, say why in your reply.${
							comments.some((c) => c.video?.transcript?.edit !== undefined)
								? " A transcript edit gives the exact new words for that line: change the narration (re-voice it) or caption to them, let the timing follow the new line, re-render, and publish with the updated transcript in the manifest. The published version stays as it was."
								: ""
						}`
					: `Revise the document for ${these}, then publish the new version with artifact_publish and the same id (\`${artifact.id}\`), with a note saying what changed. The quotes are the markdown source of the version named; find them there. If a comment needs no change, say why in your reply.`,
		);
	}
	if (questions.length > 0) {
		lines.push(...standingLines(questions, artifact, input.standing));
		lines.push("", questionRule(artifact.id, questions.length === 1 ? "the question" : "each question"));
	}
	return lines.join("\n");
}

/** One answer as the agent reads it: `B. One link per invited guest`, `a, c`, or the quoted text. */
function answerText(block: DecisionBlock | undefined, picks: readonly string[], text: string | undefined): string {
	if (picks.length === 0)
		return `"${oneLine(text ?? "")}"${block?.type === "text" ? "   (free text)" : "   (their own answer, none of the options)"}`;
	return picks
		.map((k) => {
			const label = block?.options.find((o) => o.key === k)?.label;
			return label ? `${k}. ${label}` : k;
		})
		.join(", ");
}

function oneLine(s: string, max = 300): string {
	return truncateText(s.replace(/\s+/g, " ").trim(), max);
}

/** One line per decision the questions were asked on, after a blank line (none: nothing). */
function standingLines(
	questions: readonly Pick<CommentForMessage, "version" | "decision">[],
	artifact: Partial<Pick<Artifact, "versions">>,
	standing: ((blockId: string) => DecisionStanding) | undefined,
): string[] {
	if (!standing) return [];
	const blocks = new Map(questions.map((c) => decisionOf(c, artifact)).flatMap((b) => (b ? [[b.id, b] as const] : [])));
	return [...blocks.values()].flatMap((b) => ["", standingLine(b, standing(b.id))]);
}

/**
 * The user's decisions on an artifact's `::decision` blocks (DESIGN.md "Artifacts", Decisions),
 * sent with "Send" (`artifact.sendComments`), with the comments sent alongside when there are
 * any. Each decision: its id, question, and the pick, tagged with how it compares to the
 * recommendation; changed answers say what they were. Then the blocks still open, and what to do:
 * treat them as settled and republish with `settled:`.
 */
export function artifactDecisionsMessage(input: {
	artifact: Pick<Artifact, "id" | "title" | "version" | "agentId">;
	/** The latest version's blocks. */
	blocks: readonly DecisionBlock[];
	/** The answers sent now (drafts, `previous` the sent answer they change). */
	answers: readonly DecisionAnswer[];
	/** Ids of the blocks still open after this send. */
	open: readonly string[];
	comments?: readonly CommentForMessage[];
	/** Where a decision stands once these are sent, for the questions asked on one. */
	standing?: (blockId: string) => DecisionStanding;
	fallbackFrom?: Pick<Thread, "id" | "name">;
}): string {
	const { artifact, blocks } = input;
	const link = artifactLink(artifact.agentId, artifact.id);
	const lines = [
		`[helm] The user decided in "${artifact.title}" (artifact \`${artifact.id}\`, v${artifact.version}, ${link}):`,
	];
	if (input.fallbackFrom)
		lines.push(
			"",
			`It was published by thread "${input.fallbackFrom.name}" (${input.fallbackFrom.id}), which is archived or gone, so the decisions came to you: act on them yourself or hand them to a thread.`,
		);
	const fresh = input.answers.filter((a) => !a.previous);
	const changed = input.answers.filter((a) => a.previous);
	const item = (a: DecisionAnswer): string[] => {
		const block = blocks.find((b) => b.id === a.blockId);
		const question = block ? ` "${oneLine(block.question)}"` : "";
		const out = [`- ${a.blockId}${question} → ${answerText(block, a.picks, a.picks.length ? undefined : a.text)}`];
		const rec = block?.options.filter((o) => o.recommended).map((o) => o.key) ?? [];
		if (rec.length > 0 && a.picks.length > 0) {
			const same = block?.type === "choose" ? a.picks[0] === rec[0] : rec.every((k) => a.picks.includes(k));
			out[0] += same ? "   (as recommended)" : `   (differs from your recommendation ${rec.join(", ")})`;
		}
		if (a.previous)
			out[0] += `   (was: ${answerText(block, a.previous.picks, a.previous.picks.length ? undefined : a.previous.text)})`;
		if (a.picks.length > 0 && a.text) out.push(`    note: "${oneLine(a.text)}"`);
		return out;
	};
	if (fresh.length > 0) lines.push("", "Decisions", ...fresh.flatMap(item));
	if (changed.length > 0) lines.push("", "Changed since the last send", ...changed.flatMap(item));
	const total = blocks.filter((b) => !b.optional).length;
	lines.push(
		"",
		input.open.length === 0
			? `Nothing is open now: every decision in the document is answered or settled.`
			: `Still open: ${input.open.join(", ")} (${input.open.length} of ${total})`,
		"",
		`These are the user's answers, not suggestions: treat them as settled and do not ask again. Act on them, then update the doc: publish a new version with the same id (\`${artifact.id}\`), adding \`settled: <key>\` (for a text decision, the answer) to the props of each decided block, and reword the text around it. Keep the block ids.`,
	);
	const comments = input.comments ?? [];
	if (comments.length > 0) {
		const rest = artifactCommentsMessage({
			artifact,
			comments,
			...(input.standing ? { standing: input.standing } : {}),
		}).split("\n");
		// Its first line is the header: here it reads as a continuation.
		const head = (rest[0] ?? "").replace(/^\[helm\] The user /, "With these decisions, the user ");
		lines.push("", "---", "", head, ...rest.slice(1));
	}
	return lines.join("\n");
}

/**
 * The user cancelled the plan in an artifact (`artifact.cancelDecisions`): one message to the
 * publisher, with the reason, saying not to act on the open decisions.
 */
export function artifactPlanCancelledMessage(input: {
	artifact: Pick<Artifact, "id" | "title" | "version" | "agentId">;
	blocks: readonly DecisionBlock[];
	/** The blocks that were open. */
	open: readonly string[];
	reason?: string;
	fallbackFrom?: Pick<Thread, "id" | "name">;
}): string {
	const { artifact } = input;
	const link = artifactLink(artifact.agentId, artifact.id);
	const lines = [
		`[helm] The user cancelled the plan in "${artifact.title}" (artifact \`${artifact.id}\`, v${artifact.version}, ${link}).`,
	];
	if (input.reason) lines.push("", `Their reason: "${oneLine(input.reason)}"`);
	if (input.fallbackFrom)
		lines.push(
			"",
			`It was published by thread "${input.fallbackFrom.name}" (${input.fallbackFrom.id}), which is archived or gone, so this came to you.`,
		);
	const asked = input.open.map((id) => {
		const block = input.blocks.find((b) => b.id === id);
		return `- ${id}${block ? ` "${oneLine(block.question)}"` : ""}`;
	});
	lines.push(
		"",
		"Cancelled decisions (no answer will come):",
		...asked,
		"",
		"Do not act on these decisions and do not ask them again. Update or clean up your task as you see fit (stop work that depended on the plan, tell your agent if it matters). If you publish a new version of this artifact with open decisions, they open again for the user, so only do that when you have a new plan to ask about.",
	);
	return lines.join("\n");
}

/** The user reopened a plan they had cancelled (`artifact.reopenDecisions`). */
export function artifactPlanReopenedMessage(input: {
	artifact: Pick<Artifact, "id" | "title" | "version" | "agentId">;
	open: readonly string[];
	fallbackFrom?: Pick<Thread, "id" | "name">;
}): string {
	const { artifact } = input;
	const link = artifactLink(artifact.agentId, artifact.id);
	const lines = [
		`[helm] The user reopened the plan in "${artifact.title}" (artifact \`${artifact.id}\`, v${artifact.version}, ${link}), which they had cancelled.`,
		"",
		`Its decisions are open again (${input.open.join(", ") || "none"}): the earlier cancel no longer holds. Wait for the user's answers before acting on them.`,
	];
	if (input.fallbackFrom)
		lines.push(
			"",
			`It was published by thread "${input.fallbackFrom.name}" (${input.fallbackFrom.id}), which is archived or gone, so this came to you.`,
		);
	return lines.join("\n");
}

/**
 * The user's follow-up on a question (`artifact.followUp`): the question, where it is, the
 * exchange so far (the latest messages, each cut short), and the new follow-up, for the thread
 * that answers questions on the artifact (or its agent, `fallbackFrom` as above).
 */
export function artifactFollowUpMessage(input: {
	artifact: Pick<Artifact, "id" | "title" | "version" | "agentId"> & Partial<Pick<Artifact, "versions">>;
	/** The question, with the follow-up already last in its replies. */
	comment: Pick<ArtifactComment, "id" | "version" | "anchor" | "text" | "replies" | "decision">;
	/** Where a decision stands, for a question asked on one. */
	standing?: (blockId: string) => DecisionStanding;
	/** Display name of a thread that answered. */
	nameOf: (threadId: string) => string;
	fallbackFrom?: Pick<Thread, "id" | "name">;
}): string {
	const { artifact, comment } = input;
	const link = artifactLink(artifact.agentId, artifact.id);
	const lines = [
		`[helm] The user followed up on their question \`${comment.id}\` about the artifact "${artifact.title}" (id \`${artifact.id}\`, latest v${artifact.version}, ${link}).`,
	];
	if (input.fallbackFrom) {
		lines.push(
			"",
			`The artifact was published by thread "${input.fallbackFrom.name}" (${input.fallbackFrom.id}), which is archived or gone, so the follow-up came to you: answer it yourself.`,
		);
	}
	lines.push("", ...commentPlace(comment, artifact, "", false));
	const replies = comment.replies ?? [];
	const latest = replies[replies.length - 1];
	const earlier = replies.slice(0, -1);
	const shown = earlier.slice(-FOLLOW_UP_HISTORY);
	const who = (author: string): string =>
		author === ARTIFACT_REPLY_USER ? "User" : `${input.nameOf(author)} (${author})`;
	lines.push("", "The exchange so far:");
	if (shown.length < earlier.length) {
		lines.push("", `   (${earlier.length - shown.length} earlier messages left out)`);
	} else {
		lines.push("", "   User (the question):", ...indent(truncateText(comment.text, FOLLOW_UP_ENTRY_CHARS)));
	}
	for (const r of shown) {
		lines.push("", `   ${who(r.author)}:`, ...indent(truncateText(r.text, FOLLOW_UP_ENTRY_CHARS)));
		if (r.proposal) {
			const state = r.proposal.state ? `, ${r.proposal.state} by the user` : ", not yet accepted";
			lines.push("", `   Proposed change${state}:`, ...indent(truncateText(r.proposal.text, FOLLOW_UP_ENTRY_CHARS)));
		}
	}
	lines.push("", "The follow-up:", "", ...indent(latest?.text ?? ""));
	lines.push(...standingLines([comment], artifact, input.standing));
	lines.push("", questionRule(artifact.id, `the follow-up (comment id \`${comment.id}\`)`));
	return lines.join("\n");
}
