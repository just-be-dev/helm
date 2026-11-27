/**
 * The needs-you card in the Dispatch thread (`helm-needs-you`), as a plain model the renderer
 * colors. A card is a snapshot of a captain's list when it changed; each item is drawn with its
 * state now (open, answered, resolved, dropped), looked up by captain id and item id in the live
 * digest and helmd's record of items that left the list (`needsYouItemState`). Without a live
 * picture (an RPC host, helmd not reached yet) the snapshot's own answers are all there is.
 *
 * The renderer draws through a component that reads `currentNeedsLookup()` on every frame, so a
 * card already in the transcript changes when the item does: Pi's TUI renders every component of
 * the chat on each frame (and redraws in full when a changed line is above the viewport).
 */

import type { CaptainDigest, DigestItem, NeedsYouAnswer } from "../../protocol/model.ts";
import {
	type NeedsYouCardState,
	type NeedsYouItemState,
	type NeedsYouRecordIndex,
	needsYouCardState,
	needsYouItemState,
} from "../../protocol/needs-you.ts";
import type { HelmNeedsYouDetails } from "../shared/messages.ts";
import { oneLine } from "./text.ts";

/** What the cards look items up in: the live captains (with digests) and the resolution records. */
export interface NeedsLookup {
	captains: readonly CaptainDigest[];
	records: NeedsYouRecordIndex;
}

let lookupSource: (() => NeedsLookup | undefined) | undefined;

/** The ui module points the cards at its live picture (undefined: draw snapshots only). */
export function setNeedsLookup(source: (() => NeedsLookup | undefined) | undefined): void {
	lookupSource = source;
}

export function currentNeedsLookup(): NeedsLookup | undefined {
	try {
		return lookupSource?.();
	} catch {
		return undefined;
	}
}

/** The answer in words, the option apart so a renderer can make it bold. */
export interface AnswerWords {
	/** "you chose" + option, or "you wrote" + quoted text. */
	verb: "chose" | "wrote";
	/** The option label, or the quoted text when no option was picked. */
	main: string;
	/** The note that came with an option. */
	note?: string;
}

export interface NeedsCardItem {
	id: string;
	text: string;
	state: NeedsYouItemState;
	/** "new"/"updated" in this change; only while the item is open. */
	fresh?: "new" | "updated";
	/** Option labels to pick from; only while open. */
	options: string[];
	answer?: AnswerWords;
	threadId?: string;
	link?: string;
}

export interface NeedsCardModel {
	state: NeedsYouCardState;
	title: string;
	items: NeedsCardItem[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function answerWords(answer: Partial<NeedsYouAnswer> | undefined): AnswerWords | undefined {
	if (!answer) return undefined;
	const option = typeof answer.option === "string" ? oneLine(answer.option) : "";
	const text = typeof answer.text === "string" ? oneLine(answer.text) : "";
	if (option) return text ? { verb: "chose", main: option, note: text } : { verb: "chose", main: option };
	if (text) return { verb: "wrote", main: `"${text.length > 120 ? `${text.slice(0, 119)}…` : text}"` };
	return undefined;
}

/** "you chose Merge — tonight" / "you wrote "…"" (lowercase; callers capitalize). */
export function answerPhrase(words: AnswerWords): string {
	return `you ${words.verb} ${words.main}${words.note ? ` — ${words.note}` : ""}`;
}

/**
 * The line under an item that is no longer open: "You chose Merge · waiting for Board",
 * "✓ Resolved · you chose Merge", "No longer needed", "No longer open". Undefined while open.
 */
export function itemStatusLine(item: NeedsCardItem, captain: string): string | undefined {
	const chose = item.answer ? answerPhrase(item.answer) : "";
	switch (item.state) {
		case "open":
			return undefined;
		case "answered":
			return `${chose ? `Y${chose.slice(1)}` : "Answered"} · waiting for ${captain}`;
		case "resolved":
			return `✓ Resolved${chose ? ` · ${chose}` : ""}`;
		case "dropped":
			return `No longer needed${chose ? ` · ${chose}` : ""}`;
		case "closed":
			return `No longer open${chose ? ` · ${chose}` : ""}`;
	}
}

export function cardTitle(state: NeedsYouCardState, captain: string): string {
	switch (state) {
		case "open":
			return `${captain} needs you`;
		case "answered":
			return `${captain}: answered, waiting for the captain`;
		case "resolved":
			return `${captain}: resolved`;
		case "dropped":
			return `${captain}: no longer needed`;
		case "closed":
			return `${captain}: closed`;
	}
}

/**
 * The card's model, or undefined when it has nothing to show (an emptied list). `lookup`
 * undefined: the snapshot's own state (answered when it carries an answer, else open).
 */
export function needsCardModel(
	d: Partial<HelmNeedsYouDetails> | undefined,
	captain: string,
	lookup: NeedsLookup | undefined,
): NeedsCardModel | undefined {
	const items = (Array.isArray(d?.items) ? d.items : []).filter(
		(i): i is DigestItem => isRecord(i) && typeof i.text === "string" && typeof i.id === "string",
	);
	if (items.length === 0) return undefined;
	const added = new Set(Array.isArray(d?.added) ? d.added : []);
	const changed = new Set(Array.isArray(d?.changed) ? d.changed : []);
	const captainId = typeof d?.captainId === "string" ? d.captainId : "";
	const digest = lookup?.captains.find((c) => c.captainId === captainId)?.digest;
	const out: NeedsCardItem[] = items.map((item) => {
		const snapshotAnswer = isRecord(item.answer) ? (item.answer as NeedsYouAnswer) : undefined;
		let state: NeedsYouItemState;
		let answer: NeedsYouAnswer | undefined;
		if (lookup) {
			const status = needsYouItemState(captainId, item.id, digest, lookup.records);
			state = status.state;
			answer = status.answer ?? (state === "open" ? undefined : snapshotAnswer);
		} else {
			state = snapshotAnswer ? "answered" : "open";
			answer = snapshotAnswer;
		}
		const card: NeedsCardItem = {
			id: item.id,
			text: oneLine(item.text),
			state,
			options:
				state === "open" && Array.isArray(item.options)
					? item.options.filter((o) => isRecord(o) && typeof o.label === "string").map((o) => o.label)
					: [],
		};
		if (state === "open") {
			if (added.has(item.id)) card.fresh = "new";
			else if (changed.has(item.id)) card.fresh = "updated";
		}
		const words = answerWords(answer);
		if (words) card.answer = words;
		if (item.threadId) card.threadId = item.threadId;
		if (item.link) card.link = item.link;
		return card;
	});
	const state = needsYouCardState(out.map((i) => i.state));
	return { state, title: cardTitle(state, captain), items: out };
}
