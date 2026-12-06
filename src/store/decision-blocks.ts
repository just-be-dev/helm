/**
 * `::decision` blocks in a markdown artifact (docs/DESIGN.md "Artifacts", Decisions): the parser.
 *
 * A block is a Comark block component at the start of a line, outside code fences:
 *
 * ````md
 * ::decision{#booking-link}
 * Which booking link model for v1?
 *
 * ```yaml [props]
 * type: choose
 * options:
 *   - key: a
 *     label: One reusable link per show
 *     why: What was asked for.
 *     recommended: true
 *   - key: b
 *     label: One link per invited guest
 * ```
 * ::
 * ````
 *
 * The text before the props block is the question. The props are a small subset of YAML, parsed
 * here by hand (helmd takes no YAML dependency): top-level `key: value` pairs, one `options` list
 * of flat maps (`- key: …` then more keys indented under it), scalars plain, `"double"` or
 * `'single'` quoted, `true`/`false`, a flow list `[a, b]` or a block list (`- a`) for `settled`,
 * `|` and `>` block scalars, and `#` comments. Anything else is an error naming its line, so a
 * publish fails and the agent fixes the block at once. Fence lines inside code blocks are ignored:
 * a document that shows an example block is not live.
 */

import {
	DECISION_LIMITS,
	DECISION_TYPES,
	type DecisionBlock,
	type DecisionOption,
	type DecisionType,
} from "../protocol/artifacts.ts";

export interface DecisionParse {
	blocks: DecisionBlock[];
	/** "line 12: …", in document order; a publish with any fails. */
	errors: string[];
}

const OPEN = /^::decision(?:\{([^}]*)\})?\s*$/;
const CLOSE = /^::\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PROPS_INFO = /^yaml\s+\[props\]\s*$/i;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A `|` or `>` block scalar header, with an optional chomping sign and `# comment` (as YAML allows). */
const BLOCK_SCALAR = /^[|>][+-]?(?:\s+#.*)?$/;

/** A fence opened at a line: its marker character and length (closed by at least as many). */
interface Fence {
	char: string;
	len: number;
}

function fenceOf(line: string): { fence: Fence; info: string } | undefined {
	const m = FENCE.exec(line);
	if (!m) return undefined;
	const marks = m[1] as string;
	const info = (m[2] ?? "").trim();
	// A backtick fence's info string may not hold a backtick (CommonMark).
	if (marks[0] === "`" && info.includes("`")) return undefined;
	return { fence: { char: marks[0] as string, len: marks.length }, info };
}

function closes(line: string, fence: Fence): boolean {
	const m = FENCE.exec(line);
	if (!m) return false;
	const marks = m[1] as string;
	return marks[0] === fence.char && marks.length >= fence.len && (m[2] ?? "").trim() === "";
}

/** Parse every `::decision` block of a markdown text. */
export function parseDecisionBlocks(text: string): DecisionParse {
	const lines = text.split("\n");
	// Byte offset of each line's start.
	const starts: number[] = [];
	let at = 0;
	for (const line of lines) {
		starts.push(at);
		at += Buffer.byteLength(line, "utf8") + 1;
	}
	const total = Buffer.byteLength(text, "utf8");
	const blocks: DecisionBlock[] = [];
	const errors: string[] = [];
	const ids = new Map<string, number>();
	let fence: Fence | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = (lines[i] as string).replace(/\r$/, "");
		if (fence) {
			if (closes(line, fence)) fence = undefined;
			continue;
		}
		const f = fenceOf(line);
		if (f) {
			fence = f.fence;
			continue;
		}
		const open = OPEN.exec(line);
		if (!open) {
			if (/^::decision\b/.test(line)) errors.push(`line ${i + 1}: write a decision block as ::decision{#id}`);
			continue;
		}
		const parsed = parseBlock(lines, i, open[1]);
		errors.push(...parsed.errors);
		const end =
			parsed.closeLine === undefined
				? total
				: Math.min(total, (starts[parsed.closeLine] as number) + lineBytes(lines, parsed.closeLine));
		if (parsed.block) {
			const first = ids.get(parsed.block.id);
			if (first !== undefined) {
				errors.push(`line ${i + 1}: decision id "${parsed.block.id}" is already used on line ${first}`);
			} else {
				ids.set(parsed.block.id, i + 1);
				blocks.push({ ...parsed.block, start: starts[i] as number, end, line: i + 1 });
			}
		}
		if (parsed.closeLine === undefined) break;
		i = parsed.closeLine;
	}
	if (blocks.length > DECISION_LIMITS.maxBlocks)
		errors.push(`the document has ${blocks.length} decision blocks; at most ${DECISION_LIMITS.maxBlocks}`);
	return { blocks, errors };
}

