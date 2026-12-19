/**
 * The call graph of a review's diff: the TypeScript and Rust functions the branch adds, changes
 * or removes, the calls among them, and their direct callers and callees (one hop) in the rest
 * of the repo at the branch head.
 *
 * A light parser, no tree-sitter: strings, comments and regex literals are blanked out, function
 * definitions are found by their first line and their body by brace matching. Calls are resolved
 * by name and only when the name points at exactly one function (a `Type::`/`self.` qualifier
 * narrows it); an ambiguous call draws no edge, so the graph may miss calls but should not
 * invent them. Test files and generated files are left out.
 */

import type { MechanicalKind, ReviewCallGraph, ReviewCallNode, ReviewCallStatus } from "../../protocol/review.ts";
import type { BranchDiff, DiffHunk } from "./diff.ts";
import { readBlobHeads, runGit } from "./git.ts";

export type Lang = "ts" | "rust";

/** Nodes shown at most; the rest are counted in `more`. */
export const CALL_GRAPH_MAX_NODES = 25;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_CHANGED_FILES = 200;
const MAX_OTHER_FILES = 80;
const MAX_GREP_NAMES = 200;

export function languageOf(path: string): Lang | undefined {
	if (/\.(?:[cm]?ts|tsx)$/.test(path) && !path.endsWith(".d.ts")) return "ts";
	if (path.endsWith(".rs")) return "rust";
	return undefined;
}

