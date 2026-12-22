/**
 * The user's answers to an artifact's `::decision` blocks (docs/DESIGN.md "Artifacts",
 * Decisions): `drive/artifacts/<id>/decisions.json`, `{ answers: DecisionAnswer[] }`, one per
 * block id. helmd is the only writer.
 *
 * Answers key on the block's `#id`, so they carry over to every later version by themselves.
 * Against a version, an answer **fits** while the block is there with the same type and every
 * picked key is still one of its options; otherwise it is **stale** (computed on read, never
 * stored): it counts as open and the app asks the user to confirm again. Rewording a question or
 * an option's label keeps an answer; changing option keys does not.
 */

import { join } from "node:path";
import {
	type Artifact,
	type ArtifactCommentTarget,
	type ArtifactVersion,
	DECISION_LIMITS,
	type DecisionAnswer,
	type DecisionBlock,
	type DecisionSummary,
	type DecisionsCancelled,
	type DecisionsFile,
} from "../protocol/artifacts.ts";
import { invalidParams, invalidState, notFound } from "../protocol/errors.ts";
import { artifactDir } from "./artifacts.ts";
import { readJson, writeJsonAtomic } from "./fs.ts";
import type { AgentPaths } from "./paths.ts";

function decisionsJson(cp: AgentPaths, id: string): string {
	return join(artifactDir(cp, id), "decisions.json");
}

/** The file as stored (empty when missing or unreadable). */
function readFile(cp: AgentPaths, id: string): DecisionsFile {
	try {
		const file = readJson<DecisionsFile>(decisionsJson(cp, id));
		const answers = Array.isArray(file?.answers) ? file.answers : [];
		return file?.cancelled ? { answers, cancelled: file.cancelled } : { answers };
	} catch {
		return { answers: [] };
	}
}

/** Every stored answer (none when the file is missing or unreadable). */
export function readAnswers(cp: AgentPaths, id: string): DecisionAnswer[] {
	return readFile(cp, id).answers;
}

/** Write the answers, keeping the rest of the file (a cancel). */
function writeAnswers(cp: AgentPaths, id: string, answers: DecisionAnswer[]): void {
	const { cancelled } = readFile(cp, id);
	writeJsonAtomic(decisionsJson(cp, id), (cancelled ? { answers, cancelled } : { answers }) satisfies DecisionsFile);
}

/**
 * The user's cancel of the plan, while it applies: it was made on the latest version. A later
 * version opens its decisions again (the record stays, for that older version).
 */
export function cancelledNow(cp: AgentPaths, artifact: Artifact): DecisionsCancelled | undefined {
	const { cancelled } = readFile(cp, artifact.id);
	return cancelled && cancelled.version === artifact.version ? cancelled : undefined;
}

/** The latest version's open blocks as they stand: none while the plan is cancelled. */
export function openNow(cp: AgentPaths, artifact: Artifact): DecisionBlock[] {
	if (cancelledNow(cp, artifact)) return [];
	return openBlocks(latestBlocks(artifact).blocks, readAnswers(cp, artifact.id));
}

/** The latest version's blocks (none for other kinds). */
export function latestBlocks(artifact: Artifact): { version: ArtifactVersion | undefined; blocks: DecisionBlock[] } {
	const version = artifact.versions[artifact.versions.length - 1];
	return { version, blocks: version?.decisions ?? [] };
}

/** Whether `answer` still answers `block`: same type, every picked key still an option. */
export function fits(answer: Pick<DecisionAnswer, "picks">, block: DecisionBlock | undefined, type?: string): boolean {
	if (!block) return false;
	if (type !== undefined && type !== block.type) return false;
	return answer.picks.every((k) => block.options.some((o) => o.key === k));
}

/** The answers with `stale` set against `blocks` (an answer to a block not in them is stale). */
export function withStale(answers: readonly DecisionAnswer[], blocks: readonly DecisionBlock[]): DecisionAnswer[] {
	return answers.map((a) => {
		const block = blocks.find((b) => b.id === a.blockId);
		const ok = block !== undefined && answerFitsBlock(a, block);
		const out = { ...a };
		if (ok) delete out.stale;
		else out.stale = true;
		return out;
	});
}

