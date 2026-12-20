/**
 * A review guide from a file (`review.submitGuide` with `path`): the thread writes the guide once
 * and passes its path, so a refused guide is fixed in the file instead of re-sent whole. JSON is
 * a `ReviewGuideSubmission` (optionally with `head`); anything else is read as this Markdown:
 *
 * ```markdown
 * # Title of the guide
 * head: <sha from review_skeleton>          (optional; the tool's head argument wins)
 *
 * ## Overview
 * What was asked, what changed, what behaves differently, what to check. Any Markdown; a
 * `##` heading other than the four below stays part of the text.
 *
 * ## Group g1: The core change
 * summary: One sentence.
 * attention: judgment                       (judgment or skim)
 * risk: high                                (high, medium or low)
 *
 * Why: the reason for the risk, any Markdown, up to the `hunks:` line.
 *
 * hunks:
 * - src/a.ts#1a2b3c4d  an optional note shown above the hunk
 *   - L42: an optional note drawn under new-side line 42 of that hunk
 * - src/b.ts#5e6f7a8b
 *
 * ## Mechanical m1: 40 files, identical rename
 * kind: rename
 * sample: src/x.ts#00aa11bb, src/y.ts#22cc33dd   (optional)
 * hunks:
 * - src/x.ts#00aa11bb
 *
 * ## Checks
 * - mise run check passed
 * ```
 *
 * Parsing collects every problem with its line number; helmd then validates the result like an
 * inline guide and returns parse and validation errors together.
 */

import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { MECHANICAL_KINDS, REVIEW_GUIDE_FILE_MAX } from "../../protocol/review.ts";

export interface GuideFile {
	/** The submission to validate (absent when the file could not be read at all). */
	submission?: Record<string, unknown>;
	/** A `head` the file names. */
	head?: string;
	errors: string[];
}

/** Read and parse the guide file at `path` (absolute). */
export function readGuideFile(path: string): GuideFile {
	let text: string;
	try {
		const size = statSync(path).size;
		if (size > REVIEW_GUIDE_FILE_MAX) {
			return { errors: [`${path}: ${size} bytes, a guide file is at most ${REVIEW_GUIDE_FILE_MAX}`] };
		}
		text = readFileSync(path, "utf8");
	} catch (e) {
		return { errors: [`cannot read the guide file ${path}: ${(e as Error).message}`] };
	}
	const ext = extname(path).toLowerCase();
	const json = ext === ".json" || (ext !== ".md" && ext !== ".markdown" && text.trimStart().startsWith("{"));
	return json ? parseJsonGuide(text) : parseMarkdownGuide(text);
}

export function parseJsonGuide(text: string): GuideFile {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (e) {
		return { errors: [`the guide file is not valid JSON: ${(e as Error).message}`] };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { errors: ["the guide file must hold a JSON object (title, overview, groups, …)"] };
	}
	const { head, ...submission } = value as Record<string, unknown>;
	const out: GuideFile = { submission, errors: [] };
	if (typeof head === "string" && head.trim() !== "") out.head = head.trim();
	return out;
}

type Section =
	| { kind: "overview" }
	| { kind: "checks" }
	| { kind: "group"; line: number; group: MdGroup }
	| { kind: "mechanical"; line: number; group: MdMechanical };

interface MdGroup {
	id: string;
	title: string;
	fields: Map<string, string>;
	why: string[];
	hunks: HunkItem[];
	inHunks: boolean;
}

interface HunkItem {
	id: string;
	note?: string;
	notes?: { line: number; text: string }[];
}

interface MdMechanical {
	id: string;
	reason: string;
	fields: Map<string, string>;
	hunks: string[];
	inHunks: boolean;
}