/** Bytes of line `n` with its newline (none for the last line). */
function lineBytes(lines: readonly string[], n: number): number {
	return Buffer.byteLength(lines[n] as string, "utf8") + (n < lines.length - 1 ? 1 : 0);
}

type Parsed = Omit<DecisionBlock, "start" | "end" | "line">;

/** One block from its `::decision` line `at`: up to its closing `::` (undefined: none). */
function parseBlock(
	lines: readonly string[],
	at: number,
	attrs: string | undefined,
): { block?: Parsed; errors: string[]; closeLine?: number } {
	const errors: string[] = [];
	const here = `line ${at + 1}`;
	const id = parseAttrs(attrs ?? "", here, errors);
	const question: string[] = [];
	let props: { from: number; lines: string[] } | undefined;
	let after = false;
	let fence: Fence | undefined;
	let closeLine: number | undefined;
	for (let i = at + 1; i < lines.length; i++) {
		const line = (lines[i] as string).replace(/\r$/, "");
		if (fence) {
			if (closes(line, fence)) fence = undefined;
			question.push(line);
			continue;
		}
		if (CLOSE.test(line)) {
			closeLine = i;
			break;
		}
		if (OPEN.test(line)) {
			errors.push(`line ${i + 1}: a decision block cannot hold another (close the one on ${here} with ::)`);
			closeLine = i - 1;
			break;
		}
		const f = fenceOf(line);
		if (f && PROPS_INFO.test(f.info)) {
			if (props) {
				errors.push(`line ${i + 1}: a decision block has one \`\`\`yaml [props] block`);
			}
			// Read the props up to their closing fence.
			const body: string[] = [];
			let j = i + 1;
			for (; j < lines.length; j++) {
				const l = (lines[j] as string).replace(/\r$/, "");
				if (closes(l, f.fence)) break;
				body.push(l);
			}
			if (j >= lines.length) {
				errors.push(`line ${i + 1}: the props block is not closed`);
				return { errors };
			}
			props ??= { from: i + 2, lines: body };
			after = true;
			i = j;
			continue;
		}
		if (after) {
			if (line.trim() !== "") {
				errors.push(`line ${i + 1}: put the question before the props block; nothing may follow it but ::`);
				after = false;
			}
			continue;
		}
		if (f) fence = f.fence;
		question.push(line);
	}
	if (closeLine === undefined) errors.push(`${here}: the decision block is not closed (end it with a line ::)`);
	const text = question.join("\n").trim();
	if (!text) errors.push(`${here}: the decision block needs a question before its props block`);
	else if (text.length > DECISION_LIMITS.maxQuestionChars)
		errors.push(`${here}: the question is longer than ${DECISION_LIMITS.maxQuestionChars} characters`);
	if (!props) {
		errors.push(`${here}: the decision block needs a \`\`\`yaml [props] block (type, options)`);
		return closeLine === undefined ? { errors } : { errors, closeLine };
	}
	const values = parseYaml(props.lines, props.from, errors);
	const block = values && id !== undefined ? checkProps(id, text, values, here, errors) : undefined;
	const out: { block?: Parsed; errors: string[]; closeLine?: number } = { errors };
	if (block && errors.length === 0) out.block = block;
	if (closeLine !== undefined) out.closeLine = closeLine;
	return out;
}

/** The id of `{#id}` or `{id="id"}`. */
function parseAttrs(attrs: string, here: string, errors: string[]): string | undefined {
	const s = attrs.trim();
	let id: string | undefined;
	const hash = /^#([^\s"'=]+)$/.exec(s);
	const named = /^id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/.exec(s);
	if (hash) id = hash[1];
	else if (named) id = named[1] ?? named[2] ?? named[3];
	if (id === undefined) {
		errors.push(`${here}: a decision block needs an id and nothing else: ::decision{#some-id}`);
		return undefined;
	}
	if (!SLUG.test(id) || id.length > DECISION_LIMITS.maxIdChars) {
		errors.push(
			`${here}: decision id "${id}" may hold only letters, digits, - and _ (at most ${DECISION_LIMITS.maxIdChars})`,
		);
		return undefined;
	}
	return id;
}

