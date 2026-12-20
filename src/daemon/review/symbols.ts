/**
 * Symbol lookup for a review's diff: `[[path#symbol]]` refs in a guide (a `callstack` block's
 * rows) resolved to the hunk that changes that function, so a click in the app lands on it.
 *
 * A light parser, no tree-sitter: strings, comments and regex literals are blanked out, function
 * definitions are found by their first line and their body by brace matching (TypeScript and
 * Rust). Other files resolve a symbol by the hunk whose lines mention it.
 */

import type { ReviewSymbolRef } from "../../protocol/review.ts";
import type { BranchDiff, DiffHunk } from "./diff.ts";
import { readBlobHeads } from "./git.ts";

export type Lang = "ts" | "rust";

const MAX_FILE_BYTES = 512 * 1024;

export function languageOf(path: string): Lang | undefined {
	if (/\.(?:[cm]?ts|tsx)$/.test(path) && !path.endsWith(".d.ts")) return "ts";
	if (path.endsWith(".rs")) return "rust";
	return undefined;
}

// ------------------------------------------------------------------ blanking

/** `src` with the insides of strings, comments and regex literals replaced by spaces (newlines kept). */
export function blank(src: string, lang: Lang): string {
	const out = src.split("");
	const n = src.length;
	const fill = (a: number, b: number) => {
		for (let j = a; j < b; j++) if (out[j] !== "\n") out[j] = " ";
	};
	let i = 0;
	while (i < n) {
		const c = src[i];
		const d = src[i + 1];
		if (c === "/" && d === "/") {
			const e = src.indexOf("\n", i);
			const end = e < 0 ? n : e;
			fill(i, end);
			i = end;
		} else if (c === "/" && d === "*") {
			const e = src.indexOf("*/", i + 2);
			const end = e < 0 ? n : e + 2;
			fill(i, end);
			i = end;
		} else if (c === '"' || (lang === "ts" && (c === "'" || c === "`"))) {
			const end = stringEnd(src, i, c, c === "`" || lang === "rust");
			fill(i + 1, end - 1);
			i = end;
		} else if (lang === "rust" && c === "'") {
			const m = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'\n])'/.exec(src.slice(i, i + 12));
			if (m) {
				fill(i + 1, i + m[0].length - 1);
				i += m[0].length;
			} else i++; // a lifetime
		} else if (lang === "rust" && c === "r" && (d === "#" || d === '"') && !/\w/.test(src[i - 1] ?? "")) {
			const m = /^r(#*)"/.exec(src.slice(i, i + 12));
			if (!m) {
				i++;
				continue;
			}
			const close = `"${m[1]}`;
			const e = src.indexOf(close, i + m[0].length);
			const end = e < 0 ? n : e + close.length;
			fill(i + m[0].length, end - close.length);
			i = end;
		} else if (lang === "ts" && c === "/" && regexAllowed(src, i)) {
			const end = regexEnd(src, i);
			if (end > 0) {
				fill(i + 1, end);
				i = end;
			} else i++;
		} else i++;
	}
	return out.join("");
}

function stringEnd(src: string, i: number, quote: string, multiline: boolean): number {
	let j = i + 1;
	while (j < src.length) {
		const c = src[j];
		if (c === "\\") j += 2;
		else if (c === quote) return j + 1;
		else if (c === "\n" && !multiline) return j;
		else j++;
	}
	return src.length;
}

function regexAllowed(src: string, i: number): boolean {
	let j = i - 1;
	while (j >= 0 && (src[j] === " " || src[j] === "\t")) j--;
	if (j < 0 || src[j] === "\n") return true;
	if ("(,=:[!&|?{};+-*%<>~^".includes(src[j] ?? "")) return true;
	return /\b(return|typeof|case|in|of)$/.test(src.slice(Math.max(0, j - 7), j + 1));
}

/** The end (index of the closing `/`) of a regex literal starting at `i`, or -1 when none on the line. */
function regexEnd(src: string, i: number): number {
	let inClass = false;
	for (let j = i + 1; j < src.length; j++) {
		const c = src[j];
		if (c === "\n") return -1;
		if (c === "\\") j++;
		else if (c === "[") inClass = true;
		else if (c === "]") inClass = false;
		else if (c === "/" && !inClass) return j;
	}
	return -1;
}

// ------------------------------------------------------------------ definitions

export interface FnDef {
	/** Unique within its file: the qualified name, `#2` on for repeats. */
	key: string;
	/** As shown: `Type::name` (Rust), `Class.name` (TS), or the name. */
	name: string;
	bare: string;
	container?: string;
	/** 1-based first and last line. */
	start: number;
	end: number;
	/** Offset of the body's opening brace in the blanked text, and the body's end. */
	bodyFrom: number;
	bodyTo: number;
}

export interface ParsedFile {
	path: string;
	lang: Lang;
	text: string;
	defs: FnDef[];
}

const KEYWORDS = new Set(
	"if else for while switch catch return function constructor match loop fn let const var await typeof delete void yield in of as do try super import export default async unsafe move where impl use mod pub struct enum trait type static extern crate self Self this sizeof Some None Ok Err Box Vec String"
		.split(" ")
		.filter(Boolean),
);

const TS_FN = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/;
const TS_CONST =
	/^\s*(?:(?:export\s+)?(?:const|let|var)\s+|(?:(?:public|private|protected|static|readonly|override)\s+)+)([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\(|<|[A-Za-z_$][\w$]*\s*=>)/;
const TS_METHOD =
	/^\s+(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/;
const TS_CLASS = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const RS_FN =
	/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/;
const RS_IMPL = /^\s*(?:unsafe\s+)?impl\b(.*)$/;
const RS_TRAIT = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/;
const RS_MOD = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/;

/**
 * The offset of the body brace of a definition starting at `from`: the first `{` that ends a line
 * with parens, angle brackets and braces balanced since `from`; -1 when a `;` comes first (a
 * declaration) or nothing is found within a few lines.
 */
function bodyBrace(text: string, from: number, needArrow: boolean): number {
	let paren = 0;
	let angle = 0;
	let brace = 0;
	let lines = 0;
	let arrow = !needArrow;
	let inline = -1;
	for (let i = from; i < text.length; i++) {
		const c = text[i];
		if (c === "\n" && inline >= 0 && brace === 0) return arrow ? inline : -1;
		if (c === "(" || c === "[") paren++;
		else if (c === ")" || c === "]") paren--;
		else if (c === "<") angle++;
		else if (c === ">") {
			if (text[i - 1] === "=" || text[i - 1] === "-") {
				if (text[i - 1] === "=") arrow = true;
			} else angle = Math.max(0, angle - 1);
		} else if (c === ";" && paren === 0 && angle === 0 && brace === 0) return -1;
		else if (c === "{") {
			if (paren === 0 && angle === 0 && brace === 0 && /^[ \t]*(\n|$)/.test(text.slice(i + 1, i + 200))) {
				return arrow ? i : -1;
			}
			if (paren === 0 && angle === 0 && brace === 0 && inline < 0) inline = i;
			brace++;
		} else if (c === "}") brace--;
		else if (c === "\n" && ++lines > 15) return -1;
		if (c === "f" && text.startsWith("function", i)) arrow = true;
	}
	// A one-line body on the file's last line, with no newline after it.
	return inline >= 0 && brace === 0 && arrow ? inline : -1;
}

function matchBrace(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return i;
	}
	return text.length;
}

function lineStarts(text: string): number[] {
	const out = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === "\n") out.push(i + 1);
	return out;
}

function lineOf(starts: number[], offset: number): number {
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if ((starts[mid] ?? 0) <= offset) lo = mid;
		else hi = mid - 1;
	}
	return lo + 1;
}

function implName(rest: string): string | undefined {
	let s = rest.trim();
	if (s.startsWith("<")) {
		let depth = 0;
		let i = 0;
		for (; i < s.length; i++) {
			if (s[i] === "<") depth++;
			else if (s[i] === ">" && s[i - 1] !== "-" && --depth === 0) break;
		}
		s = s.slice(i + 1);
	}
	s = s.split("{")[0]?.split(/\bwhere\b/)[0] ?? "";
	const forAt = s.search(/\sfor\s/);
	if (forAt >= 0) s = s.slice(forAt + 5);
	s = s
		.replace(/<[\s\S]*$/, "")
		.replace(/^[&\s]*(?:dyn\s+|mut\s+)?/, "")
		.trim();
	const name = s.split("::").pop()?.trim();
	return name && /^[A-Za-z_]\w*$/.test(name) ? name : undefined;
}

/** Parse the function definitions of one file. */
export function parseFile(path: string, src: string, lang: Lang): ParsedFile {
	const text = blank(src, lang);
	const starts = lineStarts(text);
	const defs: FnDef[] = [];
	const containers: { name: string; end: number; test: boolean }[] = [];
	const seen = new Map<string, number>();
	for (let ln = 0; ln < starts.length; ln++) {
		const at = starts[ln] ?? 0;
		const lineEnd = text.indexOf("\n", at);
		const line = text.slice(at, lineEnd < 0 ? text.length : lineEnd);
		while (containers.length > 0 && (containers.at(-1)?.end ?? 0) < at) containers.pop();
		const inTest = containers.some((c) => c.test);
		// containers
		let container: { name: string; test: boolean } | undefined;
		if (lang === "ts") {
			const m = TS_CLASS.exec(line);
			if (m?.[1]) container = { name: m[1], test: false };
		} else {
			const impl = RS_IMPL.exec(line);
			const trait = RS_TRAIT.exec(line);
			const mod = RS_MOD.exec(line);
			const name = impl ? implName(impl[1] ?? "") : trait?.[1];
			if (name) container = { name, test: false };
			else if (mod?.[1] && /tests?$/.test(mod[1])) container = { name: mod[1], test: true };
		}
		if (container) {
			const open = bodyBrace(text, at, false);
			if (open >= 0) containers.push({ ...container, end: matchBrace(text, open) });
			continue;
		}
		if (inTest) continue;
		let name: string | undefined;
		let needArrow = false;
		if (lang === "ts") {
			const fn = TS_FN.exec(line);
			const cst = fn ? undefined : TS_CONST.exec(line);
			const method = fn || cst || containers.length === 0 ? undefined : TS_METHOD.exec(line);
			name = fn?.[1] ?? cst?.[1] ?? method?.[1];
			needArrow = Boolean(cst);
		} else {
			name = RS_FN.exec(line)?.[1];
		}
		if (!name || KEYWORDS.has(name)) continue;
		const open = bodyBrace(text, at, needArrow);
		if (open < 0) continue;
		const close = matchBrace(text, open);
		const owner = containers.at(-1)?.name;
		const qualified = owner ? `${owner}${lang === "rust" ? "::" : "."}${name}` : name;
		const k = (seen.get(qualified) ?? 0) + 1;
		seen.set(qualified, k);
		defs.push({
			key: k === 1 ? qualified : `${qualified}#${k}`,
			name: qualified,
			bare: name,
			...(owner ? { container: owner } : {}),
			start: ln + 1,
			end: lineOf(starts, close),
			bodyFrom: open,
			bodyTo: close,
		});
	}
	return { path, lang, text, defs };
}

// ------------------------------------------------------------------ refs to hunks

/** A changed file with its sources at the base and the head (absent when added, deleted or too big). */
export interface SourceFile {
	path: string;
	oldPath?: string;
	oldSrc?: string;
	newSrc?: string;
	hunks: DiffHunk[];
}

export type RefResolution = { ok: true; ref: ReviewSymbolRef } | { ok: false; reason: string };

/**
 * The first hunk that adds or removes a line inside `def` (by `side` line numbers; a line of the
 * other side counts where it stands, between two lines).
 */
function hunkFor(hunks: DiffHunk[], def: FnDef, side: "old" | "new"): DiffHunk | undefined {
	return hunks.find((h) => {
		let o = h.oldStart;
		let n = h.newStart;
		for (const l of h.lines) {
			const own = side === "old" ? "-" : "+";
			const at = side === "old" ? o : n;
			// A line of the other side stands between `at - 1` and `at`: inside only past the first line.
			if (l.kind === own && def.start <= at && at <= def.end) return true;
			if (l.kind !== " " && l.kind !== own && def.start < at && at <= def.end) return true;
			if (l.kind !== "+") o++;
			if (l.kind !== "-") n++;
		}
		return false;
	});
}

/** The definition `symbol` names: by key (`Type::name`, `Class.name`), then qualified name, then a unique bare name. */
function findDef(defs: FnDef[], symbol: string): FnDef | undefined {
	const byKey = defs.find((d) => d.key === symbol || d.name === symbol);
	if (byKey) return byKey;
	const bare = defs.filter((d) => d.bare === symbol);
	return bare.length === 1 ? bare[0] : undefined;
}

/** The first line (new-side number, old-side for a removed line) of a hunk that mentions `symbol`. */
function mention(hunks: DiffHunk[], symbol: string): { hunk: DiffHunk; line: number; removed: boolean } | undefined {
	for (const h of hunks) {
		let o = h.oldStart;
		let n = h.newStart;
		for (const l of h.lines) {
			if (l.kind !== " " && l.text.includes(symbol))
				return { hunk: h, line: l.kind === "-" ? o : n, removed: l.kind === "-" };
			if (l.kind !== "+") o++;
			if (l.kind !== "-") n++;
		}
	}
	return undefined;
}

/**
 * Where `[[ref]]` (`path`, or `path#symbol`) lands in the diff: the hunk that changes that
 * function, with the function's lines; for a file without a parser, the hunk that mentions the
 * symbol; for a bare path, the file's first hunk. Pure; see `resolveSymbolRefs`.
 */
export function resolveRef(ref: string, files: SourceFile[]): RefResolution {
	const hash = ref.indexOf("#");
	const path = (hash < 0 ? ref : ref.slice(0, hash)).trim();
	const symbol = hash < 0 ? "" : ref.slice(hash + 1).trim();
	const file = files.find((f) => f.path === path || f.oldPath === path);
	if (!file) return { ok: false, reason: `${path} is not changed on the branch` };
	const first = file.hunks[0];
	if (!first) return { ok: false, reason: `${path} has no hunks` };
	if (!symbol) return { ok: true, ref: { hunk: first.id } };
	const lang = languageOf(path);
	if (!lang) {
		const m = mention(file.hunks, symbol);
		if (!m) return { ok: false, reason: `no changed line in ${path} mentions ${symbol}` };
		return {
			ok: true,
			ref: { hunk: m.hunk.id, line: m.line, endLine: m.line, ...(m.removed ? { removed: true } : {}) },
		};
	}
	const neu = file.newSrc !== undefined ? parseFile(file.path, file.newSrc, lang).defs : [];
	const old = file.oldSrc !== undefined ? parseFile(file.oldPath ?? file.path, file.oldSrc, lang).defs : [];
	const now = findDef(neu, symbol);
	const before = findDef(old, now?.key ?? symbol);
	if (now) {
		const h = hunkFor(file.hunks, now, "new");
		if (h) return { ok: true, ref: { hunk: h.id, line: now.start, endLine: now.end } };
		const hb = before && hunkFor(file.hunks, before, "old");
		if (hb && before) return { ok: true, ref: { hunk: hb.id, line: before.start, endLine: before.end, removed: true } };
		return { ok: false, reason: `${symbol} in ${path} is not changed by any hunk (an unchanged row needs no ref)` };
	}
	if (before) {
		const h = hunkFor(file.hunks, before, "old");
		if (h) return { ok: true, ref: { hunk: h.id, line: before.start, endLine: before.end, removed: true } };
	}
	const changed = [
		...new Set(
			[...neu, ...old].filter((d) => hunkFor(file.hunks, d, neu.includes(d) ? "new" : "old")).map((d) => d.name),
		),
	];
	const known = changed.length > 0 ? `; changed functions there: ${changed.slice(0, 6).join(", ")}` : "";
	return { ok: false, reason: `no function ${symbol} in ${path}${known}` };
}

/** Resolve `refs` against a branch diff, reading only the files they name at its base and head. */
export async function resolveSymbolRefs(
	repo: string,
	diff: BranchDiff,
	refs: string[],
): Promise<Map<string, RefResolution>> {
	const paths = new Set(refs.map((r) => (r.includes("#") ? r.slice(0, r.indexOf("#")) : r).trim()));
	const named = diff.files.filter(
		(f) => !f.binary && (paths.has(f.path) || (f.oldPath !== undefined && paths.has(f.oldPath))),
	);
	const specs: string[] = [];
	for (const f of named) {
		if (!languageOf(f.path)) continue;
		if (f.status !== "added") specs.push(`${diff.base}:${f.oldPath ?? f.path}`);
		if (f.status !== "deleted") specs.push(`${diff.head}:${f.path}`);
	}
	const blobs = specs.length > 0 ? await readBlobHeads(repo, specs, MAX_FILE_BYTES) : new Map<string, string>();
	const full = (spec: string) => {
		const s = blobs.get(spec);
		return s !== undefined && Buffer.byteLength(s) < MAX_FILE_BYTES ? s : undefined;
	};
	const files: SourceFile[] = diff.files.map((f) => {
		const oldSrc = f.status === "added" ? undefined : full(`${diff.base}:${f.oldPath ?? f.path}`);
		const newSrc = f.status === "deleted" ? undefined : full(`${diff.head}:${f.path}`);
		return {
			path: f.path,
			...(f.oldPath ? { oldPath: f.oldPath } : {}),
			...(oldSrc !== undefined ? { oldSrc } : {}),
			...(newSrc !== undefined ? { newSrc } : {}),
			hunks: f.hunks,
		};
	});
	return new Map(refs.map((r) => [r, resolveRef(r, files)]));
}
