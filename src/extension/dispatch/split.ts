/**
 * Explicit split by `@mentions` (DESIGN.md "Split messages"): a pure function of the text and the
 * captains, no model call.
 *
 * The rule:
 * - A **split point** is an `@name` token (the same token as an address: it ends at whitespace,
 *   `,` `:` `;` `!` `?` or the end) that starts the message, a line (after optional indentation
 *   and a list marker `-` `*` `+` `•` `1.` `1)`), or a sentence (after `.` `!` `?`, optional
 *   closing quotes or brackets, and whitespace).
 * - Mentions anywhere else are references and stay in the text ("ask @cantrip later"). An email
 *   (`me@example.com`) never starts a sentence, and `@` inside backticks or a fenced code block is
 *   ignored.
 * - The message splits only when its split points name **two or more different captains**. A
 *   name that fits no captain counts (the captain is created, as for a leading `@name`); a name
 *   that fits several captains cancels the split, so the usual address handling asks.
 * - Each segment runs from its mention to the next split point naming a different captain. Text
 *   before the first split point is a preamble that goes with every part. Two segments for one
 *   captain become one part. A segment with nothing after its mention is dropped (the preamble
 *   alone is no part).
 * - `!queue` / `!steer` right after a mention set that part's delivery mode; one at the very start
 *   of the message applies to every part without its own.
 */

import { autoCaptainName } from "../../protocol/auto-captain.ts";
import type { DeliveryMode } from "../../protocol/model.ts";
import type { RouteCaptain } from "./router.ts";
import { matchCaptains, parseAddress } from "./router.ts";

export type MentionTarget =
	| { kind: "captain"; captain: RouteCaptain; ref: string }
	/** No captain has this name: Dispatch creates one (`src/protocol/auto-captain.ts`). */
	| { kind: "new"; ref: string; name: string };

export interface MentionPart {
	target: MentionTarget;
	/** The captain's segment(s), mentions removed. The preamble is not included. */
	segment: string;
	mode?: DeliveryMode;
}

export interface MentionSplit {
	/** Text before the first split point (shared by every part); may be empty. */
	preamble: string;
	parts: MentionPart[];
}

