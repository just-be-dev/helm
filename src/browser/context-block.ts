/**
 * The `[browser]` context block of a message sent from the browser extension (DESIGN.md "Browser
 * extension"). The side panel sends every message to Dispatch as the user's message: what the user
 * typed, a blank line, then this block. The block says which page the user is on and which captain
 * the native host matched to it, as a hint:
 *
 *     Make the save button violet.
 *
 *     [browser] Sent from the Helm browser extension, about this page:
 *     - URL: http://localhost:5173/settings
 *     - Origin: http://localhost:5173
 *     - Title: Acme · Settings
 *     - Matched captain (hint): Acme site [acme-site], by dev server cwd /Users/me/Code/acme (port 5173); project dir /Users/me/Code/acme
 *     - Viewport: 1280×800
 *     Elements they picked (1):
 *     …
 *
 * In the hint line's name a `\` and a `[` are escaped (`\\`, `\[`), so a name that holds ` [x], by `
 * cannot end early; the reader takes the first unescaped ` [<id>], by ` as the end of the name (a block
 * written before the escaping reads as it did).
 *
 * With no match the hint line reads `- Matched captain (hint): none …`, and Dispatch decides from the
 * URL and the text as for any message.
 *
 * Dispatch's router splits the block off (`splitBrowserContext`) so addresses and mentions are read
 * from what the user typed only, gives the hint to the classifier, and sends the whole message on.
 * Pure and dependency-free: the extension bundle, the native host and Dispatch all import it.
 */

export const BROWSER_PREFIX = "[browser] ";
export const BROWSER_HEADER = "[browser] Sent from the Helm browser extension, about this page:";
const HINT_LABEL = "- Matched captain (hint): ";
export const NO_HINT_LINE = `${HINT_LABEL}none (no captain lists this site as a deployment or runs its dev server)`;

/** At most this many candidates go into the block, best first. */
export const MAX_HINTS = 3;

/** A captain the native host matched to the page. */
export interface CaptainHint {
	captainId: string;
	name: string;
	/** Why it matched, e.g. "deployment URL https://acme.dev" or "dev server cwd /path (port 5173)". */
	why: string;
	projectDir?: string;
}

/** The hint lines: one per candidate (best first), or the "none" line. */
export function formatCaptainHints(hints: readonly CaptainHint[]): string[] {
	if (hints.length === 0) return [NO_HINT_LINE];
	return hints.slice(0, MAX_HINTS).map((h) => {
		const project = h.projectDir ? `; project dir ${h.projectDir}` : "";
		return `${HINT_LABEL}${escapeName(oneLine(h.name))} [${h.captainId}], by ${oneLine(h.why)}${project}`;
	});
}

/** Escape `\` and `[` in a hint's name (see the module doc). */
function escapeName(name: string): string {
	return name.replace(/[\\[]/g, (c) => `\\${c}`);
}

function unescapeName(name: string): string {
	return name.replace(/\\([\\[])/g, "$1");
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** What the user typed, a blank line, then the block. */
export function joinBrowserContext(body: string, block: string): string {
	const text = body.trim();
	return text ? `${text}\n\n${block}` : block;
}

export interface BrowserContextParts {
	/** What the user typed. */
	body: string;
	/** The `[browser] …` block. */
	block: string;
	url?: string;
	/** The hinted captains, best first (empty: no match, or page context off). */
	hints: Array<{ captainId: string; name: string; why: string }>;
}

/** The name runs to the first unescaped ` [<id>], by `: an escaped `\[` is consumed with its backslash. */
const HINT_RE = /^- Matched captain \(hint\): ((?:\\.|[^\\])+?) \[([^\]\s]+)\], by (.+)$/;

/** A paragraph as the writers start a block: a `[browser] ` header line, then the `- URL: ` line. */
function isBlockStart(text: string, at: number): boolean {
	if (!text.startsWith(BROWSER_PREFIX, at)) return false;
	const eol = text.indexOf("\n", at);
	return eol >= 0 && text.startsWith("- URL: ", eol + 1);
}

/** Where the block starts: the last block-shaped paragraph, else a block-shaped start (0). */
function blockAt(text: string): number | undefined {
	const sep = `\n\n${BROWSER_PREFIX}`;
	for (let at = text.lastIndexOf(sep); at >= 0; at = at > 0 ? text.lastIndexOf(sep, at - 1) : -1) {
		if (isBlockStart(text, at + 2)) return at + 2;
	}
	return isBlockStart(text, 0) ? 0 : undefined;
}

/**
 * Split a message into what the user typed and its `[browser]` block; undefined when it has none.
 * The block is read only where a writer puts it: last, after a blank line (`joinBrowserContext`), or
 * first (panels before the block moved last; their messages remain in transcripts). A paragraph of
 * the typed text that merely starts with `[browser] ` is not taken for the block.
 */
export function splitBrowserContext(text: string): BrowserContextParts | undefined {
	const at = blockAt(text);
	if (at === undefined) return undefined;
	let body: string;
	let block: string;
	if (at > 0) {
		body = text.slice(0, at).trim();
		block = text.slice(at).trimEnd();
	} else {
		const end = text.indexOf("\n\n");
		block = end >= 0 ? text.slice(0, end) : text;
		body = end >= 0 ? text.slice(end + 2).trim() : "";
	}
	const parts: BrowserContextParts = { body, block, hints: [] };
	for (const line of block.split("\n")) {
		if (line.startsWith("- URL: ") && parts.url === undefined) parts.url = line.slice(7).trim();
		const m = HINT_RE.exec(line);
		if (m)
			parts.hints.push({
				name: unescapeName(m[1] ?? ""),
				captainId: m[2] ?? "",
				why: (m[3] ?? "").split("; project dir ")[0] ?? "",
			});
	}
	return parts;
}