/** Tests and generated sources: their functions would crowd out the change. */
export function skippedPath(path: string): boolean {
	return (
		/(^|\/)(test|tests|__tests__|fixtures)\//.test(path) ||
		/[._-](test|spec|live)\.[cm]?tsx?$/.test(path) ||
		/(^|[/_])tests?\.rs$/.test(path) ||
		/(_gen\.rs|\.gen\.ts)$/.test(path)
	);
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
	return -1;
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

// ------------------------------------------------------------------ calls

const CALL = /(?:([A-Za-z_$][\w$]*)\s*(?:::|\.)\s*)?([A-Za-z_$][\w$]*)\s*(?:::<[^>()]*>\s*)?\(/g;

/** Method names too common to resolve from `x.name(` alone. */
const COMMON = new Set(
	"get set map filter push pop len iter new from into clone has add delete find join split trim then catch keys values entries insert remove contains unwrap expect ok err send write read close open start stop run build parse format next last first sort slice emit on off apply call bind update load save list show hide child children key text value to_string as_str fmt default eq cmp hash drop is_empty is_some is_none push_str extend reduce some every includes replace test exec resolve reject log error warn info debug"
		.split(" ")
		.filter(Boolean),
);

interface Call {
	qualifier?: string;
	name: string;
}

export function callsIn(file: ParsedFile, def: FnDef): Call[] {
	const body = file.text.slice(def.bodyFrom, def.bodyTo);
	const out: Call[] = [];
	for (const m of body.matchAll(CALL)) {
		const name = m[2];
		if (!name || KEYWORDS.has(name)) continue;
		const before = body.slice(Math.max(0, (m.index ?? 0) - 9), m.index ?? 0);
		if (/\b(fn|function|new)\s+$/.test(before) && !m[1]) continue;
		// `f().name(`, `x[0].name(`: a method call on something unnamed.
		const qualifier = m[1] ?? (/(\.|::)\s*$/.test(before) ? "_" : undefined);
		out.push(qualifier ? { qualifier, name } : { name });
	}
	return out;
}

// ------------------------------------------------------------------ the graph

export interface ChangedSource {
	path: string;
	oldPath?: string;
	oldSrc?: string;
	newSrc?: string;
	/** The file's hunks that are not mechanical. */
	hunks: DiffHunk[];
}

export interface OtherSource {
	path: string;
	src: string;
}

interface Fn {
	file: ParsedFile;
	def: FnDef;
	status: ReviewCallStatus;
	hunkId?: string;
	order: number;
}

function changedLines(hunks: DiffHunk[]): { old: Set<number>; new: Set<number> } {
	const old = new Set<number>();
	const neu = new Set<number>();
	for (const h of hunks) {
		let o = h.oldStart;
		let n = h.newStart;
		for (const l of h.lines) {
			if (l.kind === "-") old.add(o++);
			else if (l.kind === "+") neu.add(n++);
			else {
				o++;
				n++;
			}
		}
	}
	return { old, new: neu };
}

function touches(lines: Set<number>, def: FnDef): boolean {
	for (let i = def.start; i <= def.end; i++) if (lines.has(i)) return true;
	return false;
}

function hunkFor(hunks: DiffHunk[], def: FnDef, side: "old" | "new"): string | undefined {
	return hunks.find((h) => {
		const s = side === "old" ? h.oldStart : h.newStart;
		const n = side === "old" ? h.oldLines : h.newLines;
		return n > 0 && s <= def.end && s + n - 1 >= def.start;
	})?.id;
}

function stem(path: string): string {
	const parts = path.replace(/\.[^./]+$/, "").split("/");
	const last = parts.at(-1) ?? "";
	return last === "mod" || last === "index" ? (parts.at(-2) ?? last) : last;
}

/** Every function of the changed sources, with its status (`context` when untouched). */
function changedFunctions(changed: ChangedSource[]): Fn[] {
	const fns: Fn[] = [];
	let order = 0;
	for (const c of changed) {
		const lang = languageOf(c.path);
		if (!lang) continue;
		const lines = changedLines(c.hunks);
		const oldFile = c.oldSrc !== undefined ? parseFile(c.oldPath ?? c.path, c.oldSrc, lang) : undefined;
		const newFile = c.newSrc !== undefined ? parseFile(c.path, c.newSrc, lang) : undefined;
		const oldByKey = new Map(oldFile?.defs.map((d) => [d.key, d]));
		const newKeys = new Set(newFile?.defs.map((d) => d.key));
		if (newFile) {
			for (const def of newFile.defs) {
				const before = oldByKey.get(def.key);
				const status: ReviewCallStatus = !before
					? "added"
					: touches(lines.new, def) || touches(lines.old, before)
						? "changed"
						: "context";
				const hunkId =
					status === "context"
						? undefined
						: (hunkFor(c.hunks, def, "new") ?? (before && hunkFor(c.hunks, before, "old")));
				fns.push({ file: newFile, def, status, ...(hunkId ? { hunkId } : {}), order: order++ });
			}
		}
		if (oldFile) {
			for (const def of oldFile.defs) {
				if (newKeys.has(def.key)) continue;
				const hunkId = hunkFor(c.hunks, def, "old");
				fns.push({
					file: { ...oldFile, path: c.path },
					def,
					status: "removed",
					...(hunkId ? { hunkId } : {}),
					order: order++,
				});
			}
		}
	}
	return fns;
}

/** The call graph of changed sources against the other sources (pure; see `computeCallGraph`). */
export function callGraphFrom(changed: ChangedSource[], others: OtherSource[]): ReviewCallGraph | undefined {
	const fns = changedFunctions(changed);
	if (!fns.some((f) => f.status !== "context")) return undefined;
	let order = fns.length;
	for (const o of others) {
		const lang = languageOf(o.path);
		if (!lang) continue;
		const file = parseFile(o.path, o.src, lang);
		for (const def of file.defs) fns.push({ file, def, status: "context", order: order++ });
	}

	const byBare = new Map<string, Fn[]>();
	for (const f of fns) {
		const list = byBare.get(f.def.bare);
		if (list) list.push(f);
		else byBare.set(f.def.bare, [f]);
	}
	const resolve = (caller: Fn, call: Call): Fn | undefined => {
		let cands = (byBare.get(call.name) ?? []).filter((f) => f.file.lang === caller.file.lang);
		const q = call.qualifier;
		if (q === "self" || q === "Self" || q === "this") {
			cands = cands.filter((f) => f.def.container !== undefined && f.def.container === caller.def.container);
		} else if (q && /^[A-Z]/.test(q)) {
			cands = cands.filter((f) => f.def.container === q);
		} else if (q) {
			// A method on an unknown receiver: only multi-word names, which library methods rarely share.
			if (COMMON.has(call.name) || !/[a-z0-9]_[a-z]|[a-z0-9][A-Z]/.test(call.name)) return undefined;
			cands = cands.filter((f) => f.def.container !== undefined || (f.file.lang === "rust" && stem(f.file.path) === q));
		} else {
			cands = cands.filter((f) => f.def.container === undefined);
		}
		if (cands.length > 1) cands = cands.filter((f) => f.file.path === caller.file.path);
		// One definition, or the same function before and after (removed + added never share a key).
		return cands.length === 1 ? cands[0] : undefined;
	};

	const isChange = (f: Fn) => f.status !== "context";
	const edges = new Map<string, [Fn, Fn]>();
	for (const caller of fns) {
		for (const call of callsIn(caller.file, caller.def)) {
			const callee = resolve(caller, call);
			if (!callee || callee === caller) continue;
			if (!isChange(caller) && !isChange(callee)) continue;
			edges.set(`${caller.order}>${callee.order}`, [caller, callee]);
		}
	}

	// Nodes: every change, then the context functions with the most edges, capped.
	const degree = new Map<Fn, number>();
	for (const [a, b] of edges.values()) {
		degree.set(a, (degree.get(a) ?? 0) + 1);
		degree.set(b, (degree.get(b) ?? 0) + 1);
	}
	const changes = fns.filter(isChange);
	const context = [...degree.keys()]
		.filter((f) => !isChange(f))
		.sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0));
	const all = [...changes, ...context];
	const shown = all.slice(0, CALL_GRAPH_MAX_NODES).sort((a, b) => a.order - b.order);
	const ids = new Map<Fn, string>(shown.map((f, i) => [f, `n${i}`]));
	const nodes: ReviewCallNode[] = shown.map((f) => ({
		id: ids.get(f) ?? "",
		name: f.def.name,
		path: f.file.path,
		status: f.status,
		...(f.hunkId ? { hunkId: f.hunkId } : {}),
		line: f.def.start,
		endLine: f.def.end,
	}));
	const out: ReviewCallGraph["edges"] = [];
	for (const [a, b] of edges.values()) {
		const from = ids.get(a);
		const to = ids.get(b);
		if (from && to) out.push({ from, to });
	}
	return { nodes, edges: out, more: all.length - shown.length };
}

