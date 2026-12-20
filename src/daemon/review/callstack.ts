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
 * helmd resolves each row's `[[path#symbol]]` refs to hunks when the guide is submitted, with the
 * refs in its prose (`refs.ts`: `ReviewGuide.refs`, so a click on the row lands on its hunk), and
 * warns the author about refs that resolve to nothing and blocks over `CALLSTACK_MAX_ROWS` rows;
 * neither refuses the guide.
 */

import type { RefUse } from "./refs.ts";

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

/**
 * The refs on the rows of the callstack blocks in `text` (one guide text, `where` it is), and the
 * warnings for blocks over `CALLSTACK_MAX_ROWS` rows.
 */
export function callstackRefs(where: string, text: string): { uses: RefUse[]; warnings: string[] } {
	const uses: RefUse[] = [];
	const warnings: string[] = [];
	for (const block of parseCallstacks(text)) {
		const name = block.title ? `callstack "${block.title}"` : "callstack block";
		if (block.rows.length > CALLSTACK_MAX_ROWS) {
			warnings.push(
				`${where}, ${name}: ${block.rows.length} rows; keep a block to one scenario of at most ~${CALLSTACK_MAX_ROWS} rows (split it, or drop helper calls)`,
			);
		}
		for (const row of block.rows) for (const ref of row.refs) uses.push({ where: `${where}, ${name}`, ref, row: true });
	}
	return { uses, warnings };
}
