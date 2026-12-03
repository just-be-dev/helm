/**
 * The side panel composer's `@` mentions (DESIGN.md "Browser extension"), worked out in the native
 * host with Dispatch's own code so the panel completes and addresses exactly as Dispatch routes:
 * `mentionQuery`/`mentionRows` from the terminal Dispatch's editor (`src/extension/dispatch/mentions.ts`),
 * and the address the text will have, as the Helm app shows it under its composer
 * (`app/src/mention.rs` `address`), from the router's `parseAddress`/`readMentions`.
 *
 * The panel inserts `@handle ` (the captain's alias, else its id). Dispatch's router splits the
 * `[browser]` block off before it reads addresses, so a leading `@handle` addresses the message to that
 * captain and a mention elsewhere does when it is the only captain mentioned.
 */

import { type MentionCaptain, type MentionRow, mentionQuery, mentionRows } from "../extension/dispatch/mentions.ts";
import { matchCaptains, parseAddress, readMentions } from "../extension/dispatch/router.ts";
import { autoCaptainName } from "../protocol/auto-captain.ts";

/** Where the text goes when sent, as far as its address or mentions say (the hint under the composer). */
export type ComposeAddress =
	/** Reaches this captain. */
	| { kind: "match"; captainId: string; name: string }
	/** Fits several captains: Dispatch asks which. */
	| { kind: "ambiguous"; captainIds: string[] }
	/** Names no captain: sending creates one by this name. */
	| { kind: "create"; name: string }
	/** Names only archived captains. */
	| { kind: "archived"; ref: string }
	/** Mentions several captains (names): Dispatch's model decides. */
	| { kind: "several"; names: string[] };

export interface ComposeResult {
	/** The mention being typed at the cursor (`""` right after `@`); absent when there is none. */
	query?: string;
	/** The completion rows for `query`, best first. */
	rows: MentionRow[];
	address?: ComposeAddress;
}

/** A leading `@token` that is still being typed (no whitespace or `, : ; ! ?` after it yet). */
const TYPING_ADDRESS = /^@[^\s,:;!?]*$/u;

/**
 * The address of a message once its token is complete; undefined while there is none or it is being
 * typed. A leading `@name` is the address (and may create a captain); without one, the captains
 * mentioned anywhere: one captain is a match, several leave it to Dispatch, unknown names are text.
 */
export function composeAddress(text: string, captains: readonly MentionCaptain[]): ComposeAddress | undefined {
	const active = captains.filter((c) => !c.archived);
	const trimmed = text.trimStart();
	if (TYPING_ADDRESS.test(trimmed)) return undefined;
	const address = parseAddress(trimmed, active);
	switch (address.kind) {
		case "match":
			return { kind: "match", captainId: address.captain.id, name: address.captain.name };
		case "ambiguous":
			return { kind: "ambiguous", captainIds: address.candidates.map((c) => c.id) };
		case "unknown": {
			const archived = captains.filter((c) => c.archived);
			if (matchCaptains(address.ref, archived).length > 0) return { kind: "archived", ref: address.ref };
			const name = autoCaptainName(address.ref);
			return name ? { kind: "create", name } : undefined;
		}
		case "none":
			break;
	}
	const mentioned = readMentions(trimmed, active);
	switch (mentioned.kind) {
		case "one":
			return { kind: "match", captainId: mentioned.captain.id, name: mentioned.captain.name };
		case "ambiguous":
			return { kind: "ambiguous", captainIds: mentioned.candidates.map((c) => c.id) };
		case "several":
			return { kind: "several", names: mentioned.candidates.map((c) => c.name) };
		case "none":
			return undefined;
	}
}

/** The completion and address for the composer's text with the cursor at `cursor` (UTF-16 offset). */
export function compose(text: string, cursor: number, captains: readonly MentionCaptain[]): ComposeResult {
	const lines = text.slice(0, Math.max(0, Math.min(cursor, text.length))).split("\n");
	const query = mentionQuery(lines, lines.length - 1, lines.at(-1)?.length ?? 0);
	const result: ComposeResult = { rows: query === undefined ? [] : mentionRows(query, captains) };
	if (query !== undefined) result.query = query;
	// A slash command goes as typed: no address.
	const address = text.trimStart().startsWith("/") ? undefined : composeAddress(text, captains);
	if (address) result.address = address;
	return result;
}
