/**
 * `[[path#symbol]]` and `[[path]]` refs in a review guide's markdown: in its prose (overview, a
 * group's why, a hunk's note and line notes), on the rows of its `callstack` blocks and on the
 * messages of its `services` blocks. The app draws a prose ref as a link named by the symbol (or
 * the file) that goes to the hunk; a row's or a message's ref makes the row go there.
 *
 * helmd resolves every ref to a hunk when the guide is submitted (`resolveSymbolRefs`) into
 * `ReviewGuide.refs`, and warns the author about refs that land nowhere; that never refuses the
 * guide. Refs inside code (a fenced block other than a callstack, an inline code span) are text.
 */

import type { ReviewGuide, ReviewSymbolRef } from "../../protocol/review.ts";
import { callstackRefs } from "./callstack.ts";
import { servicesRefs } from "./services.ts";
import type { RefResolution } from "./symbols.ts";

/** One `[[ref]]` in a guide, `where` it is (for warnings); `row` on a callstack row, `step` on a services message. */
export interface RefUse {
	where: string;
	ref: string;
	row?: boolean;
	step?: boolean;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const REF = /\[\[([^\]\n]+)\]\]/g;

/** The `[[ref]]`s in `line` outside its inline code spans. */
function lineRefs(line: string): string[] {
	const out: string[] = [];
	let i = 0;
	let from = 0;
	const scan = (end: number) => {
		for (const m of line.slice(from, end).matchAll(REF)) {
			const r = (m[1] ?? "").trim();
			if (r) out.push(r);
		}
	};
	while (i < line.length) {
		if (line[i] !== "`") {
			i++;
			continue;
		}
		const n = /^`+/.exec(line.slice(i))?.[0].length ?? 1;
		const close = line.indexOf("`".repeat(n), i + n);
		if (close < 0) break;
		scan(i);
		i = close + n;
		from = i;
	}
	scan(line.length);
	return out;
}

/** The `[[ref]]`s in `markdown`'s prose, in order: outside fenced blocks and inline code. */
export function proseRefs(markdown: string): string[] {
	const out: string[] = [];
	let fence: RegExp | undefined;
	for (const line of markdown.split("\n")) {
		if (fence) {
			if (fence.test(line)) fence = undefined;
			continue;
		}
		const open = FENCE.exec(line)?.[1];
		if (open) {
			fence = new RegExp(`^ {0,3}${open[0] === "`" ? "`" : "~"}{${open.length},}\\s*$`);
			continue;
		}
		out.push(...lineRefs(line));
	}
	return out;
}

/** The guide's markdown texts (refs, callstack and mermaid diff blocks), with where each is (for warnings). */
export function guideTexts(guide: ReviewGuide): { where: string; text: string }[] {
	const out = [{ where: "overview", text: guide.overview }];
	for (const g of guide.groups) {
		out.push({ where: `group ${g.id}`, text: g.why });
		for (const h of g.hunks) {
			if (h.note) out.push({ where: `group ${g.id}, note on ${h.id}`, text: h.note });
			for (const n of h.notes ?? []) out.push({ where: `group ${g.id}, note on ${h.id} line ${n.line}`, text: n.text });
		}
	}
	return out;
}

/**
 * The guide's refs (prose and callstack rows) resolved through `resolve`, and the warnings for
 * the author: a callstack block over its row limit, a services block it cannot read, a ref that
 * lands nowhere.
 */
export async function checkGuideRefs(
	guide: ReviewGuide,
	resolve: (refs: string[]) => Promise<Map<string, RefResolution>>,
): Promise<{ refs: Record<string, ReviewSymbolRef>; warnings: string[] }> {
	const warnings: string[] = [];
	const uses: RefUse[] = [];
	for (const { where, text } of guideTexts(guide)) {
		const stacks = callstackRefs(where, text);
		warnings.push(...stacks.warnings);
		uses.push(...stacks.uses);
		const services = servicesRefs(where, text);
		warnings.push(...services.warnings);
		uses.push(...services.uses);
		for (const ref of proseRefs(text)) uses.push({ where, ref });
	}
	const refs: Record<string, ReviewSymbolRef> = {};
	if (uses.length === 0) return { refs, warnings };
	let resolved: Map<string, RefResolution>;
	try {
		resolved = await resolve([...new Set(uses.map((u) => u.ref))]);
	} catch (e) {
		warnings.push(`refs not resolved: ${e instanceof Error ? e.message : String(e)}`);
		return { refs, warnings };
	}
	const told = new Set<string>();
	for (const { where, ref, row, step } of uses) {
		const r = resolved.get(ref);
		if (r?.ok) refs[ref] = r.ref;
		else if (!told.has(ref)) {
			told.add(ref);
			const effect = row
				? "its row will not jump"
				: step
					? "its message will not jump"
					: "it shows as plain text, not a link";
			warnings.push(`${where}: [[${ref}]] does not resolve to a hunk (${r?.reason ?? "not looked up"}); ${effect}`);
		}
	}
	return { refs, warnings };
}