const SECTION = /^##\s+(overview|checks|group|mechanical)\b[ \t:]*(.*)$/i;
const FIELD = /^([a-z]+):\s*(.*)$/i;
const BULLET = /^\s*[-*+]\s+(.*)$/;
/** A line note under a hunk item: an indented `- L42: text`. */
const LINE_NOTE = /^\s+[-*+]\s+L(\d+)\b\s*[:—–-]?\s*(.*)$/;
const HUNK_ID = /^(\S(?:.*?\S)?#[0-9a-f]{8}(?:\.\d+)?)(?:\s+(.*))?$/;
const GROUP_FIELDS = new Set(["summary", "attention", "risk"]);
const MECHANICAL_FIELDS = new Set(["kind", "sample"]);

/** A hunk list item: `<id> [note]`, the id optionally in backticks, the note after `:`/`—`/`-`. */
function hunkItem(item: string): HunkItem {
	const ticked = /^`([^`]+)`(.*)$/.exec(item);
	const m = ticked ? null : HUNK_ID.exec(item);
	const [id, rest] = ticked ? [(ticked[1] ?? "").trim(), ticked[2]] : m ? [m[1] ?? "", m[2]] : splitFirst(item);
	const note = rest?.replace(/^[:—–-]\s*/, "").trim();
	return note ? { id, note } : { id };
}

function splitFirst(s: string): [string, string | undefined] {
	const i = s.search(/\s/);
	return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)];
}

/** Parse the Markdown guide format (see the module comment). */
export function parseMarkdownGuide(text: string): GuideFile {
	const errors: string[] = [];
	const lines = text.split(/\r?\n/);
	let title: string | undefined;
	let head: string | undefined;
	const overview: string[] = [];
	const checks: string[] = [];
	const sections: Section[] = [];
	let section: Section = { kind: "overview" };
	let preamble = true;
	let fence = false;

	lines.forEach((line, i) => {
		const n = i + 1;
		const isFence = /^\s*(```|~~~)/.test(line);
		const heading = fence || isFence ? null : SECTION.exec(line);
		if (isFence) fence = !fence;
		if (heading) {
			preamble = false;
			const kind = (heading[1] ?? "").toLowerCase();
			const rest = (heading[2] ?? "").trim();
			if (kind === "overview") section = { kind: "overview" };
			else if (kind === "checks") section = { kind: "checks" };
			else {
				const m = /^(\S+?):\s*(.*)$/.exec(rest);
				if (!m) {
					errors.push(`line ${n}: write "## ${heading[1]} <id>: <${kind === "group" ? "title" : "reason"}>"`);
				}
				const id = m?.[1] ?? rest;
				const label = m?.[2]?.trim() ?? "";
				section =
					kind === "group"
						? { kind, line: n, group: { id, title: label, fields: new Map(), why: [], hunks: [], inHunks: false } }
						: {
								kind: "mechanical",
								line: n,
								group: { id, reason: label, fields: new Map(), hunks: [], inHunks: false },
							};
			}
			sections.push(section);
			return;
		}
		if (preamble && !fence) {
			const h1 = /^#\s+(.*)$/.exec(line);
			if (h1 && title === undefined) {
				title = (h1[1] ?? "").trim();
				return;
			}
			const h = /^head:\s*(\S+)\s*$/i.exec(line);
			if (h && head === undefined && overview.every((l) => l.trim() === "")) {
				head = h[1];
				return;
			}
		}
		if (section.kind === "overview") {
			overview.push(line);
		} else if (section.kind === "checks") {
			const b = BULLET.exec(line);
			if (b) checks.push((b[1] ?? "").trim());
			else if (line.trim() !== "") {
				const last = checks.length - 1;
				if (last >= 0 && /^\s/.test(line)) checks[last] = `${checks[last]} ${line.trim()}`;
				else errors.push(`line ${n}: under ## Checks, write each check as "- <check>"`);
			}
		} else {
			const g = section.group;
			if (/^hunks:\s*$/i.test(line.trim()) && !fence) {
				g.inHunks = true;
				return;
			}
			if (g.inHunks) {
				if (line.trim() === "") return;
				const ln = LINE_NOTE.exec(line);
				const last = section.kind === "group" ? section.group.hunks.at(-1) : undefined;
				if (ln && last) {
					last.notes = [...(last.notes ?? []), { line: Number(ln[1]), text: (ln[2] ?? "").trim() }];
					return;
				}
				const b = BULLET.exec(line);
				if (!b) {
					errors.push(`line ${n}: under hunks:, write each hunk as "- <hunk id> [note]"`);
					return;
				}
				if (section.kind === "group") section.group.hunks.push(hunkItem((b[1] ?? "").trim()));
				else section.group.hunks.push(hunkItem((b[1] ?? "").trim()).id);
				return;
			}
			const known = section.kind === "group" ? GROUP_FIELDS : MECHANICAL_FIELDS;
			const f = FIELD.exec(line.trim());
			const fieldsOpen = section.kind === "mechanical" || section.group.why.every((l) => l.trim() === "");
			if (f && fieldsOpen && known.has((f[1] ?? "").toLowerCase())) {
				g.fields.set((f[1] ?? "").toLowerCase(), (f[2] ?? "").trim());
				return;
			}
			if (section.kind === "group") section.group.why.push(line);
			else if (line.trim() !== "") {
				errors.push(`line ${n}: a mechanical group has only kind:, sample: and hunks:`);
			}
		}
	});

	if (title === undefined) errors.push(`the guide file needs a "# <title>" line before the first section`);
	const groups: unknown[] = [];
	const mechanical: unknown[] = [];
	for (const s of sections) {
		if (s.kind === "group") {
			const g = s.group;
			const at = `## Group ${g.id} (line ${s.line})`;
			// A missing or bad value is an error here; the first allowed value stands in, so the
			// validator still checks the rest (hunk ids) and the refusal lists everything.
			const field = (key: string, allowed: readonly string[], fallback: string): string => {
				const v = (g.fields.get(key) ?? "").toLowerCase();
				if (v === "") errors.push(`${at}: missing "${key}:"`);
				else if (!allowed.includes(v)) errors.push(`${at}: ${key} "${v}" must be ${allowed.join(", ")}`);
				return allowed.includes(v) ? v : fallback;
			};
			const summary = g.fields.get("summary") ?? "";
			if (summary === "") errors.push(`${at}: missing "summary:"`);
			groups.push({
				id: g.id,
				title: g.title,
				summary,
				attention: field("attention", ["judgment", "skim"], "judgment"),
				risk: field("risk", ["high", "medium", "low"], "medium"),
				why: g.why.join("\n").trim(),
				hunks: g.hunks,
			});
		} else if (s.kind === "mechanical") {
			const g = s.group;
			const at = `## Mechanical ${g.id} (line ${s.line})`;
			const kind = (g.fields.get("kind") ?? "").toLowerCase();
			if (kind === "") errors.push(`${at}: missing "kind:"`);
			else if (!(MECHANICAL_KINDS as readonly string[]).includes(kind)) {
				errors.push(`${at}: kind "${kind}" must be one of ${MECHANICAL_KINDS.join(", ")}`);
			}
			const sample = (g.fields.get("sample") ?? "")
				.split(/[,\s]+/)
				.map((x) => x.replace(/^`|`$/g, ""))
				.filter((x) => x !== "");
			const valid = (MECHANICAL_KINDS as readonly string[]).includes(kind);
			mechanical.push({ id: g.id, reason: g.reason, kind: valid ? kind : "docs", hunks: g.hunks, sample });
		}
	}
	const submission: Record<string, unknown> = {
		title: title ?? "",
		overview: overview.join("\n").trim(),
		groups,
	};
	if (mechanical.length > 0) submission.mechanical = mechanical;
	if (checks.length > 0) submission.checks = checks;
	const out: GuideFile = { submission, errors };
	if (head !== undefined) out.head = head;
	return out;
}