// ---------------------------------------------------------------- the YAML subset

type Scalar = string | boolean;
type Value = Scalar | Scalar[] | Array<Record<string, Scalar>>;
/** A value with the line it was on, for errors. */
interface At<T> {
	value: T;
	line: number;
}

interface YamlLine {
	n: number;
	indent: number;
	text: string;
}

function parseYaml(raw: readonly string[], firstLine: number, errors: string[]): Map<string, At<Value>> | undefined {
	const before = errors.length;
	const lines: YamlLine[] = [];
	for (const [i, l] of raw.entries()) {
		const n = firstLine + i;
		if (/\t/.test(/^\s*/.exec(l)?.[0] ?? "")) {
			errors.push(`line ${n}: indent with spaces, not tabs`);
			continue;
		}
		lines.push({ n, indent: l.length - l.trimStart().length, text: l.trim() });
	}
	const out = new Map<string, At<Value>>();
	let i = 0;
	const next = (): YamlLine | undefined => {
		while (i < lines.length && (lines[i]?.text === "" || lines[i]?.text.startsWith("#"))) i++;
		return lines[i];
	};
	for (let l = next(); l; l = next()) {
		if (l.indent !== 0) {
			errors.push(`line ${l.n}: expected a top-level key (no indent) here`);
			i++;
			continue;
		}
		const kv = keyValue(l, errors);
		i++;
		if (!kv) continue;
		if (out.has(kv.key)) errors.push(`line ${l.n}: "${kv.key}" is given twice`);
		if (kv.rest === "" || kv.rest.startsWith("#")) {
			// A block: a list (`- …` lines) under the key.
			const items = blockList(lines, i, l.indent, errors);
			i = items.next;
			out.set(kv.key, { value: items.value, line: l.n });
		} else if (BLOCK_SCALAR.test(kv.rest)) {
			const s = blockScalar(lines, i, l.indent, kv.rest[0] === ">");
			i = s.next;
			out.set(kv.key, { value: s.value, line: l.n });
		} else {
			const v = flowValue(kv.rest, l.n, errors);
			if (v !== undefined) out.set(kv.key, { value: v, line: l.n });
		}
	}
	return errors.length === before ? out : undefined;
}

function keyValue(l: YamlLine, errors: string[]): { key: string; rest: string } | undefined {
	const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(?:\s+(.*)|\s*)$/.exec(l.text);
	if (!m) {
		errors.push(`line ${l.n}: expected "key: value"`);
		return undefined;
	}
	return { key: m[1] as string, rest: (m[2] ?? "").trim() };
}

/** Lines indented deeper than `indent` from `from`, for a `|` or `>` scalar. */
function blockScalar(
	lines: readonly YamlLine[],
	from: number,
	indent: number,
	folded: boolean,
): { value: string; next: number } {
	let i = from;
	const parts: string[] = [];
	// The block's indentation is its first non-empty line's; a literal keeps any deeper indent (YAML).
	let base: number | undefined;
	for (; i < lines.length; i++) {
		const l = lines[i] as YamlLine;
		if (l.text !== "" && l.indent <= indent) break;
		if (l.text !== "") base ??= l.indent;
		parts.push(!folded && l.text !== "" ? " ".repeat(Math.max(0, l.indent - (base ?? l.indent))) + l.text : l.text);
	}
	while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	if (!folded) return { value: parts.join("\n"), next: i };
	// Folded: lines join with spaces, a blank line is a newline.
	const value = parts.reduce(
		(acc, p) => (p === "" ? `${acc}\n` : acc === "" || acc.endsWith("\n") ? acc + p : `${acc} ${p}`),
		"",
	);
	return { value, next: i };
}

