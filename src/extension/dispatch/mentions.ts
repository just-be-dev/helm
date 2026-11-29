/**
 * `@` mentions in Dispatch's editor: typing `@` at the start of a word, anywhere in a message,
 * lists the captains (handle, name, headline or purpose), filtered as you type; Tab or Enter
 * inserts `@handle `.
 * When the typed name matches no captain, the last row says that sending creates one
 * (`src/protocol/auto-captain.ts`), or that the name belongs to an archived captain.
 *
 * Pi's own `@` completion attaches files. A mention anywhere addresses the message (a leading
 * one with `parseAddress`, others with `readMentions`), so the captains come first and the file
 * matches for the same prefix follow them. A path (`@src/…`, `@./x`, `@"a b"`), an `@` glued
 * to a word (`me@x`) or one inside a backtick span is never a captain token, so it goes straight
 * to the files.
 *
 * The pure parts (`mentionQuery`, `mentionRows`) are what the tests and the provider share.
 */

import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import { autoCaptainName } from "../../protocol/auto-captain.ts";
import { hasFormerAlias } from "../../protocol/captain-names.ts";
import type { CaptainInfo } from "../../protocol/methods.ts";
import { matchCaptains, type RouteCaptain } from "./router.ts";

/** A captain as the mention list sees it. */
export interface MentionCaptain extends RouteCaptain {
	archived?: boolean;
}

export type MentionRow =
	/** An active captain; `handle` is what gets inserted after `@`. */
	| { kind: "captain"; handle: string; label: string; description: string; captainId: string }
	/** The typed name matches no captain: sending creates one by this name. */
	| { kind: "create"; handle: string; label: string; description: string; name: string }
	/** The typed name matches only archived captains: sending fails until one is unarchived. */
	| { kind: "archived"; handle: string; label: string; description: string; captainIds: string[] };

/** The router's address token (`parseAddress`): a letter or digit, then letters, digits, `_ . -`. */
const TOKEN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u;

/** Longest description shown in a row. */
const DESCRIPTION_CHARS = 72;

/**
 * The mention being typed: the text after a `@` that starts a word (at the start of a line, or
 * after whitespace or punctuation such as `(` `"` `,`) and runs up to the cursor. `""` right after
 * the `@`; `undefined` when the cursor is not in one (a path such as `@src/`, an email `me@x`, or
 * inside a backtick span).
 */
