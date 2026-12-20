/**
 * The whole branch diff for a guided review: `merge-base(baseRef, branch)..branch`, parsed into
 * files and hunks with stable ids (see `src/protocol/review.ts` for the id scheme). The parsed
 * hunks keep their lines so helmd can serve them; the skeleton (`skeleton.ts`) drops them.
 */

import { createHash } from "node:crypto";
import type { ReviewFileStatus } from "../../protocol/review.ts";
import { runGit } from "./git.ts";

export interface DiffLine {
	/** `+` added, `-` removed, ` ` context. */
	kind: "+" | "-" | " ";
	text: string;
}

export interface DiffHunk {
	id: string;
	path: string;
	oldPath?: string;
	/** Absent for a file-level hunk (rename, binary, mode change, empty file). */
	header?: string;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: DiffLine[];
}

export interface DiffFile {
	path: string;
	oldPath?: string;
	status: ReviewFileStatus;
	similarity?: number;
	binary: boolean;
	hunks: DiffHunk[];
}

export interface BranchDiff {
	baseRef: string;
	branch: string;
	/** Merge-base sha. */
	base: string;
	/** Branch head sha. */
	head: string;
	commits: number;
	files: DiffFile[];
}

/**
 * Compute the diff of `branch` against `merge-base(baseRef, branch)` in `repo`, or against
 * `pinnedBase` when given (the base a guide was written against, or the fork point of a branch
 * already merged into `baseRef`).
 */
export async function computeBranchDiff(
	repo: string,
	baseRef: string,
	branch: string,
	pinnedBase?: string,
): Promise<BranchDiff> {
	const head = (await runGit(repo, ["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`])).trim();
	let base = pinnedBase;
	if (base === undefined) {
		const baseTip = (await runGit(repo, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`])).trim();
		base = (await runGit(repo, ["merge-base", baseTip, head])).trim();
	}
	const commits = Number((await runGit(repo, ["rev-list", "--count", `${base}..${head}`])).trim()) || 0;
	const common = ["diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", base, head];
	const [nameStatus, patch] = await Promise.all([
		runGit(repo, [...common.slice(0, 1), "--name-status", "-z", ...common.slice(1)]),
		runGit(repo, [...common.slice(0, 1), "--src-prefix=a/", "--dst-prefix=b/", "-U3", ...common.slice(1)]),
	]);
	return { baseRef, branch, base, head, commits, files: parseDiff(nameStatus, patch) };
}

interface NameStatusEntry {
	status: ReviewFileStatus;
	similarity?: number;
	path: string;
	oldPath?: string;
}

const STATUS: Record<string, ReviewFileStatus> = {
	A: "added",
	M: "modified",
	D: "deleted",
	R: "renamed",
	C: "copied",
	T: "typechange",
};

/** Parse `git diff --name-status -z`. */
export function parseNameStatus(text: string): NameStatusEntry[] {
	const parts = text.split("\0");
	const out: NameStatusEntry[] = [];
	let i = 0;
	while (i < parts.length) {
		const code = parts[i++];
		if (!code) continue;
		const letter = code[0] ?? "M";
		const status = STATUS[letter] ?? "modified";
		if (letter === "R" || letter === "C") {
			const oldPath = parts[i++] ?? "";
			const path = parts[i++] ?? "";
			const similarity = Number(code.slice(1));
			out.push({ status, path, oldPath, ...(Number.isFinite(similarity) ? { similarity } : {}) });
		} else {
			out.push({ status, path: parts[i++] ?? "" });
		}
	}
	return out;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse a patch (`git diff` with `a/`/`b/` prefixes) into files and hunks, taking the paths
 * from the name-status list (in the same order), which is unambiguous for any file name.
 */
export function parseDiff(nameStatus: string, patch: string): DiffFile[] {
	const entries = parseNameStatus(nameStatus);
	const sections = splitSections(patch);
	if (sections.length !== entries.length) {
		throw new Error(`review diff: ${entries.length} files in --name-status but ${sections.length} in the patch`);
	}
	return entries.map((entry, index) => parseSection(entry, sections[index] ?? []));
}

function splitSections(patch: string): string[][] {
	const sections: string[][] = [];
	let current: string[] | undefined;
	for (const line of patch.split("\n")) {
		if (line.startsWith("diff --git ")) {
			current = [];
			sections.push(current);
		} else current?.push(line);
	}
	return sections;
}

function parseSection(entry: NameStatusEntry, lines: string[]): DiffFile {
	const file: DiffFile = {
		path: entry.path,
		status: entry.status,
		binary: false,
		hunks: [],
		...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
		...(entry.similarity !== undefined ? { similarity: entry.similarity } : {}),
	};
	let hunk: DiffHunk | undefined;
	for (const line of lines) {
		const m = HUNK_HEADER.exec(line);
		if (m) {
			hunk = {
				id: "",
				path: file.path,
				...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
				header: line,
				oldStart: Number(m[1]),
				oldLines: m[2] === undefined ? 1 : Number(m[2]),
				newStart: Number(m[3]),
				newLines: m[4] === undefined ? 1 : Number(m[4]),
				lines: [],
			};
			file.hunks.push(hunk);
			continue;
		}
		if (!hunk) {
			if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true;
			continue;
		}
		const mark = line[0];
		if (mark === "+" || mark === "-" || mark === " ") hunk.lines.push({ kind: mark, text: line.slice(1) });
		else if (line === "") hunk.lines.push({ kind: " ", text: "" }); // diff.suppressBlankEmpty
		// "\ No newline at end of file" and the trailing empty split element are dropped.
	}
	// The final empty string from split("\n") may have been read as blank context: drop blank
	// context lines past the hunk's declared size.
	for (const h of file.hunks) trimToSize(h);
	if (file.hunks.length === 0) {
		file.hunks.push({
			id: "",
			path: file.path,
			...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
			oldStart: 0,
			oldLines: 0,
			newStart: 0,
			newLines: 0,
			lines: [],
		});
	}
	assignIds(file);
	return file;
}

function trimToSize(hunk: DiffHunk): void {
	let oldCount = 0;
	let newCount = 0;
	let keep = 0;
	for (const line of hunk.lines) {
		if (oldCount >= hunk.oldLines && newCount >= hunk.newLines) break;
		if (line.kind !== "+") oldCount++;
		if (line.kind !== "-") newCount++;
		keep++;
	}
	hunk.lines.length = keep;
}

/** `<path>#<8 hex>` from the change itself; `.2`, `.3` for repeats within the file. */
function assignIds(file: DiffFile): void {
	const seen = new Map<string, number>();
	for (const hunk of file.hunks) {
		const hash = createHash("sha1");
		hash.update(`${file.path}\0${file.oldPath ?? ""}\0`);
		if (hunk.header === undefined) hash.update(`file\0${file.status}\0${file.binary ? "binary" : ""}`);
		for (const line of hunk.lines) if (line.kind !== " ") hash.update(`${line.kind}${line.text}\n`);
		const base = `${file.path}#${hash.digest("hex").slice(0, 8)}`;
		const n = (seen.get(base) ?? 0) + 1;
		seen.set(base, n);
		hunk.id = n === 1 ? base : `${base}.${n}`;
	}
}

/** Lines added and removed by a hunk. */
export function hunkStats(hunk: DiffHunk): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of hunk.lines) {
		if (line.kind === "+") added++;
		else if (line.kind === "-") removed++;
	}
	return { added, removed };
}