/** A `text` block takes a text answer and no picks; a `choose`/`multi` block takes keys it has. */
function answerFitsBlock(a: DecisionAnswer, block: DecisionBlock): boolean {
	if (block.type === "text") return a.picks.length === 0 && Boolean(a.text?.trim());
	if (a.picks.length === 0) return Boolean(a.text?.trim());
	if (block.type === "choose" && a.picks.length > 1) return false;
	return fits(a, block);
}

/** Whether the user has delivered an answer to the block that still fits (sent, or sent then changed). */
function delivered(a: DecisionAnswer | undefined, block: DecisionBlock): boolean {
	if (!a) return false;
	if (a.state !== "sent" && !a.sentAt) return false;
	// A changed draft: the sent answer is in `previous`; the draft's own picks are checked too.
	const sent: DecisionAnswer = a.previous
		? { ...a, picks: a.previous.picks, ...(a.previous.text !== undefined ? { text: a.previous.text } : {}) }
		: a;
	return answerFitsBlock(sent, block);
}

/**
 * The blocks still open: not optional, not settled, and with no delivered answer that fits.
 * In document order.
 */
export function openBlocks(blocks: readonly DecisionBlock[], answers: readonly DecisionAnswer[]): DecisionBlock[] {
	return blocks.filter(
		(b) =>
			!b.optional &&
			!b.settled &&
			!delivered(
				answers.find((a) => a.blockId === b.id),
				b,
			),
	);
}

/** Where one decision stands for the user, against the latest version. */
export interface DecisionStanding {
	/** `gone`: the latest version no longer has the block. */
	state: "open" | "answered" | "settled" | "cancelled" | "gone";
	/** `answered`: the answer as last sent (an unsent change is not in it). */
	answer?: { picks: string[]; text?: string };
}

/** Where decision `blockId` stands. A draft the user has not sent leaves it open. */
export function decisionStanding(cp: AgentPaths, artifact: Artifact, blockId: string): DecisionStanding {
	const block = latestBlocks(artifact).blocks.find((b) => b.id === blockId);
	if (!block) return { state: "gone" };
	if (block.settled) return { state: "settled" };
	const a = readAnswers(cp, artifact.id).find((x) => x.blockId === blockId);
	if (a && delivered(a, block)) {
		const { picks, text } = a.previous ?? a;
		return { state: "answered", answer: { picks, ...(text !== undefined ? { text } : {}) } };
	}
	return { state: cancelledNow(cp, artifact) ? "cancelled" : "open" };
}

/** What a publish found: counts, and warnings on settled blocks that differ from the user's answers. */
export function decisionSummary(blocks: readonly DecisionBlock[], answers: readonly DecisionAnswer[]): DecisionSummary {
	const warnings: string[] = [];
	for (const b of blocks) {
		if (!b.settled) continue;
		const a = answers.find((x) => x.blockId === b.id);
		if (!a) continue;
		const theirs = b.type === "text" ? [a.text?.trim() ?? ""] : [...a.picks].sort();
		const mine = b.type === "text" ? b.settled : [...b.settled].sort();
		if (b.type !== "text" && theirs.join(",") !== mine.join(","))
			warnings.push(
				`decision "${b.id}" is settled as ${mine.join(", ")}, but the user answered ${theirs.length ? theirs.join(", ") : `"${a.text ?? ""}"`}`,
			);
	}
	const ids = new Set(blocks.map((b) => b.id));
	for (const a of answers)
		if (!ids.has(a.blockId))
			warnings.push(`the user answered decision "${a.blockId}", which this version no longer has (keep ids stable)`);
	return {
		total: blocks.length,
		open: openBlocks(blocks, answers).length,
		settled: blocks.filter((b) => b.settled).length,
		warnings,
	};
}