export function mentionQuery(lines: readonly string[], cursorLine: number, cursorCol: number): string | undefined {
	const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
	const m = /(?:^|[^\p{L}\p{N}_.\-+/\\@=&%#~$`])@(\S*)$/u.exec(before);
	if (!m) return undefined;
	if ((before.match(/`/gu)?.length ?? 0) % 2 === 1) return undefined;
	const fences = lines.slice(0, cursorLine).filter((l) => /^\s*(?:```|~~~)/u.test(l)).length;
	if (fences % 2 === 1) return undefined;
	const query = m[1]!;
	return query === "" || TOKEN.test(query) ? query : undefined;
}

/** What `@` inserts for a captain: its alias, else its id (both resolve exactly in the router). */
export function mentionHandle(c: RouteCaptain): string {
	return c.alias && TOKEN.test(c.alias) ? c.alias : c.id;
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function describe(c: MentionCaptain): string {
	const about = c.headline || c.purpose;
	const needs = c.needsYou.length > 0 ? ` (${c.needsYou.length} need${c.needsYou.length === 1 ? "s" : ""} you)` : "";
	const head = c.name.toLowerCase() === mentionHandle(c).toLowerCase() ? "" : `${c.name} · `;
	return oneLine(`${head}${about}${needs}`, DESCRIPTION_CHARS);
}

function isSubsequence(needle: string, hay: string): boolean {
	let i = 0;
	for (const ch of hay) if (ch === needle[i]) i++;
	return i === needle.length;
}

/**
 * How well a query fits a captain, lower is better; `undefined` when it does not. Everything the
 * router's `matchCaptains` accepts scores 0–2, so the list always holds the captain a send would
 * reach; it also accepts one-letter prefixes, substrings and subsequences, to find captains while
 * typing (the inserted handle then resolves exactly).
 */
function score(query: string, c: RouteCaptain): number | undefined {
	const q = query.toLowerCase();
	const keys = [c.alias, c.id, c.name].filter((k): k is string => !!k).map((k) => k.toLowerCase());
	const words = c.name.toLowerCase().split(/[^\p{L}\p{N}]+/u);
	if (keys.includes(q)) return 0;
	if (keys.some((k) => k.startsWith(q))) return 1;
	// An exact former handle (from before a rename) lists the captain, which inserts its current one.
	if (words.some((w) => w.startsWith(q)) || hasFormerAlias(c, q)) return 2;
	if (keys.some((k) => k.includes(q))) return 3;
	if (keys.some((k) => isSubsequence(q, k))) return 4;
	return undefined;
}

/**
 * Rows for a query: matching active captains, best first, then (when the router would not resolve
 * the query to any active captain) a row saying what sending does: create a captain, or fail
 * because the name belongs to an archived one.
 */
export function mentionRows(query: string, captains: readonly MentionCaptain[]): MentionRow[] {
	const active = captains.filter((c) => !c.archived);
	const scored = active
		.map((c) => ({ c, s: query ? score(query, c) : 0 }))
		.filter((x): x is { c: MentionCaptain; s: number } => x.s !== undefined)
		.sort((a, b) => a.s - b.s || a.c.name.localeCompare(b.c.name));
	const rows: MentionRow[] = scored.map(({ c }) => ({
		kind: "captain",
		handle: mentionHandle(c),
		label: `@${mentionHandle(c)}`,
		description: describe(c),
		captainId: c.id,
	}));
	if (!query || matchCaptains(query, active).length > 0) return rows;
	const name = autoCaptainName(query);
	if (!name) return rows;
	const archived = matchCaptains(
		name,
		captains.filter((c) => c.archived),
	);
	if (archived.length > 0) {
		const ids = archived.map((c) => c.id);
		rows.push({
			kind: "archived",
			handle: query,
			label: `@${query} (archived)`,
			description: `archived captain ${ids.join(", ")}: /captain unarchive ${ids[0]} first`,
			captainIds: ids,
		});
	} else {
		rows.push({
			kind: "create",
			handle: query,
			label: `Create captain “${name}”`,
			description: `no captain matches @${query}: sending creates one`,
			name,
		});
	}
	return rows;
}

/** Captains for the mention list; `undefined` when helmd cannot be reached. */
export type MentionSource = (signal: AbortSignal) => Promise<readonly MentionCaptain[] | undefined>;

/**
 * Wrap Pi's provider: captains first for a `@` that starts a word, then Pi's file matches for
 * the same prefix; everything else is Pi's.
 */
export function createMentionProvider(current: AutocompleteProvider, source: MentionSource): AutocompleteProvider {
	// What each of our items inserts. The editor preselects the first item whose `value` equals the
	// prefix (else the first that starts with it), so the best row gets the prefix as its value and
	// is preselected even when the create row (`@b`) or a file (`@board.md`) would win otherwise.
	const inserts = new WeakMap<AutocompleteItem, string>();
	return {
		// `@` is one of the editor's default trigger characters, so no `triggerCharacters` here.
		async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
			const query = mentionQuery(lines, cursorLine, cursorCol);
			if (query === undefined) return current.getSuggestions(lines, cursorLine, cursorCol, options);
			const prefix = `@${query}`;
			const [captains, files] = await Promise.all([
				source(options.signal).catch(() => undefined),
				current.getSuggestions(lines, cursorLine, cursorCol, options).catch(() => null),
			]);
			const rows = captains ? mentionRows(query, captains) : [];
			const items: AutocompleteItem[] = rows.map((row, i) => {
				const item = { value: i === 0 ? prefix : `@${row.handle}`, label: row.label, description: row.description };
				inserts.set(item, `@${row.handle}`);
				return item;
			});
			if (files && files.prefix === prefix) items.push(...files.items);
			return items.length > 0 ? { items, prefix } : null;
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			const insert = inserts.get(item);
			if (insert === undefined) return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			const line = lines[cursorLine] ?? "";
			const before = line.slice(0, cursorCol - prefix.length);
			const after = line.slice(cursorCol);
			const space = /^\s/u.test(after) ? "" : " ";
			const next = [...lines];
			next[cursorLine] = `${before}${insert}${space}${after}`;
			return { lines: next, cursorLine, cursorCol: before.length + insert.length + 1 };
		},
		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	};
}

/** `CaptainInfo` (from `captain.list`) as a mention captain. */
export function toMentionCaptain(info: CaptainInfo): MentionCaptain {
	const c: MentionCaptain = {
		id: info.captain.id,
		name: info.captain.name,
		purpose: info.captain.purpose,
		needsYou: info.digest.needsYou.map((i) => i.text),
	};
	if (info.captain.alias) c.alias = info.captain.alias;
	if (info.captain.formerAliases?.length) c.formerAliases = info.captain.formerAliases;
	if (info.digest.headline) c.headline = info.digest.headline;
	if (info.captain.state === "archived") c.archived = true;
	return c;
}

/**
 * A cached captain list for the editor: refreshed at most every `ttlMs` while the user types, and
 * the last good list (or `undefined`) when helmd is slow or down, so a keystroke never waits long.
 */
export function cachedMentionSource(
	load: () => Promise<readonly MentionCaptain[]>,
	options: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
): MentionSource {
	const ttl = options.ttlMs ?? 3000;
	const timeoutMs = options.timeoutMs ?? 1500;
	const now = options.now ?? Date.now;
	let last: readonly MentionCaptain[] | undefined;
	let loadedAt = Number.NEGATIVE_INFINITY;
	let inflight: Promise<readonly MentionCaptain[] | undefined> | undefined;
	return async () => {
		if (last && now() - loadedAt < ttl) return last;
		inflight ??= load()
			.then((list) => {
				last = list;
				loadedAt = now();
				return list;
			})
			.catch(() => last)
			.finally(() => {
				inflight = undefined;
			});
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<readonly MentionCaptain[] | undefined>((resolve) => {
			timer = setTimeout(() => resolve(last), timeoutMs);
		});
		return Promise.race([inflight, timeout]).finally(() => clearTimeout(timer));
	};
}