/** A `- …` list under a key: of scalars (`- a`) or of flat maps (`- key: a` + indented keys). */
function blockList(
	lines: readonly YamlLine[],
	from: number,
	parent: number,
	errors: string[],
): { value: Scalar[] | Array<Record<string, Scalar>>; next: number } {
	const scalars: Scalar[] = [];
	const maps: Array<Record<string, Scalar>> = [];
	let i = from;
	let itemIndent: number | undefined;
	let map: Record<string, Scalar> | undefined;
	let keyIndent: number | undefined;
	for (; i < lines.length; i++) {
		const l = lines[i] as YamlLine;
		if (l.text === "" || l.text.startsWith("#")) continue;
		if (l.indent <= parent) break;
		if (l.text.startsWith("- ") || l.text === "-") {
			if (itemIndent === undefined) itemIndent = l.indent;
			else if (l.indent !== itemIndent) {
				errors.push(`line ${l.n}: list items must line up`);
				continue;
			}
			const rest = l.text.slice(1).trim();
			const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(?:\s+(.*)|\s*)$/.exec(rest);
			if (kv && !/^["']/.test(rest)) {
				if (scalars.length > 0) errors.push(`line ${l.n}: a list mixes values and maps`);
				map = {};
				maps.push(map);
				keyIndent = l.indent + (l.text.length - rest.length);
				setKey(map, kv[1] as string, (kv[2] ?? "").trim(), lines, i, keyIndent, errors, (n) => {
					i = n - 1;
				});
			} else {
				if (maps.length > 0) errors.push(`line ${l.n}: a list mixes values and maps`);
				map = undefined;
				if (!rest) {
					errors.push(`line ${l.n}: empty list item`);
					continue;
				}
				const v = flowValue(rest, l.n, errors);
				if (typeof v === "string" || typeof v === "boolean") scalars.push(v);
				else if (v !== undefined) errors.push(`line ${l.n}: a list item holds one value`);
			}
			continue;
		}
		if (map && keyIndent !== undefined && l.indent === keyIndent) {
			const kv = keyValue(l, errors);
			if (kv)
				setKey(map, kv.key, kv.rest, lines, i, keyIndent, errors, (n) => {
					i = n - 1;
				});
			continue;
		}
		errors.push(
			map
				? `line ${l.n}: line the option's keys up under the first one (no deeper nesting)`
				: `line ${l.n}: expected a list item ("- …")`,
		);
	}
	return { value: maps.length > 0 ? maps : scalars, next: i };
}

/** Set one key of a list item's map (a scalar, or a `|`/`>` block, then `jump` past it). */
function setKey(
	map: Record<string, Scalar>,
	key: string,
	rest: string,
	lines: readonly YamlLine[],
	at: number,
	keyIndent: number,
	errors: string[],
	jump: (next: number) => void,
): void {
	const n = (lines[at] as YamlLine).n;
	if (key in map) errors.push(`line ${n}: "${key}" is given twice`);
	if (BLOCK_SCALAR.test(rest)) {
		const s = blockScalar(lines, at + 1, keyIndent, rest[0] === ">");
		map[key] = s.value;
		jump(s.next);
		return;
	}
	if (rest === "" || rest.startsWith("#")) {
		errors.push(`line ${n}: "${key}" needs a value on the same line (or | / > for a long one)`);
		return;
	}
	const v = flowValue(rest, n, errors);
	if (typeof v === "string" || typeof v === "boolean") map[key] = v;
	else if (v !== undefined) errors.push(`line ${n}: "${key}" holds one value, not a list`);
}

/** A value on one line: a quoted or plain scalar, `true`/`false`, or a flow list `[a, b]`. */
function flowValue(src: string, n: number, errors: string[]): Scalar | Scalar[] | undefined {
	const s = src.trim();
	if (s.startsWith("[")) {
		const close = flowEnd(s);
		if (close < 0 || stripComment(s.slice(close + 1)) !== "") {
			errors.push(`line ${n}: a list [a, b] must end with ] on the same line`);
			return undefined;
		}
		const inner = s.slice(1, close).trim();
		if (!inner) return [];
		const items: Scalar[] = [];
		for (const part of splitFlow(inner)) {
			const v = scalar(part.trim(), n, errors, true);
			if (v === undefined) return undefined;
			items.push(v);
		}
		return items;
	}
	if (s.startsWith("{")) {
		errors.push(`line ${n}: {…} maps are not supported here; write the keys on their own lines`);
		return undefined;
	}
	return scalar(s, n, errors, false);
}

/** The index of the `]` that closes the flow list `s` opens (outside quotes), or -1. */
function flowEnd(s: string): number {
	let quote: string | undefined;
	for (let i = 1; i < s.length; i++) {
		const c = s[i] as string;
		if (quote) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) quote = undefined;
		} else if (c === '"' || c === "'") quote = c;
		else if (c === "]") return i;
	}
	return -1;
}