export interface DecideInput {
	version: unknown;
	blockId: unknown;
	picks: unknown;
	text?: unknown;
	clear?: unknown;
}

/**
 * Answer a block of the latest version (a draft until sent), or take a draft back (`clear`).
 * Returns the block's answer now (undefined when `clear` removed a never-sent draft).
 */
export function decide(
	cp: AgentPaths,
	artifact: Artifact,
	input: DecideInput,
	now = new Date(),
): DecisionAnswer | undefined {
	const { version, blocks } = latestBlocks(artifact);
	if (!version || input.version !== version.version)
		throw invalidState(`answer on the latest version (v${artifact.version}); older versions are read-only`);
	if (typeof input.blockId !== "string") throw invalidParams("blockId is required");
	const block = blocks.find((b) => b.id === input.blockId);
	if (!block) throw notFound(`decision ${input.blockId} in v${version.version} of artifact ${artifact.id}`);
	if (block.settled) throw invalidState(`decision ${block.id} is settled; ask the agent to reopen it`);
	if (cancelledNow(cp, artifact)) throw invalidState("the plan is cancelled; reopen it to answer");
	const answers = readAnswers(cp, artifact.id);
	const at = answers.findIndex((a) => a.blockId === block.id);
	const old = at >= 0 ? (answers[at] as DecisionAnswer) : undefined;
	const time = now.toISOString();

	if (input.clear === true) {
		if (!old) return undefined;
		if (old.state === "sent") return old;
		if (old.previous) {
			const back: DecisionAnswer = { ...old, picks: old.previous.picks, state: "sent" };
			if (old.previous.text !== undefined) back.text = old.previous.text;
			else delete back.text;
			delete back.previous;
			answers[at] = back;
			writeAnswers(cp, artifact.id, answers);
			return back;
		}
		answers.splice(at, 1);
		writeAnswers(cp, artifact.id, answers);
		return undefined;
	}

	if (!Array.isArray(input.picks) || input.picks.some((p) => typeof p !== "string"))
		throw invalidParams("picks must be a list of option keys");
	const picks = [...new Set(input.picks as string[])];
	if (input.text !== undefined && typeof input.text !== "string") throw invalidParams("text must be a string");
	const text = typeof input.text === "string" ? input.text.trim() : "";
	if (text.length > DECISION_LIMITS.maxTextChars)
		throw invalidParams(`text is longer than ${DECISION_LIMITS.maxTextChars} characters`);
	if (block.type === "text") {
		if (picks.length > 0) throw invalidParams(`decision ${block.id} takes a text answer, not option keys`);
		if (!text) throw invalidParams("text is required");
	} else {
		for (const k of picks)
			if (!block.options.some((o) => o.key === k))
				throw invalidParams(`"${k}" is not an option of decision ${block.id}`);
		if (block.type === "choose" && picks.length > 1) throw invalidParams(`decision ${block.id} takes one option`);
		if (picks.length === 0 && !text) throw invalidParams("pick an option or write an answer");
	}

	const answer: DecisionAnswer = {
		blockId: block.id,
		version: version.version,
		picks,
		state: "draft",
		answeredAt: time,
	};
	if (text) answer.text = text;
	if (old?.sentAt) {
		answer.sentAt = old.sentAt;
		if (old.sentTo) answer.sentTo = old.sentTo;
		// Changing a sent answer: keep what was sent, to say "was: …" and to go back to it.
		const sent = old.state === "sent" ? old : old.previous;
		if (sent) {
			const same = sent.picks.join("\n") === picks.join("\n") && (sent.text ?? "") === text;
			if (same) {
				const back: DecisionAnswer = { ...old, picks, state: "sent" };
				if (text) back.text = text;
				else delete back.text;
				delete back.previous;
				answers[at] = back;
				writeAnswers(cp, artifact.id, answers);
				return back;
			}
			answer.previous = { picks: [...sent.picks], ...(sent.text !== undefined ? { text: sent.text } : {}) };
		}
	}
	if (at >= 0) answers[at] = answer;
	else answers.push(answer);
	writeAnswers(cp, artifact.id, answers);
	return answer;
}

