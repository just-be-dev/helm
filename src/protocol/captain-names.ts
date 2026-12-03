/**
 * Captain names and handles: what a rename (`captain.rename`) keeps, and how every resolver
 * (Dispatch's router, the CLI, the store, the app) treats a captain's former handles.
 *
 * A rename changes the display name and the alias; the id stays (it names the captain's
 * directory, its thread ids, worktrees, branches, events and logs, and the classifier label). The
 * name and alias it had before stay in `Captain.formerAliases`: hidden handles that still resolve
 * an exact `@old` or `helm send old`. They rank after every exact current name, alias and id (so
 * a captain that now has that handle wins) and before prefix and word matches of names. They are
 * never shown in completions (typing one exactly lists the captain, which inserts its current
 * handle) nor to the classifier.
 */

import * as Schema from "effect/Schema";
import { MutableStruct } from "./schema.ts";

/** The longest captain name. */
export const CAPTAIN_NAME_MAX = 64;
/** How many former handles a captain keeps (newest first). */
export const FORMER_ALIASES_MAX = 8;
/** An alias: letters, digits, `-` and `_`, at most 32, starting with a letter or digit. */
export const ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const ALIAS_RULE = "alias may hold letters, digits, - and _ (at most 32)";

const Named = MutableStruct({
	id: Schema.String,
	name: Schema.String,
	alias: Schema.optionalKey(Schema.String),
	formerAliases: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
}).annotate({ identifier: "Named" });
interface Named extends Schema.Schema.Type<typeof Named> {}

/** The handles a captain answers to now: id, name, alias (lower case). */
export function currentHandles(c: Named): string[] {
	return [c.id, c.name, ...(c.alias ? [c.alias] : [])].map((h) => h.toLowerCase());
}

/**
 * The former handles after a rename from `before` to `after`: the old name and alias first, then
 * the earlier ones, without duplicates and without any handle the captain has again. Undefined when
 * none is left.
 */
export function formerAliasesAfterRename(before: Named, after: Named): string[] | undefined {
	const current = new Set(currentHandles(after));
	const seen = new Set<string>();
	const out: string[] = [];
	const candidates = [before.name, before.alias, ...(before.formerAliases ?? [])];
	for (const handle of candidates) {
		const h = handle?.trim();
		if (!h) continue;
		const lower = h.toLowerCase();
		if (current.has(lower) || seen.has(lower)) continue;
		seen.add(lower);
		out.push(h);
	}
	return out.length > 0 ? out.slice(0, FORMER_ALIASES_MAX) : undefined;
}

/** Whether `needle` (already trimmed) is one of the captain's former handles, case-insensitive. */
export function hasFormerAlias(c: { formerAliases?: readonly string[] }, needle: string): boolean {
	const lower = needle.toLowerCase();
	return (c.formerAliases ?? []).some((h) => h.toLowerCase() === lower);
}
