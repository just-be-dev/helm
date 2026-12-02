/**
 * The captain's `notes` tool: append to and read its Drive's NOTES.md without shelling out.
 * The file is always `<drive>/NOTES.md` (no path parameter), and a NOTES.md that resolves outside
 * the Drive (a symlink) is refused. Rewrites and restructuring still use Pi's edit/write tools.
 */

import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { Type } from "typebox";
import { defineHelmTool, stringEnum, textResult } from "./tool-kit.ts";

export const NOTES_TOOL_NAME = "notes";
export const NOTES_READ_MAX = 20_000;

/** `<drive>/NOTES.md`, or an error when it resolves outside the Drive. */
export function notesPath(drivePath: string): string {
	const path = join(drivePath, "NOTES.md");
	if (!existsSync(path)) return path;
	const drive = realpathSync(drivePath);
	const real = realpathSync(path);
	const rel = relative(drive, real);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
		throw new Error(`NOTES.md resolves outside your Drive (${real}); fix it with edit/write`);
	return path;
}

/** `## Heading` lines, matched case-insensitively without the hashes. */
function headingName(line: string): string | undefined {
	const m = /^#{2,6}\s+(.*?)\s*#*\s*$/.exec(line);
	return m ? m[1]!.toLowerCase() : undefined;
}

/** The [start, end) line range of a section's body: after its heading, up to the next heading of any level ≤ its own. */
function sectionRange(lines: string[], section: string): { heading: number; end: number } | undefined {
	const want = section
		.replace(/^#+\s*/, "")
		.trim()
		.toLowerCase();
	const heading = lines.findIndex((l) => headingName(l) === want);
	if (heading === -1) return undefined;
	const level = /^#+/.exec(lines[heading]!)![0].length;
	let end = lines.length;
	for (let i = heading + 1; i < lines.length; i++) {
		const m = /^(#+)\s/.exec(lines[i]!);
		if (m && m[1]!.length <= level) {
			end = i;
			break;
		}
	}
	return { heading, end };
}

/**
 * Append `text` (one or more lines) to NOTES.md: at the end of the file, or with `section` at the
 * end of that `##` section (the first one with that name; created at the end of the file when
 * missing). Returns where it went.
 */
export function appendNotes(drivePath: string, text: string, section?: string): string {
	const path = notesPath(drivePath);
	const add = text.replace(/\r\n/g, "\n").replace(/^\n+|\s+$/g, "");
	if (!add) throw new Error("append needs `text`");
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	if (!section?.trim()) {
		const sepText = current === "" || current.endsWith("\n") ? "" : "\n";
		appendFileSync(path, `${sepText}${add}\n`);
		return "the end of NOTES.md";
	}
	const name = section
		.replace(/^#+\s*/, "")
		.trim()
		.replace(/\s+/g, " ");
	const lines = current.replace(/\n$/, "").split("\n");
	const range = current ? sectionRange(lines, name) : undefined;
	if (!range) {
		const body = current.replace(/\s+$/, "");
		writeFileSync(path, `${body ? `${body}\n\n` : ""}## ${name}\n\n${add}\n`);
		return `a new section "## ${name}" at the end of NOTES.md`;
	}
	// After the section's last non-blank line, keeping the blank line before the next heading.
	let at = range.end;
	while (at > range.heading + 1 && lines[at - 1]!.trim() === "") at--;
	const before = lines.slice(0, at);
	if (at === range.heading + 1) before.push("");
	const after = lines.slice(at);
	const tail = after.length > 0 && after[0]!.trim() !== "" ? ["", ...after] : after;
	writeFileSync(path, `${[...before, ...add.split("\n"), ...tail].join("\n")}\n`);
	return `the end of section "${lines[range.heading]!.replace(/^#+\s*/, "")}"`;
}

/** Read NOTES.md: whole, one section (heading included), or its last `tail` lines. */
export function readNotes(drivePath: string, options: { section?: string; tail?: number } = {}): string {
	const path = notesPath(drivePath);
	if (!existsSync(path)) return "";
	const text = readFileSync(path, "utf8");
	let lines = text.replace(/\n$/, "").split("\n");
	if (options.section?.trim()) {
		const range = sectionRange(lines, options.section);
		if (!range) throw new Error(`NOTES.md has no section "${options.section.trim()}"`);
		lines = lines.slice(range.heading, range.end);
		while (lines.length > 1 && lines[lines.length - 1]!.trim() === "") lines.pop();
	}
	if (options.tail !== undefined && options.tail > 0) lines = lines.slice(-Math.floor(options.tail));
	return lines.join("\n");
}

export function notesTool(ctx: { drivePath: () => Promise<string> }) {
	return defineHelmTool({
		name: NOTES_TOOL_NAME,
		label: "Notes",
		description: `Append to or read your Drive's NOTES.md (your plan and memory) without a shell command.

\`append\`: add \`text\` (one or more lines, written as given, e.g. "- helm-41: merged; next is the CLI"). With \`section\` (a heading name such as "Threads" or "Decisions") it goes at the end of that section, which is created at the end of the file when missing; without it, at the end of the file.
\`read\`: the whole file, one \`section\`, or its last \`tail\` lines.

To restructure or rewrite NOTES.md (drop stale lines, reorganize the plan), use edit/write on the file.`,
		promptSnippet: "Append a line to NOTES.md (optionally under a section) or read it",
		parameters: Type.Object({
			action: stringEnum(["append", "read"] as const),
			text: Type.Optional(Type.String({ description: "For append: the line(s) to add." })),
			section: Type.Optional(
				Type.String({ description: 'A section heading, without the hashes, e.g. "Threads" or "Decisions".' }),
			),
			tail: Type.Optional(Type.Number({ description: "For read: only the last N lines." })),
		}),
		async execute(_id, params) {
			const drive = await ctx.drivePath();
			if (params.action === "append") {
				if (!params.text?.trim()) throw new Error("append needs `text`");
				const where = appendNotes(drive, params.text, params.section);
				return textResult(`Added to ${where}.`, { path: join(drive, "NOTES.md") });
			}
			const options: { section?: string; tail?: number } = {};
			if (params.section) options.section = params.section;
			if (params.tail !== undefined) options.tail = params.tail;
			let text = readNotes(drive, options);
			if (text.length > NOTES_READ_MAX) text = `[…cut; ask for a section or tail]\n${text.slice(-NOTES_READ_MAX)}`;
			return textResult(text || "NOTES.md is empty.", { path: join(drive, "NOTES.md") });
		},
	});
}
