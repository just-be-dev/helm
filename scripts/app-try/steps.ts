// The language of `mise run app:try`: one step a line, read here into values, and finding what a step names among the
// elements the app describes. Nothing in this file touches the app (driver.ts does).

/** What a step acts on: an element by its name, or a place in a window. */
export type Target =
	| { kind: "name"; name: string; role?: string; nth?: number; window?: string }
	| { kind: "at"; x: number; y: number; window?: string };

export type WindowState = "shown" | "hidden" | "minimised" | "front";
export type Direction = "up" | "down" | "left" | "right";
type Press = "click" | "double-click" | "right-click" | "hover";

export type Action =
	| { do: Press; target: Target }
	| { do: "type"; text: string }
	| { do: "key"; key: Key }
	| { do: "scroll" | "drag"; target: Target; direction: Direction; by: number }
	| { do: "wait"; ms: number }
	| { do: "minimise" | "restore" | "close"; window: string }
	| { do: "dock" | "background" }
	| { do: "expect"; text: string; there: boolean }
	| { do: "expect-window"; window: string; state: WindowState }
	| { do: "expect-clipboard" | "expect-log" | "expect-cursor"; text: string };

export type Step = Action & { line: number; source: string };
export interface Script {
	/** The app's options, from the `start` line. */
	options: string[];
	steps: Step[];
}
export interface Key {
	code: number;
	chars: string;
	plain: string;
	mods: number;
}

export class ScriptError extends Error {}

/** The app's main window. */
export const MAIN = "Helm";

const MODS: Record<string, number> = { shift: 1 << 17, ctrl: 1 << 18, alt: 1 << 19, cmd: 1 << 20 };
/** Where the letters and digits are on an ANSI keyboard, as macOS numbers its keys. */
const CODES: Record<string, number> = Object.fromEntries(
	[..."asdfghzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.\0\0`"].map((c, i) => [c, i]).filter(([c]) => c !== "\0"),
);
const NAMED: Record<string, [number, string]> = {
	return: [36, "\r"],
	tab: [48, "\t"],
	space: [49, " "],
	backspace: [51, "\x7f"],
	escape: [53, "\x1b"],
	delete: [117, "\uf728"],
	home: [115, "\uf729"],
	end: [119, "\uf72b"],
	pageup: [116, "\uf72c"],
	pagedown: [121, "\uf72d"],
	left: [123, "\uf702"],
	right: [124, "\uf703"],
	down: [125, "\uf701"],
	up: [126, "\uf700"],
};

/** `cmd+shift+f`, `return`, `a`. */
export function parseKey(text: string): Key {
	const parts = text.toLowerCase().split("+");
	const name = parts.pop() ?? "";
	let mods = 0;
	for (const m of parts) {
		const bit = Object.hasOwn(MODS, m) ? MODS[m] : undefined;
		if (bit === undefined) throw new ScriptError(`no modifier ${JSON.stringify(m)}: use cmd, shift, alt, ctrl`);
		mods |= bit;
	}
	const named = Object.hasOwn(NAMED, name) ? NAMED[name] : undefined;
	if (named) {
		// macOS marks the arrows and their neighbours as function keys.
		const fn = named[1] >= "\uf700" ? 1 << 23 : 0;
		return { code: named[0], chars: named[1], plain: named[1], mods: mods | fn };
	}
	const code = Object.hasOwn(CODES, name) ? CODES[name] : undefined;
	if (code === undefined)
		throw new ScriptError(`no key ${JSON.stringify(name)}: a letter, a digit, or ${Object.keys(NAMED).join(", ")}`);
	return { code, chars: mods & MODS.shift! ? name.toUpperCase() : name, plain: name, mods };
}

type Token = { text: string; quoted: boolean };

function tokens(line: string): Token[] {
	const out: Token[] = [];
	let rest = line.trim();
	while (rest && !rest.startsWith("#")) {
		if (rest.startsWith('"')) {
			const m = /^"(?:[^"\\]|\\.)*"(?=\s|$)/.exec(rest);
			if (!m) throw new ScriptError('a " is not closed');
			try {
				out.push({ text: JSON.parse(m[0]) as string, quoted: true });
			} catch {
				throw new ScriptError(`${m[0]} has a \\ that means nothing (\\" \\\\ \\n \\u00fc work)`);
			}
			rest = rest.slice(m[0].length).trim();
		} else {
			const word = /^\S+/.exec(rest)![0];
			out.push({ text: word, quoted: false });
			rest = rest.slice(word.length).trim();
		}
		// `#2` picks a match; a comment has a space after its #.
		if (/^#\d+(\s|$)/.test(rest)) {
			const nth = /^#\d+/.exec(rest)![0];
			out.push({ text: nth, quoted: false });
			rest = rest.slice(nth.length).trim();
		}
	}
	return out;
}

