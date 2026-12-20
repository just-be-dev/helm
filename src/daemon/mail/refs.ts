/**
 * Mailbox branches in the state repo, over git plumbing like the lease branches (`lease/refs.ts`):
 * never the working tree, the index or `main`, so mail cannot conflict with `helm state sync`.
 *
 * - `refs/heads/inbox/<agentId>`: messages for an agent sent on a machine that does not run it.
 *   Files `inbox/<agentId>/<mailId>.json`; whichever machine holds the agent takes them.
 * - `refs/heads/replies/<machineId>`: events for a machine (the replies to what it forwarded).
 *   Files `replies/<machineId>/<mailId>.json`.
 * - `refs/heads/transfers/<machineId>`: file transfer offers to a machine (`daemon/transfer`).
 *   Files `transfers/<machineId>/<transferId>.json`.
 *
 * Every write is a commit on the fetched tip pushed without force: a rejected push means another
 * machine wrote first (fetch and apply the change again). Fetched tips live under `refs/helm/…`.
 */

import { commitConfig, NETWORK_TIMEOUT_MS, runGit, type StateContext } from "../../state/git.ts";
import { STATE_REMOTE } from "../../state/layout.ts";

export type BoxKind = "inbox" | "replies" | "transfers";

/** A mailbox: an agent's inbox or a machine's replies. */
export interface Box {
	kind: BoxKind;
	/** The agent id (inbox) or machine id (replies, transfers). */
	owner: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Ids used in ref names and paths: slugs only. */
export function validBoxName(name: string): boolean {
	return NAME.test(name) && !name.includes("..") && !name.endsWith(".lock") && !name.endsWith(".");
}

export function remoteRef(box: Box): string {
	return `refs/heads/${box.kind}/${box.owner}`;
}

function localRef(box: Box): string {
	return `refs/helm/${box.kind}/${box.owner}`;
}

/** One message file of a box. */
export interface MailFile {
	/** The file name without `.json` (sorts by time). */
	id: string;
	body: string;
}

/** The tips of mailbox branches on the remote (`git ls-remote`), by ref name. A network failure throws. */
export async function remoteTips(ctx: StateContext, patterns: string[]): Promise<Map<string, string>> {
	const { stdout } = await runGit(ctx, ["ls-remote", STATE_REMOTE, ...patterns], { timeoutMs: NETWORK_TIMEOUT_MS });
	const out = new Map<string, string>();
	for (const line of stdout.toString("utf8").split("\n")) {
		const tab = line.indexOf("\t");
		if (tab > 0) out.set(line.slice(tab + 1).trim(), line.slice(0, tab));
	}
	return out;
}

/** Fetch one box; its tip, or undefined when the branch does not exist. */
export async function fetchBox(ctx: StateContext, box: Box): Promise<string | undefined> {
	const args = [
		"fetch",
		"--quiet",
		"--no-tags",
		"--no-write-fetch-head",
		STATE_REMOTE,
		`+${remoteRef(box)}:${localRef(box)}`,
	];
	let fetched = await runGit(ctx, args, { timeoutMs: NETWORK_TIMEOUT_MS, allowFail: true });
	// Another git process (a `helm state sync`, a second fetch) moved the local ref meanwhile: again.
	for (let i = 0; i < 3 && fetched.code !== 0 && /cannot lock ref/i.test(fetched.stderr); i++) {
		fetched = await runGit(ctx, args, { timeoutMs: NETWORK_TIMEOUT_MS, allowFail: true });
	}
	if (fetched.code !== 0) {
		if (/couldn't find remote ref|no such ref/i.test(fetched.stderr)) {
			await runGit(ctx, ["update-ref", "-d", localRef(box)], { allowFail: true });
			return undefined;
		}
		throw new Error(`fetching ${remoteRef(box)} failed: ${fetched.stderr.trim() || `exit ${fetched.code}`}`);
	}
	return (await text(ctx, ["rev-parse", "--verify", "--quiet", localRef(box)], "")) || undefined;
}

/** The files of a box at `tip`, oldest first (by name). */
export async function readBox(ctx: StateContext, box: Box, tip: string | undefined): Promise<MailFile[]> {
	if (!tip) return [];
	const dir = `${box.kind}/${box.owner}`;
	const listed = await runGit(ctx, ["ls-tree", "-z", `${tip}:${dir}`], { allowFail: true });
	if (listed.code !== 0) return [];
	const entries = listed.stdout
		.toString("utf8")
		.split("\0")
		.filter((e) => e.length > 0)
		.map((e) => {
			const tab = e.indexOf("\t");
			const [, type, sha] = e.slice(0, tab).split(" ");
			return { type, sha: sha ?? "", name: e.slice(tab + 1) };
		})
		.filter((e) => e.type === "blob" && e.name.endsWith(".json"))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	if (entries.length === 0) return [];
	const { stdout } = await runGit(ctx, ["cat-file", "--batch"], { stdin: entries.map((e) => `${e.sha}\n`).join("") });
	const out: MailFile[] = [];
	let at = 0;
	for (const entry of entries) {
		const eol = stdout.indexOf(0x0a, at);
		if (eol < 0) break;
		const parts = stdout.subarray(at, eol).toString("utf8").split(" ");
		at = eol + 1;
		if (parts.length !== 3 || parts[2] === "missing") continue;
		const size = Number(parts[2]);
		out.push({ id: entry.name.slice(0, -".json".length), body: stdout.subarray(at, at + size).toString("utf8") });
		at += size + 1;
	}
	return out;
}

export type WriteOutcome = { pushed: true; tip: string } | { pushed: false };

/**
 * A commit on `parent` (none: a new branch) with the box's files after adding `add` and removing
 * `remove`, pushed without force. `pushed: false` when another machine moved the branch first;
 * any other failure throws.
 */
export async function writeBox(
	ctx: StateContext,
	box: Box,
	parent: string | undefined,
	change: { add?: MailFile[]; remove?: string[] },
	message: string,
): Promise<WriteOutcome> {
	const dir = `${box.kind}/${box.owner}`;
	const files = new Map<string, string>(); // name -> blob sha
	if (parent) {
		const listed = await runGit(ctx, ["ls-tree", "-z", `${parent}:${dir}`], { allowFail: true });
		if (listed.code === 0) {
			for (const e of listed.stdout.toString("utf8").split("\0")) {
				if (!e) continue;
				const tab = e.indexOf("\t");
				const [, type, sha] = e.slice(0, tab).split(" ");
				if (type === "blob" && sha) files.set(e.slice(tab + 1), sha);
			}
		}
	}
	for (const id of change.remove ?? []) files.delete(`${id}.json`);
	for (const file of change.add ?? []) {
		files.set(`${file.id}.json`, await text(ctx, ["hash-object", "-w", "--stdin"], file.body));
	}
	let root = await text(ctx, ["mktree"], ""); // an empty box: the empty tree
	if (files.size > 0) {
		const lines = [...files].map(([name, sha]) => `100644 blob ${sha}\t${name}\n`).join("");
		const leaf = await text(ctx, ["mktree"], lines);
		const mid = await text(ctx, ["mktree"], `040000 tree ${leaf}\t${box.owner}\n`);
		root = await text(ctx, ["mktree"], `040000 tree ${mid}\t${box.kind}\n`);
	}
	const config = await commitConfig(ctx);
	const commit = await text(
		ctx,
		[...config, "commit-tree", root, ...(parent ? ["-p", parent] : []), "-m", message],
		"",
	);
	const push = await runGit(ctx, ["push", "--porcelain", STATE_REMOTE, `${commit}:${remoteRef(box)}`], {
		allowFail: true,
		timeoutMs: NETWORK_TIMEOUT_MS,
	});
	if (push.code !== 0) {
		const output = `${push.stdout.toString("utf8")}\n${push.stderr}`;
		if (/^!.*(non-fast-forward|fetch first|stale info|already exists)/m.test(output)) return { pushed: false };
		// Another push to the same branch was in flight on the remote (its ref lock was taken).
		if (/cannot lock ref|failed to update ref|failed to lock/i.test(output)) return { pushed: false };
		throw new Error(`pushing ${remoteRef(box)} failed: ${push.stderr.trim() || `exit ${push.code}`}`);
	}
	await runGit(ctx, ["update-ref", localRef(box), commit]);
	return { pushed: true, tip: commit };
}

/** Compare-and-swap attempts before giving up when other machines keep writing the box. */
const CAS_ATTEMPTS = 6;

/** Fetch, apply `change` to the current tip, push; again on a rejected push. Returns the new tip. */
export async function changeBox(
	ctx: StateContext,
	box: Box,
	change: { add?: MailFile[]; remove?: string[] },
	message: string,
): Promise<string> {
	for (let attempt = 1; ; attempt++) {
		const tip = await fetchBox(ctx, box);
		const outcome = await writeBox(ctx, box, tip, change, message);
		if (outcome.pushed) return outcome.tip;
		if (attempt >= CAS_ATTEMPTS) throw new Error(`${remoteRef(box)} kept moving; try again`);
		// A little jitter so two machines retrying together do not collide again.
		await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(Math.random() * 80 * attempt)));
	}
}

async function text(ctx: StateContext, args: string[], stdin: string): Promise<string> {
	return (await runGit(ctx, args, { stdin, allowFail: args[0] === "rev-parse" })).stdout.toString("utf8").trim();
}
