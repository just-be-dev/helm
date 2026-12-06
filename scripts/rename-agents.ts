/**
 * The codemod for the captains → agents and crew → threads rename (docs/design/agents-rename.md).
 *
 *   node scripts/rename-agents.ts check [paths…]    clash report: renamed identifiers whose new name already exists
 *   node scripts/rename-agents.ts strings [paths…]  every string literal and regex it would change (or must leave), for review
 *   node scripts/rename-agents.ts apply [paths…]    rewrite the files and `git mv` paths that carry the old words
 *
 * Paths default to the stage 2 set (`DEFAULT_PATHS`). It works on tokens, never on raw text:
 * - code identifiers: `captain`→`agent`, `crew`→`thread` (case-preserving, camel/snake/kebab aware,
 *   `crewThread`→`thread`), unless listed in `KEEP` or mapped by hand in `OVERRIDES`;
 * - string literals without spaces (wire names, keys, ids, paths: `"captain.list"`, `"captainId"`,
 *   `` `${id}-captain` ``, `"./captain-names.ts"`) the same way, except the tool names in `DENY`;
 * - prose (strings with spaces, comments): only compound identifiers (`captainId`, `HELM_CAPTAIN_ID`)
 *   and method names (`captain.create`); comments also get the bare word captain→agent (with "a"→"an").
 *   Bare "crew" in prose is left to the docs stage, where a human picks "thread" or "work thread".
 * - regex literals are never changed, only listed by `strings`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";

/** Stage 2: code, tests, scripts and the app's Rust (the generated files are regenerated, not edited). */
export const DEFAULT_PATHS = ["src", "test", "scripts", "app/src", "browser/src", "bin", "mise.toml"];

/** Files the codemod never edits: generated output, the rename's own compatibility code, prose. */
const SKIP = [
	/(^|\/)protocol_gen\.rs$/,
	/^docs\//,
	/\.md$/,
	/^scripts\/rename-agents\.ts$/,
	/^src\/store\/migrate-agents\.ts$/,
	/^src\/protocol\/legacy\.ts$/,
	/^test\/store\/migrate-agents\.test\.ts$/,
	/^test\/protocol\/legacy\.test\.ts$/,
	/^test\/fixtures\/legacy-home\//,
	/^test\/fixtures\/protocol-v1\//,
	/^test\/rename\//,
];

/** Model-facing tool names: renamed with the prompts (stage 3), so left alone in strings and prose. */
export const DENY = [
	"captain_list",
	"captain_digest",
	"ask_captain",
	"helm_captain_create",
	"helm_captain_update",
	"helm_captain_archive",
	"crew_start",
	"crew_send",
	"crew_read",
	"crew_list",
	"crew_stop",
	"crew_archive",
	// prompt section tags (`<helm_captain>`, `<crew_rules>`…): renamed with the prompts
	"helm_captain",
	"captain_rules",
	"helm_crew",
	"crew_rules",
	"crew_task",
	// work-log kinds (append-only `work/log.jsonl`, also shown to the summarizer): kept with the tool names
	"crew_report",
	"crew_end",
];

/**
 * Names decided by hand, in code and in space-free strings alike (config keys, schema fields).
 * Counts read better plural: "max threads per agent". `crewThread`-style names would collide
 * with the existing `thread` everywhere, so they become "work thread" (the user's wording).
 */
export const OVERRIDES: Record<string, string> = {
	maxCrew: "maxThreads",
	maxCrewPerCaptain: "maxThreadsPerAgent",
	defaultMaxCrew: "defaultMaxThreads",
	max_crew: "max_threads",
	crewThread: "workThread",
	crewThreads: "workThreads",
	crew_threads: "work_threads",
	is_crew_thread: "is_work_thread",
	captainWithCrew: "agentWithThreads",
	crewMd: "threadsMd",
	"CREW.md": "THREADS.md",
};

/**
 * Code identifiers only (the clash check's findings): a local `crew` sits next to `thread`
 * variables in ~35 files, so in code it becomes `workThread`. The string `"crew"` (the role)
 * still becomes `"thread"`.
 */
