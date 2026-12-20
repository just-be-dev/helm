/**
 * `callstack` blocks in a review guide's markdown: one scenario traced as nested calls, drawn by
 * the app as tree rows, `+` rows green and `-` rows red in a `callstack diff` block.
 *
 * ````md
 * ```callstack diff [Create a thread from the app]
 *  thread = createThread(task) [[src/daemon/threads.ts#createThread]]
 * -└── return spawnPi(task)
 * +├── worktree = ensureWorktree(task) # new: one per thread
 * +└── return spawnPi(task, worktree) [[src/pi-child/spawn.ts#spawnPi]]
 * ```
 * ````
 *
 * helmd resolves each row's `[[path#symbol]]` refs to hunks when the guide is submitted
 * (`ReviewGuide.refs`, so a click on the row lands on its hunk) and warns the author about refs
 * that resolve to nothing and blocks over `CALLSTACK_MAX_ROWS` rows; neither refuses the guide.
 */

import type { ReviewGuide, ReviewSymbolRef } from "../../protocol/review.ts";
import type { RefResolution } from "./symbols.ts";

/** Rows a block keeps to one scenario; more is a warning, not an error. */
export const CALLSTACK_MAX_ROWS = 12;

export type CallstackMark = "+" | "-" | " ";

export interface CallstackRow {
	mark: CallstackMark;
	/** The row without its mark and refs: tree glyphs, the call, an optional `# comment`. */
	text: string;
	/** `path#symbol` (or `path`) of each `[[ ]]` on the row. */
	refs: string[];
}

export interface CallstackBlock {
	title?: string;
	/** `callstack diff`: rows start with a `+`, `-` or space mark. */
	diff: boolean;
	rows: CallstackRow[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const REF = /\[\[([^\]\n]+)\]\]/g;

/** The fence's info string as a callstack header, or undefined for another fence. */
function header(info: string): { title?: string; diff: boolean } | undefined {
	const m = /^\s*callstack\b\s*(diff\b)?\s*(.*)$/.exec(info);
	if (!m) return undefined;
	const rest = (m[2] ?? "").trim();
	const bracket = /^\[(.*)\]$/.exec(rest);
	const title = (bracket ? (bracket[1] ?? "") : rest).trim();
	return { diff: Boolean(m[1]), ...(title ? { title } : {}) };
}

/** One row of a block's source (undefined for a blank line). */
export function parseRow(line: string, diff: boolean): CallstackRow | undefined {
	if (line.trim() === "") return undefined;
	const first = line[0];
	const mark: CallstackMark = diff && (first === "+" || first === "-") ? first : " ";
	const body = diff && (first === "+" || first === "-" || first === " ") ? line.slice(1) : line;
	const refs = [...body.matchAll(REF)].map((m) => (m[1] ?? "").trim()).filter(Boolean);
	const text = body
		.replace(REF, "")
		.replace(/\s+$/, "")
		.replace(/ {2,}#/, " #");
	return { mark, text, refs };
}

/** Every `callstack` block in `markdown`, in order (fences of other languages are skipped whole). */
export function parseCallstacks(markdown: string): CallstackBlock[] {
	const out: CallstackBlock[] = [];
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = FENCE.exec(lines[i] ?? "");
		if (!open) continue;
		const fence = open[1] ?? "```";
		const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
		const head = header(open[2] ?? "");
		const body: string[] = [];
		for (i++; i < lines.length && !close.test(lines[i] ?? ""); i++) body.push(lines[i] ?? "");
		if (!head) continue;
		const rows = body.flatMap((l) => parseRow(l, head.diff) ?? []);
		out.push({ ...head, rows });
	}
	return out;
}

/** The guide's markdown texts that may hold blocks (callstack, mermaid diff), with where each is (for warnings). */
export function guideTexts(guide: ReviewGuide): { where: string; text: string }[] {
	const out = [{ where: "overview", text: guide.overview }];
	for (const g of guide.groups) {
		out.push({ where: `group ${g.id}`, text: g.why });
		for (const h of g.hunks) if (h.note) out.push({ where: `group ${g.id}, note on ${h.id}`, text: h.note });
	}
	return out;
}

/**
 * The refs of a guide's callstack blocks resolved through `resolve`, and the warnings for the
 * author: a block over `CALLSTACK_MAX_ROWS` rows, a ref that lands nowhere.
 */
export async function checkCallstacks(
	guide: ReviewGuide,
	resolve: (refs: string[]) => Promise<Map<string, RefResolution>>,
): Promise<{ refs: Record<string, ReviewSymbolRef>; warnings: string[] }> {
	const warnings: string[] = [];
	const uses: { where: string; ref: string }[] = [];
	for (const { where, text } of guideTexts(guide)) {
		for (const block of parseCallstacks(text)) {
			const name = block.title ? `callstack "${block.title}"` : "callstack block";
			if (block.rows.length > CALLSTACK_MAX_ROWS) {
				warnings.push(
					`${where}, ${name}: ${block.rows.length} rows; keep a block to one scenario of at most ~${CALLSTACK_MAX_ROWS} rows (split it, or drop helper calls)`,
				);
			}
			for (const row of block.rows) for (const ref of row.refs) uses.push({ where: `${where}, ${name}`, ref });
		}
	}
	const refs: Record<string, ReviewSymbolRef> = {};
	if (uses.length === 0) return { refs, warnings };
	let resolved: Map<string, RefResolution>;
	try {
		resolved = await resolve([...new Set(uses.map((u) => u.ref))]);
	} catch (e) {
		warnings.push(`callstack refs not resolved: ${e instanceof Error ? e.message : String(e)}`);
		return { refs, warnings };
	}
	const told = new Set<string>();
	for (const { where, ref } of uses) {
		const r = resolved.get(ref);
		if (r?.ok) refs[ref] = r.ref;
		else if (!told.has(ref)) {
			told.add(ref);
			warnings.push(
				`${where}: [[${ref}]] does not resolve to a hunk (${r?.reason ?? "not looked up"}); its row will not jump`,
			);
		}
	}
	return { refs, warnings };
}
