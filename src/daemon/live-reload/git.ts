/**
 * The state of a git checkout, read from the files under `.git` (no git process, so polling every
 * few seconds is cheap): the branch HEAD is on, the commit it points at, and whether a merge,
 * rebase, cherry-pick or revert is in progress (then the working tree is in between and nothing
 * should load it).
 *
 * Handles a plain checkout (`.git` directory), a linked worktree (`.git` file with `gitdir:` and a
 * `commondir`), loose and packed refs. Not the reftable format: `readCheckoutState` reports it as
 * an `error`, and live reload stays off.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export interface CheckoutState {
	/** The branch HEAD is on (`main`); undefined when detached. */
	branch?: string;
	/** The commit HEAD resolves to. */
	commit?: string;
	/** A git operation in progress: merge, rebase, cherry-pick, revert, or a locked index. */
	operation?: string;
	/** Why the state could not be read. */
	error?: string;
}

function readTrim(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		return undefined;
	}
}

/** The repository directory of a checkout (`<root>/.git`, or where a worktree's `.git` file points). */
export function gitDirOf(root: string): string | undefined {
	const dotGit = join(root, ".git");
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(dotGit);
	} catch {
		return undefined;
	}
	if (stat.isDirectory()) return dotGit;
	const text = readTrim(dotGit);
	const match = text?.match(/^gitdir:\s*(.+)$/m);
	if (!match?.[1]) return undefined;
	const dir = match[1].trim();
	return isAbsolute(dir) ? dir : resolve(root, dir);
}

/** The shared directory refs live in (a worktree's `commondir`, else the git dir itself). */
export function commonDirOf(gitDir: string): string {
	const common = readTrim(join(gitDir, "commondir"));
	if (!common) return gitDir;
	return isAbsolute(common) ? common : resolve(gitDir, common);
}

/** Resolve a full ref name (`refs/heads/main`) to a commit: the loose ref, else packed-refs. */
export function resolveRef(commonDir: string, ref: string): string | undefined {
	const loose = readTrim(join(commonDir, ref));
	if (loose && /^[0-9a-f]{40,64}$/.test(loose)) return loose;
	if (loose?.startsWith("ref: ")) return resolveRef(commonDir, loose.slice(5).trim());
	const packed = readTrim(join(commonDir, "packed-refs"));
	if (!packed) return undefined;
	for (const line of packed.split("\n")) {
		if (line.startsWith("#") || line.startsWith("^")) continue;
		const [sha, name] = line.split(" ");
		if (name === ref && sha) return sha;
	}
	return undefined;
}

const OPERATIONS: readonly [string, string][] = [
	["MERGE_HEAD", "merge"],
	["rebase-merge", "rebase"],
	["rebase-apply", "rebase"],
	["CHERRY_PICK_HEAD", "cherry-pick"],
	["REVERT_HEAD", "revert"],
	["index.lock", "index locked"],
];

export function readCheckoutState(root: string): CheckoutState {
	const gitDir = gitDirOf(root);
	if (!gitDir) return { error: `${root} is not a git checkout` };
	const commonDir = commonDirOf(gitDir);
	if (existsSync(join(commonDir, "reftable"))) return { error: "the reftable ref format is not supported" };
	const head = readTrim(join(gitDir, "HEAD"));
	if (!head) return { error: `cannot read ${join(gitDir, "HEAD")}` };
	const state: CheckoutState = {};
	if (head.startsWith("ref: ")) {
		const ref = head.slice(5).trim();
		if (ref.startsWith("refs/heads/")) state.branch = ref.slice("refs/heads/".length);
		const commit = resolveRef(commonDir, ref);
		if (commit) state.commit = commit;
	} else if (/^[0-9a-f]{40,64}$/.test(head)) {
		state.commit = head;
	}
	for (const [file, name] of OPERATIONS) {
		if (existsSync(join(gitDir, file))) {
			state.operation = name;
			break;
		}
	}
	return state;
}
