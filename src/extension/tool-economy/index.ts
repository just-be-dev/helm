/**
 * Tool economy: two `tool_result` rewrites that keep tool calls cheap for agents and threads.
 *
 * - **Read cap.** A `read` result over `READ_MAX_CHARS` keeps its first whole lines up to the cap
 *   and ends with Pi's own continuation notice (`Use offset=N to continue.`). Nothing is lost: the
 *   file is on disk and the notice says where to go on. A result whose first line alone is over the
 *   cap, an error, or an image is left alone.
 * - **Whole-file write nudge.** A `write` that replaced an existing file of at least
 *   `WRITE_NUDGE_MIN_CHARS` and repeated most of it unchanged gets a one-line note saying `edit`
 *   would have cost far fewer output tokens. The write itself is never blocked or changed.
 *
 * The pure functions are exported for tests; `registerToolEconomy` wires them into Pi.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

/** Characters of one `read` result the model gets at most (~4 K tokens, context-mode's one-read limit). */
export const READ_MAX_CHARS = 16_000;
/** A replaced file must be at least this big for the write nudge. */
export const WRITE_NUDGE_MIN_CHARS = 2_000;
/** Files bigger than this are not snapshotted for the nudge. */
const WRITE_SNAPSHOT_MAX_BYTES = 1_000_000;
/** The share of the new content (by characters) that must repeat old lines for the nudge. */
const WRITE_NUDGE_UNCHANGED_SHARE = 0.5;

/** Pi's continuation notices at the end of a `read` result. */
const PI_READ_NOTICE =
	/\n\n\[(?:Showing lines \d+-\d+ of (\d+)[^\]]*|\d+ more lines in file)\. Use offset=\d+ to continue\.\]$/;

/**
 * The text of a `read` result cut to `maxChars` at a line boundary with a continuation notice, or
 * undefined when it fits (or cannot be cut without hiding a whole first line).
 */
export function capReadText(text: string, offset: number | undefined, maxChars = READ_MAX_CHARS): string | undefined {
	if (text.length <= maxChars) return undefined;
	const notice = PI_READ_NOTICE.exec(text);
	const body = notice ? text.slice(0, notice.index) : text;
	const totalLines = notice?.[1];
	const budget = maxChars - 200;
	const cut = body.lastIndexOf("\n", budget);
	if (cut <= 0) return undefined;
	const kept = body.slice(0, cut);
	const keptLines = kept.split("\n").length;
	const start = offset && offset > 0 ? offset : 1;
	const end = start + keptLines - 1;
	const of = totalLines ? ` of ${totalLines}` : "";
	return `${kept}\n\n[Showing lines ${start}-${end}${of}: Helm caps one read at ${Math.round(maxChars / 1000)} KB. Use offset=${end + 1} to continue, or read only the range you need.]`;
}

/** Characters of `next` that repeat whole lines of `previous` (each old line counted as often as it occurs). */
export function unchangedChars(previous: string, next: string): number {
	const counts = new Map<string, number>();
	for (const line of previous.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
	let same = 0;
	for (const line of next.split("\n")) {
		const n = counts.get(line) ?? 0;
		if (n > 0 && line.trim() !== "") {
			same += line.length + 1;
			counts.set(line, n - 1);
		}
	}
	return same;
}

/** The nudge for a write that replaced `previous` with `next`, or undefined when it was a real rewrite. */
export function writeNudge(previous: string, next: string): string | undefined {
	if (previous.length < WRITE_NUDGE_MIN_CHARS || next.length === 0) return undefined;
	const same = unchangedChars(previous, next);
	if (same < WRITE_NUDGE_MIN_CHARS * 0.75 || same / next.length < WRITE_NUDGE_UNCHANGED_SHARE) return undefined;
	const pct = Math.round((same / next.length) * 100);
	return `[Helm: this write replaced an existing file and repeated ~${same} characters (${pct}%) of it unchanged. Change existing files with \`edit\` (only the changed parts): it costs far fewer output tokens.]`;
}

/** `path` as the tools resolve it: `~` expanded, relative to `cwd`. */
export function resolveToolPath(path: string, cwd: string): string {
	const p = path.startsWith("@") ? path.slice(1) : path;
	if (p === "~" || p.startsWith("~/")) return homedir() + p.slice(1);
	return isAbsolute(p) ? p : resolve(cwd, p);
}

/** The file's text when it is a regular file between the nudge's size bounds, else undefined. */
function snapshot(file: string): string | undefined {
	try {
		const st = statSync(file);
		if (!st.isFile() || st.size < WRITE_NUDGE_MIN_CHARS || st.size > WRITE_SNAPSHOT_MAX_BYTES) return undefined;
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/** Registers the read cap and the write nudge. */
export function registerToolEconomy(pi: ExtensionAPI): void {
	const before = new Map<string, string>();
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "write") return;
		const input = event.input as { path?: unknown };
		if (typeof input.path !== "string") return;
		const previous = snapshot(resolveToolPath(input.path, ctx.cwd));
		if (previous !== undefined) before.set(event.toolCallId, previous);
	});
	pi.on("tool_execution_end", (event) => {
		before.delete(event.toolCallId);
	});
	pi.on("tool_result", (event): ToolResultEventResult | undefined => {
		if (event.isError) {
			before.delete(event.toolCallId);
			return undefined;
		}
		if (event.toolName === "read") return capRead(event);
		if (event.toolName === "write") {
			const previous = before.get(event.toolCallId);
			before.delete(event.toolCallId);
			const next = (event.input as { content?: unknown }).content;
			if (previous === undefined || typeof next !== "string") return undefined;
			const note = writeNudge(previous, next);
			return note ? { content: [...event.content, { type: "text", text: note }] } : undefined;
		}
		return undefined;
	});
}

function capRead(event: ToolResultEvent): ToolResultEventResult | undefined {
	const texts: string[] = [];
	for (const b of event.content) {
		if (b.type !== "text") return undefined;
		texts.push(b.text);
	}
	const text = texts.join("\n");
	const input = event.input as { offset?: unknown };
	const offset = typeof input.offset === "number" ? input.offset : undefined;
	const capped = capReadText(text, offset);
	return capped === undefined ? undefined : { content: [{ type: "text", text: capped }] };
}