const MENTION = /@([\p{L}\p{N}][\p{L}\p{N}_.-]*)(?=[\s,:;!?]|$)/gu;
/** Before a mention: the start of the text or of a line, with an optional list marker. */
const LINE_START = /(?:^|\n)([ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?)$/u;
/** Before a mention: the end of a sentence. */
const SENTENCE_END = /[.!?]["'”’)\]]*\s+$/u;
/** Before a mention at the very start: a delivery directive (`!steer @board …`). */
const LEADING_MODE = /^\s*(?:!queue|!steer)\s+$/iu;

/**
 * A mention anywhere in the text (`findMentions`): an `@name` token not glued to a word, path or
 * address before it (so `me@example.com` and `x/@y` are not mentions), ending like an address or
 * before a closing bracket or quote (`(cc @ops)`). `@board's` is text, as at the start.
 */
const ANY_MENTION = /(?<![\p{L}\p{N}_.\-+/\\@=&%#~$])@([\p{L}\p{N}][\p{L}\p{N}_.-]*)(?=[\s,:;!?)\]}"”]|$)/gu;
/** URLs, blanked like code before looking for mentions: `https://x.dev/@ops` mentions no one. */
const URL_LIKE = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:)\S+/giu;

/** The text with code (fenced blocks, inline backtick spans) blanked out, same length. */
export function maskCode(text: string): string {
	const blank = (s: string): string => s.replace(/[^\n]/g, " "); // per UTF-16 unit: same length
	return text
		.replace(/(^|\n)([ \t]*)(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[^\n]*(?=\n|$)|$)/gu, (m) => blank(m))
		.replace(/(`+)[^`]*?\1/gu, (m) => blank(m));
}

interface SplitPoint {
	/** Where the previous segment ends (before a list marker on this line). */
	cut: number;
	/** Where the mention starts. */
	at: number;
	ref: string;
	target: MentionTarget;
	key: string;
}

function targetOf(
	ref: string,
	captains: readonly RouteCaptain[],
): { target: MentionTarget; key: string } | "ambiguous" | undefined {
	const matches = matchCaptains(ref, captains);
	if (matches.length > 1) return "ambiguous";
	if (matches.length === 1) {
		const captain = matches[0]!;
		return { target: { kind: "captain", captain, ref }, key: `id:${captain.id}` };
	}
	const name = autoCaptainName(ref);
	if (!name) return undefined;
	return { target: { kind: "new", ref, name }, key: `new:${name.toLowerCase()}` };
}

/** One `@name` anywhere in a message that fits at least one active captain. */
export interface FoundMention {
	/** Where the `@` is. */
	at: number;
	/** The name as typed, trailing punctuation removed. */
	ref: string;
	/** The captains it fits (`matchCaptains`): one, or several when it is ambiguous. */
	captains: RouteCaptain[];
}

/**
 * Every mention of a captain in the text, in order: at the start, mid-sentence, at the end, after
 * punctuation or a newline. Code and URLs are skipped, an email address is no mention, and a name
 * that fits no captain is plain text (only a leading address creates a captain).
 */
export function findMentions(text: string, captains: readonly RouteCaptain[]): FoundMention[] {
	if (!text.includes("@")) return [];
	const blank = (s: string): string => s.replace(/[^\n]/g, " "); // per UTF-16 unit: same length
	const masked = maskCode(text).replace(URL_LIKE, blank);
	const found: FoundMention[] = [];
	for (const m of masked.matchAll(ANY_MENTION)) {
		const ref = m[1]!.replace(/[,:;.!?]+$/u, "");
		if (!ref) continue;
		const fits = matchCaptains(ref, captains);
		if (fits.length > 0) found.push({ at: m.index, ref, captains: fits });
	}
	return found;
}

/** Split a message by its sentence-start mentions. `undefined` when it is not a split message. */
export function splitByMentions(text: string, captains: readonly RouteCaptain[]): MentionSplit | undefined {
	if (!text.includes("@")) return undefined;
	const masked = maskCode(text);
	const points: SplitPoint[] = [];
	for (const m of masked.matchAll(MENTION)) {
		const at = m.index;
		const before = masked.slice(0, at);
		let cut: number;
		const line = LINE_START.exec(before);
		if (line) cut = at - line[1]!.length;
		else if (SENTENCE_END.test(before) || LEADING_MODE.test(before)) cut = at;
		else continue;
		const ref = m[1]!.replace(/[,:;.!?]+$/u, "");
		if (!ref) continue;
		const resolved = targetOf(ref, captains);
		if (resolved === "ambiguous") return undefined;
		if (!resolved) continue;
		points.push({ cut, at, ref, ...resolved });
	}
	if (new Set(points.map((p) => p.key)).size < 2) return undefined;

	let preamble = text.slice(0, points[0]!.cut).trim();
	let sharedMode: DeliveryMode | undefined;
	const lead = /^(!queue|!steer)(?=\s|$)/iu.exec(preamble);
	if (lead) {
		sharedMode = lead[1]!.toLowerCase() === "!steer" ? "steer" : "queue";
		preamble = preamble.slice(lead[0].length).trim();
	}

	const byKey = new Map<string, { target: MentionTarget; segments: string[]; mode?: DeliveryMode }>();
	for (let i = 0; i < points.length; i++) {
		const p = points[i]!;
		// A run of split points for the same captain is one segment.
		if (i > 0 && points[i - 1]!.key === p.key) continue;
		let end = text.length;
		for (let j = i + 1; j < points.length; j++) {
			if (points[j]!.key !== p.key) {
				end = points[j]!.cut;
				break;
			}
		}
		const address = parseAddress(text.slice(p.at, end), []);
		const body = address.body.trim();
		if (!body) continue;
		let entry = byKey.get(p.key);
		if (!entry) {
			entry = { target: p.target, segments: [] };
			byKey.set(p.key, entry);
		}
		entry.segments.push(body);
		if (address.mode && !entry.mode) entry.mode = address.mode;
	}
	if (byKey.size < 2) return undefined;
	const parts: MentionPart[] = [...byKey.values()].map((e) => {
		const part: MentionPart = { target: e.target, segment: e.segments.join("\n\n") };
		const mode = e.mode ?? sharedMode;
		if (mode) part.mode = mode;
		return part;
	});
	return { preamble, parts };
}

/** A part's own words: the preamble (if any), then its segment. What the captain is asked to do. */
export function partText(preamble: string, segment: string): string {
	return preamble ? `${preamble}\n\n${segment}` : segment;
}