/** The call graph of a branch diff (reads blobs and greps at the diff's base and head). */
export async function computeCallGraph(
	repo: string,
	diff: BranchDiff,
	kinds: Map<string, MechanicalKind>,
): Promise<ReviewCallGraph | undefined> {
	const files = diff.files.filter((f) => !f.binary && languageOf(f.path) && !skippedPath(f.path));
	if (files.length === 0 || files.length > MAX_CHANGED_FILES) return undefined;
	const specs: string[] = [];
	for (const f of files) {
		if (f.status !== "added") specs.push(`${diff.base}:${f.oldPath ?? f.path}`);
		if (f.status !== "deleted") specs.push(`${diff.head}:${f.path}`);
	}
	const blobs = await readBlobHeads(repo, specs, MAX_FILE_BYTES);
	const full = (spec: string) => {
		const s = blobs.get(spec);
		return s !== undefined && Buffer.byteLength(s) < MAX_FILE_BYTES ? s : undefined;
	};
	const changed: ChangedSource[] = files.map((f) => {
		const oldSrc = f.status === "added" ? undefined : full(`${diff.base}:${f.oldPath ?? f.path}`);
		const newSrc = f.status === "deleted" ? undefined : full(`${diff.head}:${f.path}`);
		return {
			path: f.path,
			...(f.oldPath ? { oldPath: f.oldPath } : {}),
			...(oldSrc !== undefined ? { oldSrc } : {}),
			...(newSrc !== undefined ? { newSrc } : {}),
			hunks: f.hunks.filter((h) => !kinds.has(h.id)),
		};
	});
	// One hop out: files at head that mention a changed function's name (callers) or define a
	// function the changed code calls (callees).
	const touched = changedFunctions(changed).filter((f) => f.status !== "context");
	if (touched.length === 0) return undefined;
	const changedNames = new Set<string>();
	const calledNames = new Set<string>();
	for (const f of touched) {
		if (f.status !== "removed") changedNames.add(f.def.bare);
		for (const call of callsIn(f.file, f.def)) calledNames.add(call.name);
	}
	const usable = (n: string) => n.length >= 4 && !COMMON.has(n) && !KEYWORDS.has(n);
	const callers = [...changedNames].filter(usable).slice(0, MAX_GREP_NAMES);
	const callees = [...calledNames].filter(usable).slice(0, MAX_GREP_NAMES);
	const paths = ["--", "*.ts", "*.tsx", "*.mts", "*.cts", "*.rs"];
	const grep = async (args: string[]) => {
		try {
			return (await runGit(repo, ["grep", "-l", "-I", ...args, diff.head, ...paths]))
				.split("\n")
				.map((l) => l.replace(`${diff.head}:`, ""))
				.filter(Boolean);
		} catch {
			return []; // exit 1: no match
		}
	};
	const [a, b] = await Promise.all([
		callers.length > 0 ? grep(["-w", "-F", ...callers.flatMap((n) => ["-e", n])]) : Promise.resolve([]),
		callees.length > 0 ? grep(["-E", "-e", `\\b(fn|function)\\s+(${callees.join("|")})\\b`]) : Promise.resolve([]),
	]);
	const changedPaths = new Set(files.map((f) => f.path));
	const otherPaths = [...new Set([...a, ...b])]
		.filter((p) => !changedPaths.has(p) && !skippedPath(p) && languageOf(p))
		.slice(0, MAX_OTHER_FILES);
	const otherBlobs = await readBlobHeads(
		repo,
		otherPaths.map((p) => `${diff.head}:${p}`),
		MAX_FILE_BYTES,
	);
	const others: OtherSource[] = otherPaths.flatMap((p) => {
		const src = otherBlobs.get(`${diff.head}:${p}`);
		return src !== undefined && Buffer.byteLength(src) < MAX_FILE_BYTES ? [{ path: p, src }] : [];
	});
	return callGraphFrom(changed, others);
}