class Reader {
	private i = 0;
	private readonly all: Token[];
	constructor(all: Token[]) {
		this.all = all;
	}
	word(...oneOf: string[]): string | undefined {
		const t = this.all[this.i];
		if (!t || t.quoted || (oneOf.length > 0 && !oneOf.includes(t.text))) return undefined;
		this.i++;
		return t.text;
	}
	text(what: string): string {
		const t = this.all[this.i];
		if (!t?.quoted || !t.text) throw new ScriptError(`${what} is missing: write it in "quotes"`);
		this.i++;
		return t.text;
	}
	quotedNext(): boolean {
		return this.all[this.i]?.quoted ?? false;
	}
	end(): void {
		const t = this.all[this.i];
		if (t) throw new ScriptError(`${JSON.stringify(t.text)} is not expected here`);
	}
}

const ROLES = ["button", "text", "field"];

function target(r: Reader): Target {
	let out: Target;
	const role = r.word(...ROLES);
	if (role || r.quotedNext()) {
		out = { kind: "name", name: r.text("the element's name") };
		if (role) out.role = role;
		const nth = r.word();
		if (nth === "in") return { ...out, window: r.text("the window's title") };
		if (nth) {
			if (!/^#[1-9]\d*$/.test(nth)) throw new ScriptError(`${JSON.stringify(nth)} is not expected here`);
			out.nth = Number(nth.slice(1));
		}
	} else {
		const at = /^(\d+),(\d+)$/.exec(r.word() ?? "");
		if (!at) throw new ScriptError('what to act on is missing: a "name", or a place such as 300,120');
		out = { kind: "at", x: Number(at[1]), y: Number(at[2]) };
	}
	if (r.word("in")) out.window = r.text("the window's title");
	return out;
}

function whole(text: string | undefined, what: string): number {
	if (!text || !/^\d+$/.test(text)) throw new ScriptError(`${what} is missing: a whole number`);
	return Number(text);
}

function action(r: Reader): Action {
	const verb = r.word();
	switch (verb) {
		case "click":
		case "double-click":
		case "right-click":
		case "hover":
			return { do: verb, target: target(r) };
		case "type":
			return { do: verb, text: r.text("the text") };
		case "key":
			return { do: verb, key: parseKey(r.word() ?? "") };
		case "scroll":
		case "drag": {
			const direction = r.word("up", "down", "left", "right") as Direction | undefined;
			if (!direction) throw new ScriptError(`${verb} which way? up, down, left or right, then how many points`);
			const by = whole(r.word(), "how many points");
			return { do: verb, direction, by, target: target(r) };
		}
		case "wait": {
			const ms = whole(r.word(), "how many ms");
			if (ms > 10_000) throw new ScriptError("wait takes at most 10000 ms");
			return { do: verb, ms };
		}
		case "minimise":
		case "restore":
		case "close":
			return { do: verb, window: r.quotedNext() ? r.text("the window's title") : MAIN };
		case "dock":
		case "background":
			return { do: verb };
		case "expect": {
			if (r.word("no")) return { do: "expect", there: false, text: r.text("the text") };
			if (r.word("clipboard")) return { do: "expect-clipboard", text: r.text("the text") };
			if (r.word("log")) return { do: "expect-log", text: r.text("the text") };
			if (r.word("cursor")) {
				const shape = r.word("arrow", "hand", "text");
				if (!shape) throw new ScriptError("expect cursor which? arrow, hand or text");
				return { do: "expect-cursor", text: shape };
			}
			if (!r.word("window")) return { do: "expect", there: true, text: r.text("the text") };
			const window = r.text("the window's title");
			const state = r.word("shown", "hidden", "minimised", "front") as WindowState | undefined;
			if (!state) throw new ScriptError("expect window how? shown, hidden, minimised or front");
			return { do: "expect-window", window, state };
		}
		default:
			throw new ScriptError(`no step ${JSON.stringify(verb ?? "")}`);
	}
}

function start(r: Reader): string[] {
	const out: string[] = [];
	for (let w = r.word(); w; w = r.word()) {
		const m = /^(scene|size|visitors)=(\S+)$/.exec(w);
		if (m) out.push(`--${m[1]}`, m[2]!);
		else if (w === "light") out.push("--light");
		else throw new ScriptError(`start has no option ${JSON.stringify(w)}: scene=… size=WxH visitors=N light`);
	}
	return out;
}

/** Reads a whole script; every wrong line is in the error. */
export function parseScript(text: string): Script {
	const script: Script = { options: [], steps: [] };
	const wrong: string[] = [];
	let began = false;
	for (const [i, source] of text.split(/\r?\n/).entries()) {
		try {
			const all = tokens(source);
			if (all.length === 0) continue;
			const r = new Reader(all);
			if (r.word("start")) {
				if (began) throw new ScriptError("start comes once, before the steps");
				script.options = start(r);
			} else script.steps.push({ ...action(r), line: i + 1, source: source.trim() });
			began = true;
			r.end();
		} catch (e) {
			if (!(e instanceof ScriptError)) throw e;
			wrong.push(`line ${i + 1}: ${e.message}\n    ${source.trim()}`);
		}
	}
	if (wrong.length === 0 && script.steps.length === 0) wrong.push("there are no steps");
	if (wrong.length > 0) throw new ScriptError(wrong.join("\n"));
	return script;
}

// ---------------------------------------------------------------- finding what a step names

export interface Win {
	id: number;
	title: string;
	w: number;
	h: number;
	seen: boolean;
	minimised: boolean;
	key: boolean;
}
/** An element as the app describes it for VoiceOver, in points from its window's top left. In tree order. */
export interface Element {
	win: number;
	depth: number;
	role: string;
	label: string;
	value: string;
	x: number;
	y: number;
	w: number;
	h: number;
	enabled: boolean;
}
export interface Look {
	windows: Win[];
	elements: Element[];
}

/** A window by its title, or by how its title starts. */
export function findWindow(look: Look, title: string): Win | undefined {
	return look.windows.find((w) => w.title === title) ?? look.windows.find((w) => w.title.startsWith(title));
}

export interface Visible extends Element {
	/** The part that is in view. */
	box: { x: number; y: number; w: number; h: number };
	/** Its place in `look.elements`, and that of the last element inside it. */
	from: number;
	to: number;
}

/** What of each element is in view: inside its window and every list it scrolls in. */
export function visible(look: Look): Visible[] {
	const out: Visible[] = [];
	const clips: { depth: number; x: number; y: number; r: number; b: number }[] = [];
	for (const [from, e] of look.elements.entries()) {
		if (e.depth === 0) {
			const w = look.windows.find((x) => x.id === e.win);
			clips.splice(0, clips.length, { depth: -1, x: 0, y: 0, r: w?.w ?? 0, b: w?.h ?? 0 });
		}
		while (clips.length > 1 && clips.at(-1)!.depth >= e.depth) clips.pop();
		const c = clips.at(-1)!;
		const [x, y] = [Math.max(e.x, c.x), Math.max(e.y, c.y)];
		const [r, b] = [Math.min(e.x + e.w, c.r), Math.min(e.y + e.h, c.b)];
		if (e.role === "AXScrollArea") clips.push({ depth: e.depth, x, y, r, b });
		if (r - x < 1 || b - y < 1) continue;
		let to = from;
		while ((look.elements[to + 1]?.depth ?? -1) > e.depth) to++;
		out.push({ ...e, box: { x, y, w: r - x, h: b - y }, from, to });
	}
	return out;
}

const isRole = (e: Element, role: string): boolean =>
	role === "button"
		? e.role === "AXButton"
		: role === "text"
			? e.role === "AXStaticText" || e.role === "AXHeading"
			: e.role === "AXTextField" || e.role === "AXTextArea" || /^Message(:|$)/.test(e.value);

/** The elements a name means: those called exactly that, else those that start with it, else those that have it. */
export function matches(look: Look, t: Target & { kind: "name" }): Visible[] {
	const win = t.window === undefined ? undefined : findWindow(look, t.window);
	if (t.window !== undefined && !win) return [];
	const all = visible(look).filter((e) => (!win || e.win === win.id) && (!t.role || isRole(e, t.role)));
	const tests: ((s: string) => boolean)[] = [
		(s) => s === t.name,
		(s) => s.startsWith(t.name),
		(s) => s.includes(t.name),
	];
	for (const ok of tests) {
		const hits = all.filter((e) => ok(e.label) || ok(e.value));
		// A button and the words on it are one thing.
		if (hits.length > 0) return hits.filter((e) => !hits.some((o) => o !== e && o.from < e.from && e.from <= o.to));
	}
	return [];
}

export const describe = (e: Element): string =>
	`${e.role.replace(/^AX/, "")} ${JSON.stringify(e.label || e.value)} at ${Math.round(e.x)},${Math.round(e.y)} (${Math.round(e.w)}x${Math.round(e.h)})`;

/** Where in which window to act; a text says why there is nowhere. */
export function aim(look: Look, t: Target): { win: Win; x: number; y: number; what: string } | string {
	if (t.kind === "at") {
		const win = findWindow(look, t.window ?? MAIN);
		if (!win?.seen) return `there is no window ${JSON.stringify(t.window ?? MAIN)} on the screen`;
		if (t.x >= win.w || t.y >= win.h) return `${t.x},${t.y} is outside the window (${win.w}x${win.h})`;
		return { win, x: t.x, y: t.y, what: `${t.x},${t.y}` };
	}
	const hits = matches(look, t);
	const e = t.nth ? hits[t.nth - 1] : hits[0];
	if (!e)
		return hits.length > 0
			? `only ${hits.length} are called that`
			: `nothing in view is called ${JSON.stringify(t.name)}`;
	if (hits.length > 1 && !t.nth)
		return `${hits.length} are called that; add #1, #2, …, or button, text, field before the name:\n${hits.map((h, i) => `    #${i + 1} ${describe(h)}`).join("\n")}`;
	if (!e.enabled) return `it is disabled: ${describe(e)}`;
	const win = look.windows.find((w) => w.id === e.win);
	if (!win) return "its window is gone";
	return { win, x: e.box.x + e.box.w / 2, y: e.box.y + e.box.h / 2, what: describe(e) };
}

/** Whether some element in view has `text`. */
export function says(look: Look, text: string): boolean {
	return visible(look).some((e) => e.label.includes(text) || e.value.includes(text));
}