/** Split a flow list's inside at commas outside quotes. */
function splitFlow(s: string): string[] {
	const parts: string[] = [];
	let cur = "";
	let quote: string | undefined;
	for (let i = 0; i < s.length; i++) {
		const c = s[i] as string;
		if (quote) {
			cur += c;
			if (c === "\\" && quote === '"') cur += s[++i] ?? "";
			else if (c === quote) quote = undefined;
		} else if (c === '"' || c === "'") {
			quote = c;
			cur += c;
		} else if (c === ",") {
			parts.push(cur);
			cur = "";
		} else cur += c;
	}
	parts.push(cur);
	return parts;
}

function stripComment(s: string): string {
	const at = s.search(/(^|\s)#/);
	return (at < 0 ? s : s.slice(0, at)).trim();
}

function scalar(src: string, n: number, errors: string[], inFlow: boolean): Scalar | undefined {
	if (src.startsWith('"')) {
		let out = "";
		let i = 1;
		for (; i < src.length; i++) {
			const c = src[i] as string;
			if (c === "\\") {
				const e = src[++i];
				const map: Record<string, string> = { n: "\n", t: "\t", '"': '"', "\\": "\\", "/": "/" };
				if (e === undefined || !(e in map)) {
					errors.push(`line ${n}: unsupported escape \\${e ?? ""} in a "quoted" value`);
					return undefined;
				}
				out += map[e];
			} else if (c === '"') break;
			else out += c;
		}
		if (i >= src.length) {
			errors.push(`line ${n}: the "quoted" value is not closed on its line`);
			return undefined;
		}
		if (stripComment(src.slice(i + 1)) !== "") {
			errors.push(`line ${n}: text after a "quoted" value`);
			return undefined;
		}
		return out;
	}
	if (src.startsWith("'")) {
		let out = "";
		let i = 1;
		for (; i < src.length; i++) {
			const c = src[i] as string;
			if (c === "'") {
				if (src[i + 1] === "'") {
					out += "'";
					i++;
				} else break;
			} else out += c;
		}
		if (i >= src.length) {
			errors.push(`line ${n}: the 'quoted' value is not closed on its line`);
			return undefined;
		}
		if (stripComment(src.slice(i + 1)) !== "") {
			errors.push(`line ${n}: text after a 'quoted' value`);
			return undefined;
		}
		return out;
	}
	const plain = stripComment(src);
	if (/^[&*!%@`]/.test(plain) || (!inFlow && /^[\]}]/.test(plain))) {
		errors.push(`line ${n}: quote a value that starts with ${plain[0]}`);
		return undefined;
	}
	if (/:\s/.test(plain) || plain.endsWith(":")) {
		errors.push(`line ${n}: quote a value that holds ": " ("…")`);
		return undefined;
	}
	if (plain === "true") return true;
	if (plain === "false") return false;
	return plain;
}

// ---------------------------------------------------------------- the props

const KEYS = new Set(["type", "options", "default", "settled", "optional"]);
const OPTION_KEYS = new Set(["key", "label", "why", "recommended"]);

function checkProps(
	id: string,
	question: string,
	values: Map<string, At<Value>>,
	here: string,
	errors: string[],
): Parsed | undefined {
	const before = errors.length;
	for (const [k, v] of values)
		if (!KEYS.has(k)) errors.push(`line ${v.line}: unknown prop "${k}" (props: ${[...KEYS].join(", ")})`);
	const typeAt = values.get("type");
	let type: DecisionType = "choose";
	if (typeAt) {
		if (typeof typeAt.value !== "string" || !(DECISION_TYPES as readonly string[]).includes(typeAt.value)) {
			errors.push(`line ${typeAt.line}: type must be one of ${DECISION_TYPES.join(", ")}`);
			return undefined;
		}
		type = typeAt.value as DecisionType;
	}
	const options: DecisionOption[] = [];
	const optionsAt = values.get("options");
	if (type === "text") {
		if (optionsAt) errors.push(`line ${optionsAt.line}: a text decision has no options (use type: choose)`);
	} else if (!optionsAt) {
		errors.push(`${here}: a ${type} decision needs options`);
	} else if (!Array.isArray(optionsAt.value) || optionsAt.value.some((o) => typeof o !== "object")) {
		errors.push(`line ${optionsAt.line}: options is a list of "- key: …" maps with a label`);
	} else {
		const list = optionsAt.value as Array<Record<string, Scalar>>;
		if (list.length === 0) errors.push(`line ${optionsAt.line}: options is empty`);
		if (list.length > DECISION_LIMITS.maxOptions)
			errors.push(`line ${optionsAt.line}: at most ${DECISION_LIMITS.maxOptions} options`);
		const keys = new Set<string>();
		for (const [n, o] of list.entries()) {
			const where = `line ${optionsAt.line}: option ${n + 1}`;
			for (const k of Object.keys(o))
				if (!OPTION_KEYS.has(k)) errors.push(`${where}: unknown key "${k}" (keys: ${[...OPTION_KEYS].join(", ")})`);
			const key = typeof o.key === "string" ? o.key : typeof o.key === "boolean" ? String(o.key) : "";
			if (!key || !SLUG.test(key) || key.length > DECISION_LIMITS.maxIdChars) {
				errors.push(`${where}: key must be a short slug (letters, digits, - and _)`);
				continue;
			}
			if (keys.has(key)) errors.push(`${where}: key "${key}" is used twice`);
			keys.add(key);
			if (typeof o.label !== "string" || !o.label.trim()) errors.push(`${where} (${key}): label is required`);
			const option: DecisionOption = {
				key,
				label: String(o.label ?? "")
					.trim()
					.slice(0, DECISION_LIMITS.maxLabelChars),
			};
			if (o.why !== undefined) {
				if (typeof o.why !== "string") errors.push(`${where} (${key}): why is text`);
				else if (o.why.trim()) option.why = o.why.trim().slice(0, DECISION_LIMITS.maxWhyChars);
			}
			if (o.recommended !== undefined) {
				if (typeof o.recommended !== "boolean") errors.push(`${where} (${key}): recommended is true or false`);
				else if (o.recommended) option.recommended = true;
			}
			options.push(option);
		}
		if (type === "choose" && options.filter((o) => o.recommended).length > 1)
			errors.push(`line ${optionsAt.line}: a choose decision recommends at most one option`);
	}
	const block: Parsed = { id, question, type, options };
	const def = values.get("default");
	if (def) {
		if (type !== "text") errors.push(`line ${def.line}: default is for text decisions only`);
		else if (typeof def.value !== "string") errors.push(`line ${def.line}: default is text`);
		else if (def.value.trim()) block.default = def.value.trim().slice(0, DECISION_LIMITS.maxTextChars);
	}
	const optional = values.get("optional");
	if (optional) {
		if (typeof optional.value !== "boolean") errors.push(`line ${optional.line}: optional is true or false`);
		else if (optional.value) block.optional = true;
	}
	const settled = values.get("settled");
	if (settled) {
		const v = settled.value;
		const list = Array.isArray(v) ? v : [v];
		if (list.some((x) => typeof x !== "string")) {
			errors.push(`line ${settled.line}: settled is an option key, a list of them, or (text) the answer`);
		} else {
			const keys = (list as string[]).map((s) => s.trim()).filter(Boolean);
			if (type === "text") {
				if (keys.length !== 1) errors.push(`line ${settled.line}: a text decision settles with one answer`);
			} else {
				if (type === "choose" && keys.length !== 1)
					errors.push(`line ${settled.line}: a choose decision settles with one option key`);
				if (type === "multi" && keys.length === 0)
					errors.push(`line ${settled.line}: settled names at least one option key`);
				for (const k of keys)
					if (!options.some((o) => o.key === k))
						errors.push(`line ${settled.line}: settled names "${k}", which is not an option key`);
			}
			block.settled = keys;
		}
	}
	return errors.length === before ? block : undefined;
}