export const IDENT_OVERRIDES: Record<string, string> = {
	crew: "workThread",
	crews: "workThreads",
	crewId: "workThreadId",
	crewText: "workThreadText",
	crewTexts: "workThreadTexts",
};

/** A code identifier's new name. */
export function mapIdent(w: string): string {
	return (Object.hasOwn(IDENT_OVERRIDES, w) ? IDENT_OVERRIDES[w] : undefined) ?? mapWord(w);
}

/**
 * Code identifiers in context: `IDENT_OVERRIDES` are for variables, so a property name
 * (`x.crew`, `{ crew: … }`, `pub crew: …`) keeps the plain mapping (`thread`, the role name).
 */
function mapCode(text: string): string {
	return text.replace(/[A-Za-z_$][\w$]*/g, (w, at: number) => {
		if (DENY.includes(w)) return w;
		if (!Object.hasOwn(IDENT_OVERRIDES, w)) return mapWord(w);
		const before = text.slice(0, at).trimEnd();
		const after = text.slice(at + w.length);
		const member = /\.$/.test(before) && !/\.\.\.$/.test(before);
		const key = /^\??:(?!:)/.test(after) && (before === "" || /[{,;]$|\bpub$|\breadonly$/.test(before));
		return member || key ? mapWord(w) : mapIdent(w);
	});
}

/** Identifiers that contain the words but are not ours. */
const KEEP = new Set<string>([]);

// ------------------------------------------------------------------ word mapping

function caseLike(sample: string, word: string): string {
	if (sample === sample.toUpperCase()) return word.toUpperCase();
	if (sample[0] === sample[0]?.toUpperCase()) return word[0]?.toUpperCase() + word.slice(1);
	return word;
}

const MERGE = [
	// crewThread → thread: never "threadThread"
	[/(?<![a-z])crew([-_]?)(?=threads?(?![a-z]))/g, ""],
	[/(?<![a-z])crew(?=Threads?(?![a-z]))/g, "§"],
	[/(?<![A-Z])Crew(?=Threads?(?![a-z]))/g, ""],
	[/(?<![A-Za-z])CREW_(?=THREADS?(?![A-Z]))/g, ""],
] as const;

const WORDS = [
	/(?<![a-z])(captain|crew)(s?)(?![a-z])/g,
	/(?<![A-Z])(Captain|Crew)(s?)(?![a-z])/g,
	/(?<![A-Za-z])(CAPTAIN|CREW)(S?)(?![A-Z])/g,
];

/** The renamed form of one identifier or one space-free token (`board-captain`, `captain.list`). */
export function mapWord(w: string): string {
	const over = Object.hasOwn(OVERRIDES, w) ? OVERRIDES[w] : undefined;
	if (over !== undefined) return over;
	if (KEEP.has(w) || !/captain|crew/i.test(w)) return w;
	let out = w;
	for (const [re, rep] of MERGE) out = out.replace(re, rep);
	// "§Thread" came from crewThread: lower-case the T
	out = out.replace(/§T/g, "t");
	for (const re of WORDS)
		out = out.replace(re, (_m, base: string, plural: string) => {
			const to = /^captain$/i.test(base) ? "agent" : "thread";
			return caseLike(base, to) + plural;
		});
	return out;
}

const DENY_RE = new RegExp(`(?<![\\w$])(${DENY.join("|")})(?![\\w$])`, "g");

/** A space-free string: rename the whole token, keeping the denied tool names. */
function mapToken(s: string): string {
	if (!/captain|crew/i.test(s)) return s;
	s = s.replace(/\bCREW\.md\b/g, "THREADS.md");
	const parts = s.split(DENY_RE);
	return parts.map((p, i) => (i % 2 === 1 ? p : mapWord(p))).join("");
}

const BARE = /^(captains?|Captains?|CAPTAINS?|crews?|Crews?|CREWS?)$/;

/** Prose: compound identifiers and method names only. */
function mapProse(s: string): string {
	if (!/captain|crew/i.test(s)) return s;
	return s
		.split(DENY_RE)
		.map((p, i) => {
			if (i % 2 === 1) return p;
			return p
				.replace(/[A-Za-z_$][\w$]*/g, (w) => (BARE.test(w) ? w : mapWord(w)))
				.replace(
					/(?<![\w$.-])(captain|crew)\.(?=[a-z])/g,
					(_m, b: string) => `${b === "captain" ? "agent" : "thread"}.`,
				);
		})
		.join("");
}

/** Comments: prose plus the bare word captain (crew is left for a human). */
function mapComment(s: string): string {
	return mapProse(s)
		.replace(/\b(a|A) (captain|Captain)\b/g, (_m, a: string, c: string) => `${a}n ${caseLike(c, "agent")}`)
		.replace(
			/(?<![\w$])(captain|Captain|CAPTAIN)(s?)(?![\w$])/g,
			(_m, c: string, p: string) => caseLike(c, "agent") + p,
		);
}

// ------------------------------------------------------------------ lexer

type Lang = "ts" | "rust" | "json" | "toml" | "shell";
type Seg = { kind: "code" | "string" | "comment" | "regex"; text: string };

const REGEX_PRECEDERS = new Set("(,=:[!&|?{};+-*%<>~^".split(""));
const REGEX_KEYWORDS = new Set([
	"return",
	"typeof",
	"case",
	"in",
	"of",
	"delete",
	"void",
	"throw",
	"new",
	"else",
	"do",
	"yield",
	"await",
]);

/** Splits source into code, string contents, comments and regex literals. Joining the texts gives the source back. */
export function lex(src: string, lang: Lang): Seg[] {
	const segs: Seg[] = [];
	let i = 0;
	let code = "";
	const flush = () => {
		if (code) segs.push({ kind: "code", text: code });
		code = "";
	};
	const push = (kind: Seg["kind"], text: string) => {
		flush();
		segs.push({ kind, text });
	};
	const lastSignificant = (): string => {
		// the code since the last non-code segment, or before it
		let buf = code;
		for (let k = segs.length - 1; k >= 0 && buf.trim() === ""; k--) {
			const s = segs[k];
			if (!s) break;
			if (s.kind === "comment") continue;
			buf = s.kind === "code" ? s.text + buf : "x";
		}
		return buf.trimEnd();
	};
	const readQuoted = (q: string) => {
		// emits the opening quote as code, the contents as a string, the closing quote as code
		code += q;
		i++;
		let body = "";
		while (i < src.length && src[i] !== q && !(src[i] === "\n" && q !== "`" && lang !== "rust")) {
			if (src[i] === "\\") {
				body += src.slice(i, i + 2);
				i += 2;
				continue;
			}
			body += src[i];
			i++;
		}
		push("string", body);
		if (i < src.length && src[i] === q) {
			code += q;
			i++;
		}
	};
	const readTemplate = (depth: number) => {
		// after the opening backtick
		let body = "";
		while (i < src.length) {
			const c = src[i];
			if (c === "\\") {
				body += src.slice(i, i + 2);
				i += 2;
				continue;
			}
			if (c === "`") {
				push("string", body);
				code += "`";
				i++;
				return;
			}
			if (c === "$" && src[i + 1] === "{") {
				push("string", body);
				body = "";
				code += "${";
				i += 2;
				readCode(depth + 1);
				code += "}";
				i++;
				continue;
			}
			body += c;
			i++;
		}
		push("string", body);
	};
	const readCode = (depth: number) => {
		let braces = 0;
		while (i < src.length) {
			const c = src[i] as string;
			const n = src[i + 1];
			if (depth > 0 && c === "}" && braces === 0) return;
			if (c === "{") braces++;
			if (c === "}") braces--;
			if ((lang === "toml" || lang === "shell") && c === "#") {
				const end = src.indexOf("\n", i);
				push("comment", src.slice(i, end < 0 ? src.length : end));
				i = end < 0 ? src.length : end;
				continue;
			}
			if (lang !== "toml" && lang !== "shell" && c === "/" && n === "/") {
				const end = src.indexOf("\n", i);
				push("comment", src.slice(i, end < 0 ? src.length : end));
				i = end < 0 ? src.length : end;
				continue;
			}
			if (lang !== "toml" && lang !== "shell" && c === "/" && n === "*") {
				const end = src.indexOf("*/", i + 2);
				push("comment", src.slice(i, end < 0 ? src.length : end + 2));
				i = end < 0 ? src.length : end + 2;
				continue;
			}
			if (lang === "ts" && c === "/") {
				const prev = lastSignificant();
				const lastChar = prev.slice(-1);
				const lastWord = /([A-Za-z_$][\w$]*)$/.exec(prev)?.[1];
				if (prev === "" || REGEX_PRECEDERS.has(lastChar) || (lastWord && REGEX_KEYWORDS.has(lastWord))) {
					let j = i + 1;
					let cls = false;
					while (j < src.length && src[j] !== "\n") {
						if (src[j] === "\\") {
							j += 2;
							continue;
						}
						if (src[j] === "[") cls = true;
						else if (src[j] === "]") cls = false;
						else if (src[j] === "/" && !cls) break;
						j++;
					}
					j++;
					while (j < src.length && /[a-z]/.test(src[j] as string)) j++;
					push("regex", src.slice(i, j));
					i = j;
					continue;
				}
			}
			if (lang === "rust" && c === "r" && (n === '"' || n === "#") && !/[\w]/.test(src[i - 1] ?? "")) {
				const m = /^r(#*)"/.exec(src.slice(i));
				if (m) {
					const close = `"${m[1]}`;
					const start = i + m[0].length;
					const end = src.indexOf(close, start);
					code += m[0];
					push("string", src.slice(start, end));
					code += close;
					i = end + close.length;
					continue;
				}
			}
			if (lang === "rust" && c === "'") {
				// char literal or lifetime
				const m = /^'(\\.[^']*|[^\\'])'/.exec(src.slice(i));
				if (m) {
					code += m[0];
					i += m[0].length;
					continue;
				}
				code += c;
				i++;
				continue;
			}
			if (c === '"' || ((lang === "ts" || lang === "shell" || lang === "toml") && c === "'")) {
				readQuoted(c);
				continue;
			}
			if (lang === "ts" && c === "`") {
				code += "`";
				i++;
				readTemplate(depth);
				continue;
			}
			code += c;
			i++;
		}
	};
	readCode(0);
	flush();
	return segs;
}

function langOf(path: string): Lang | undefined {
	const ext = extname(path);
	if (ext === ".ts" || ext === ".js" || ext === ".mjs" || ext === ".tsx") return "ts";
	if (ext === ".rs") return "rust";
	if (ext === ".json" || ext === ".jsonl") return "json";
	if (ext === ".toml") return "toml";
	if (ext === ".sh" || path.endsWith("bin/helm")) return "shell";
	return undefined;
}

const RUST_INLINE_ARG = /\{([a-z_][a-z0-9_]*)(:[^}]*)?\}/g;

export function transform(
	src: string,
	lang: Lang,
	onString?: (from: string, to: string, kind: Seg["kind"]) => void,
): string {
	return lex(src, lang)
		.map((s) => {
			if (s.kind === "code") {
				if (lang === "json") return s.text;
				if (lang === "toml" || lang === "shell") return s.text.replace(/[A-Za-z_$][\w$-]*/g, mapToken);
				return mapCode(s.text);
			}
			if (s.kind === "comment") return mapComment(s.text);
			if (s.kind === "regex") {
				if (/captain|crew/i.test(s.text)) onString?.(s.text, s.text, "regex");
				return s.text;
			}
			let out = /\s/.test(s.text) ? mapProse(s.text) : mapToken(s.text);
			if (lang === "rust") out = out.replace(RUST_INLINE_ARG, (_m, id: string, rest = "") => `{${mapWord(id)}${rest}}`);
			if (out !== s.text || /captain|crew/i.test(s.text)) onString?.(s.text, out, "string");
			return out;
		})
		.join("");
}

// ------------------------------------------------------------------ files

function listFiles(paths: string[]): string[] {
	const out = execFileSync("git", ["ls-files", "--", ...paths], { encoding: "utf8" });
	return out
		.split("\n")
		.filter(Boolean)
		.filter((f) => !SKIP.some((re) => re.test(f)) && langOf(f) !== undefined);
}

/** The path a file moves to: each path segment renamed as a token. */
export function mapPath(path: string): string {
	return path
		.split("/")
		.map((seg) => mapToken(seg))
		.join("/");
}

function identifiers(src: string, lang: Lang): Set<string> {
	const ids = new Set<string>();
	for (const s of lex(src, lang)) {
		if (s.kind !== "code") continue;
		for (const m of s.text.matchAll(/[A-Za-z_$][\w$]*/g)) ids.add(m[0]);
	}
	return ids;
}

function check(files: string[]): number {
	// per file: identifiers present before the rename; a clash is a renamed identifier whose
	// new name already exists in the same file, or two old names that become one
	const clashes = new Map<string, Set<string>>();
	const merges = new Map<string, Set<string>>();
	const renamed = new Map<string, string>();
	for (const f of files) {
		const lang = langOf(f) as Lang;
		const ids = identifiers(readFileSync(f, "utf8"), lang);
		for (const id of ids) {
			const to = mapIdent(id);
			if (to === id) continue;
			renamed.set(id, to);
			if (ids.has(to) && mapIdent(to) === to) {
				const key = `${id} → ${to}`;
				const set = clashes.get(key) ?? new Set();
				set.add(f);
				clashes.set(key, set);
			}
		}
	}
	for (const [from, to] of renamed) {
		const set = merges.get(to) ?? new Set();
		set.add(from);
		merges.set(to, set);
	}
	const moved = files.map((f) => [f, mapPath(f)] as const).filter(([a, b]) => a !== b);
	const all = new Set(execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n"));
	let problems = 0;
	console.log(`${renamed.size} identifiers renamed across ${files.length} files\n`);
	console.log("Same-file clashes (old and new name both present before the rename):");
	for (const [k, fs] of [...clashes].sort()) {
		problems++;
		console.log(`  ${k}   ${[...fs].join(", ")}`);
	}
	console.log("\nMerges (several old names become one new name):");
	for (const [to, froms] of [...merges].sort()) {
		if (froms.size < 2) continue;
		const realFroms = [...froms].filter((f) => f.toLowerCase() !== to.toLowerCase() || f !== to);
		console.log(`  ${[...realFroms].join(", ")} → ${to}`);
	}
	console.log("\nPath moves:");
	for (const [a, b] of moved) {
		const clash = all.has(b) ? "   CLASH: target exists" : "";
		if (clash) problems++;
		console.log(`  ${a} → ${b}${clash}`);
	}
	return problems;
}

function apply(files: string[]): void {
	let changed = 0;
	for (const f of files) {
		const src = readFileSync(f, "utf8");
		const out = transform(src, langOf(f) as Lang);
		if (out !== src) {
			writeFileSync(f, out);
			changed++;
		}
	}
	let moved = 0;
	for (const f of files) {
		const to = mapPath(f);
		if (to === f) continue;
		execFileSync("mkdir", ["-p", to.slice(0, to.lastIndexOf("/"))]);
		execFileSync("git", ["mv", f, to]);
		moved++;
	}
	console.log(`rewrote ${changed} files, moved ${moved}`);
}

function strings(files: string[]): void {
	for (const f of files) {
		const lines: string[] = [];
		transform(readFileSync(f, "utf8"), langOf(f) as Lang, (from, to, kind) => {
			const fromS = JSON.stringify(from.length > 100 ? `${from.slice(0, 100)}…` : from);
			if (kind === "regex") lines.push(`  regex (unchanged) ${from}`);
			else if (from === to) lines.push(`  kept ${fromS}`);
			else lines.push(`  ${fromS} → ${JSON.stringify(to.length > 100 ? `${to.slice(0, 100)}…` : to)}`);
		});
		if (lines.length) console.log(`${f}\n${lines.join("\n")}`);
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [cmd, ...rest] = process.argv.slice(2);
	const files = listFiles(rest.length ? rest : DEFAULT_PATHS);
	if (cmd === "check") process.exitCode = check(files) > 0 ? 1 : 0;
	else if (cmd === "apply") apply(files);
	else if (cmd === "strings") strings(files);
	else {
		console.error("usage: node scripts/rename-agents.ts check|strings|apply [paths…]");
		process.exitCode = 2;
	}
}
