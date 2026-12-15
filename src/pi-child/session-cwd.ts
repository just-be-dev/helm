/**
 * The working directory stored in a Pi session file's header (`{"type":"session","cwd":…}`, its
 * first line). Pi's `--session <file>` runs tools in that cwd, not the process cwd (spike P0-13,
 * `test/live/resume-cwd.live.ts`): a session handed over from another machine must have its header
 * cwd rewritten to this machine's path before it is resumed, or Pi exits 1 (path missing) or
 * silently works in the old path (path exists here too). Node built-ins only.
 */

import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../store/fs.ts";

interface SessionHeader {
	type?: string;
	cwd?: string;
}

function readHeader(sessionFile: string): { text: string; nl: number; header: SessionHeader } {
	const text = readFileSync(sessionFile, "utf8");
	const nl = text.indexOf("\n");
	const header = JSON.parse(nl < 0 ? text : text.slice(0, nl)) as SessionHeader;
	if (header === null || typeof header !== "object" || header.type !== "session")
		throw new Error(`not a Pi session header: ${sessionFile}`);
	return { text, nl, header };
}

/** The header cwd of a session file; undefined when it has none. Throws when it is not a Pi session. */
export function readSessionCwd(sessionFile: string): string | undefined {
	const { header } = readHeader(sessionFile);
	return typeof header.cwd === "string" ? header.cwd : undefined;
}

/**
 * Replace the header's cwd with `newCwd`, keeping every other line as it is (message entries keep
 * the old paths in their text: that is history, not state). Returns whether the file changed.
 */
export function rewriteSessionCwd(sessionFile: string, newCwd: string): boolean {
	const { text, nl, header } = readHeader(sessionFile);
	if (header.cwd === newCwd) return false;
	header.cwd = newCwd;
	writeFileAtomic(sessionFile, JSON.stringify(header) + (nl < 0 ? "\n" : text.slice(nl)));
	return true;
}