/** The draft answers to send: every draft that fits the latest version (stale drafts wait). */
export function draftAnswers(cp: AgentPaths, artifact: Artifact): DecisionAnswer[] {
	if (cancelledNow(cp, artifact)) return [];
	const { blocks } = latestBlocks(artifact);
	return withStale(readAnswers(cp, artifact.id), blocks).filter((a) => a.state === "draft" && !a.stale);
}

/** Mark these answers sent to `to` at `now`; a changed answer is marked `changed`. */
export function markAnswersSent(
	cp: AgentPaths,
	artifactId: string,
	blockIds: readonly string[],
	to: ArtifactCommentTarget,
	now = new Date(),
): DecisionAnswer[] {
	const answers = readAnswers(cp, artifactId);
	const sent: DecisionAnswer[] = [];
	const time = now.toISOString();
	for (const [i, a] of answers.entries()) {
		if (!blockIds.includes(a.blockId) || a.state !== "draft") continue;
		const marked: DecisionAnswer = { ...a, state: "sent", sentAt: time, sentTo: to };
		if (a.previous) marked.changed = true;
		delete marked.previous;
		answers[i] = marked;
		sent.push(marked);
	}
	writeAnswers(cp, artifactId, answers);
	return sent;
}

/**
 * Cancel the plan: record the latest version's open blocks as cancelled and discard every unsent
 * draft (a never-sent one is removed, a changed sent one goes back to what was sent). Returns the
 * record and the blocks whose drafts were discarded.
 */
export function cancelDecisions(
	cp: AgentPaths,
	artifact: Artifact,
	input: { version?: unknown; reason?: unknown },
	now = new Date(),
): { cancelled: DecisionsCancelled; discarded: string[] } {
	const { version, blocks } = latestBlocks(artifact);
	if (!version || (input.version !== undefined && input.version !== version.version))
		throw invalidState(`cancel on the latest version (v${artifact.version})`);
	if (blocks.length === 0) throw invalidState(`v${version.version} of artifact ${artifact.id} has no decisions`);
	if (input.reason !== undefined && typeof input.reason !== "string") throw invalidParams("reason must be a string");
	const reason = typeof input.reason === "string" ? input.reason.trim() : "";
	if (reason.length > DECISION_LIMITS.maxTextChars)
		throw invalidParams(`reason is longer than ${DECISION_LIMITS.maxTextChars} characters`);
	const file = readFile(cp, artifact.id);
	if (file.cancelled?.version === version.version) throw invalidState("the plan is already cancelled");
	const open = openBlocks(blocks, file.answers);
	if (open.length === 0) throw invalidState("no decision is open");
	const discarded: string[] = [];
	const answers: DecisionAnswer[] = [];
	for (const a of file.answers) {
		if (a.state !== "draft") {
			answers.push(a);
			continue;
		}
		discarded.push(a.blockId);
		if (!a.previous) continue;
		const back: DecisionAnswer = { ...a, picks: a.previous.picks, state: "sent" };
		if (a.previous.text !== undefined) back.text = a.previous.text;
		else delete back.text;
		delete back.previous;
		answers.push(back);
	}
	const cancelled: DecisionsCancelled = {
		version: version.version,
		at: now.toISOString(),
		...(reason ? { reason } : {}),
		blockIds: open.map((b) => b.id),
	};
	writeJsonAtomic(decisionsJson(cp, artifact.id), { answers, cancelled } satisfies DecisionsFile);
	return { cancelled, discarded };
}

/** Undo a cancel of the latest version; the record it removed. */
export function reopenDecisions(cp: AgentPaths, artifact: Artifact): DecisionsCancelled {
	const cancelled = cancelledNow(cp, artifact);
	if (!cancelled) throw invalidState(`the plan in v${artifact.version} is not cancelled`);
	writeJsonAtomic(decisionsJson(cp, artifact.id), { answers: readAnswers(cp, artifact.id) } satisfies DecisionsFile);
	return cancelled;
}
