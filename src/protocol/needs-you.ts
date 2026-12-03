/**
 * Where a needs-you item stands now, for the cards Dispatch shows (the terminal's renderer and,
 * mirrored in Rust, the app's `needs::item_state`). A card is a snapshot of the list when it
 * changed; each of its items is looked up by captain id and item id in the captain's current
 * digest (open, answered) and in helmd's record of items that left the list (`NeedsYouRecord`).
 */

import * as Schema from "effect/Schema";
import { type Digest, DigestItem, NeedsYouAnswer, type NeedsYouRecord } from "./model.ts";
import { MutableStruct } from "./schema.ts";

/**
 * - `open`: on the list, not answered.
 * - `answered`: on the list with the user's answer, waiting for the captain.
 * - `resolved`: the captain dealt with it.
 * - `dropped`: taken off as no longer needed.
 * - `closed`: not on the list and no record of how it ended (an item from before the record
 *   existed, or past its bound).
 */
export const NeedsYouItemState = Schema.Literals(["open", "answered", "resolved", "dropped", "closed"]).annotate({
	identifier: "NeedsYouItemState",
});
export type NeedsYouItemState = typeof NeedsYouItemState.Type;

export const NeedsYouItemStatus = MutableStruct({
	state: NeedsYouItemState,
	/** The user's answer, when there is one (answered, or resolved/dropped after an answer). */
	answer: Schema.optionalKey(NeedsYouAnswer),
	/** When it left the list. */
	resolvedAt: Schema.optionalKey(Schema.String),
	/** The current item while it is open or answered. */
	item: Schema.optionalKey(DigestItem),
}).annotate({ identifier: "NeedsYouItemStatus" });
export interface NeedsYouItemStatus extends Schema.Schema.Type<typeof NeedsYouItemStatus> {}

/** The records by `captainId` + `itemId` (the newest wins), for repeated lookups. */
export type NeedsYouRecordIndex = Map<string, NeedsYouRecord>;

export function recordKey(captainId: string, itemId: string): string {
	return `${captainId}\u0000${itemId}`;
}

export function indexRecords(records: readonly NeedsYouRecord[] | undefined): NeedsYouRecordIndex {
	const index: NeedsYouRecordIndex = new Map();
	for (const r of records ?? []) index.set(recordKey(r.captainId, r.itemId), r);
	return index;
}

/**
 * The current state of one item. `digest` undefined: the captain is unknown (not loaded, or
 * archived); then only the record can tell, and without one the item is `closed`. An item that
 * is in the digest's `done` list but has no record (resolved before the record existed) is
 * `resolved` with the answer it kept.
 */
export function needsYouItemState(
	captainId: string,
	itemId: string,
	digest: Digest | undefined,
	records: NeedsYouRecordIndex,
): NeedsYouItemStatus {
	const open = digest?.needsYou.find((i) => i.id === itemId);
	if (open) return open.answer ? { state: "answered", answer: open.answer, item: open } : { state: "open", item: open };
	const record = records.get(recordKey(captainId, itemId));
	if (record) {
		const out: NeedsYouItemStatus = { state: record.outcome, resolvedAt: record.resolvedAt };
		if (record.answer) out.answer = record.answer;
		return out;
	}
	const done = digest?.done.find((i) => i.id === itemId);
	if (done) return done.answer ? { state: "resolved", answer: done.answer } : { state: "resolved" };
	return { state: "closed" };
}

/**
 * What a card's title says, from its items' states: `open` while any is open; `answered` while
 * any answered item waits for the captain; `resolved` when every item ended and at least one was
 * resolved; `dropped` when the rest were dropped (or closed); `closed` when no item's end is known.
 */
export const NeedsYouCardState = Schema.Literals(["open", "answered", "resolved", "dropped", "closed"]).annotate({
	identifier: "NeedsYouCardState",
});
export type NeedsYouCardState = typeof NeedsYouCardState.Type;

export function needsYouCardState(states: readonly NeedsYouItemState[]): NeedsYouCardState {
	if (states.includes("open")) return "open";
	if (states.includes("answered")) return "answered";
	if (states.includes("resolved")) return "resolved";
	if (states.includes("dropped")) return "dropped";
	return "closed";
}
