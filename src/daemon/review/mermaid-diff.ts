/**
 * Checks on a guide's ```mermaid diff blocks. The app draws them (app/src/mermaid_diff.rs): it
 * strips the `+`/`-` line marks and colours what changed. Here helmd only tells the author about a
 * block that would draw no change: one that marks no line, or a diagram the app cannot colour.
 *
 * ````md
 * ```mermaid diff
 *  flowchart LR
 *    Client --> Handler
 * -  Handler --> Service
 * +  Handler --> Validate
 * +  Validate --> Service
 * ```
 * ````
 */

import type { ReviewGuide } from "../../protocol/review.ts";
import { guideTexts } from "./callstack.ts";

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Diagram types whose changes the app colours: nodes and edges for flowcharts, boxes for the rest. */
export const MERMAID_DIFF_COLOURED = [
	"flowchart",
	"graph",
	"stateDiagram",
	"stateDiagram-v2",
	"classDiagram",
	"erDiagram",
];

export interface MermaidDiffBlock {
	/** The diagram type: the first word of its first line that is not blank or a comment. */
	kind: string;
	added: number;
	removed: number;
}

/** Whether a fence's info string opens a `mermaid diff` block. */
export function isMermaidDiff(info: string): boolean {
	const [lang, mode] = info.trim().split(/\s+/);
	return lang?.toLowerCase() === "mermaid" && (mode === "diff" || (mode?.startsWith("diff[") ?? false));
}

/** Every `mermaid diff` block in `markdown`, in order. */
export function parseMermaidDiffs(markdown: string): MermaidDiffBlock[] {
	const out: MermaidDiffBlock[] = [];
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = FENCE.exec(lines[i] ?? "");
		if (!open) continue;
		const fence = open[1] ?? "```";
		const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
		const body: string[] = [];
		for (i++; i < lines.length && !close.test(lines[i] ?? ""); i++) body.push(lines[i] ?? "");
		if (!isMermaidDiff(open[2] ?? "")) continue;
		const block: MermaidDiffBlock = { kind: "", added: 0, removed: 0 };
		let front = false;
		for (const line of body) {
			if (line.startsWith("+")) block.added++;
			else if (line.startsWith("-")) block.removed++;
			const t = line.replace(/^[+ -]/, "").trim();
			if (t === "---") front = !front;
			else if (!block.kind && !front && t && !t.startsWith("%%")) block.kind = t.split(/[\s;]/)[0] ?? "";
		}
		out.push(block);
	}
	return out;
}

/** Warnings for the guide's `mermaid diff` blocks that would show no change. */
export function checkMermaidDiffs(guide: ReviewGuide): string[] {
	const warnings: string[] = [];
	for (const { where, text } of guideTexts(guide)) {
		for (const b of parseMermaidDiffs(text)) {
			const name = `mermaid diff${b.kind ? ` (${b.kind})` : ""}`;
			if (b.added + b.removed === 0) {
				warnings.push(`${where}, ${name}: no line starts with + or -, so nothing shows as changed`);
			} else if (!MERMAID_DIFF_COLOURED.includes(b.kind)) {
				warnings.push(
					`${where}, ${name}: the app colours changes only in ${MERMAID_DIFF_COLOURED.join(", ")}; this one is drawn with its marks stripped and no colours`,
				);
			}
		}
	}
	return warnings;
}
