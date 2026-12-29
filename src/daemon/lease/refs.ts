/**
 * The lease branches in the state repo, over plain git plumbing (never the working tree, the index
 * or `main`, so a lease move cannot conflict with `helm state sync`).
 *
 * Each agent has its own branch `refs/heads/leases/<agentId>` on the state remote, whose commits
 * hold one file, `leases/<agentId>.json`. One branch per agent keeps heartbeats of different
 * agents from contending with each other and with state syncs. Every new lease commit has the
 * fetched tip as its parent, and the push is a plain (non-forced) push: when another machine moved
 * the branch in between, the push is not a fast-forward and the remote rejects it. That rejection is
 * the compare-and-swap.
 *
 * Fetched tips are kept under `refs/helm/leases/<agentId>` (not `refs/remotes/`, so `git fetch`'s
 * default refspec and `helm state` never touch them).
 */

import { Lease } from "../../protocol/lease.ts";
import { decodeJson } from "../../protocol/schema.ts";
import { commitConfig, NETWORK_TIMEOUT_MS, runGit, type StateContext } from "../../state/git.ts";
import { STATE_REMOTE } from "../../state/layout.ts";

const REMOTE_PREFIX = "refs/heads/leases/";
const LOCAL_PREFIX = "refs/helm/leases/";

/** Agent ids are slugs; anything else would make an odd ref or path. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validLeaseAgentId(agentId: string): boolean {
	return AGENT_ID.test(agentId) && !agentId.includes("..") && !agentId.endsWith(".lock") && !agentId.endsWith(".");
}

export function leaseFilePath(agentId: string): string {
	return `leases/${agentId}.json`;
}

/** A lease as fetched, with the commit it came from (the parent of the next one). */
export interface LeaseEntry {
	lease: Lease;
	tip: string;
}

/**
 * Fetch every lease branch into `refs/helm/leases/*` (deleted ones pruned). Does not write
 * `FETCH_HEAD`, so it can run beside a `helm state sync`.
 */
export async function fetchLeases(ctx: StateContext): Promise<void> {
	await runGit(
		ctx,
		[
			"fetch",
			"--quiet",
			"--prune",
			"--no-tags",
			"--no-write-fetch-head",
			STATE_REMOTE,
			`+${REMOTE_PREFIX}*:${LOCAL_PREFIX}*`,
		],
		{ timeoutMs: NETWORK_TIMEOUT_MS },
	);
}

/** The leases as of the last fetch, by agent id. A lease file that does not decode is skipped. */
export async function readLeases(ctx: StateContext): Promise<Map<string, LeaseEntry>> {
	const out = new Map<string, LeaseEntry>();
	const refs = (await runGit(ctx, ["for-each-ref", "--format=%(objectname) %(refname)", LOCAL_PREFIX])).stdout
		.toString("utf8")
		.split("\n")
		.filter((l) => l.length > 0)
		.map((line) => {
			const space = line.indexOf(" ");
			return { tip: line.slice(0, space), agentId: line.slice(space + 1 + LOCAL_PREFIX.length) };
		})
		.filter((r) => validLeaseAgentId(r.agentId));
	if (refs.length === 0) return out;
	const { stdout } = await runGit(ctx, ["cat-file", "--batch"], {
		stdin: refs.map((r) => `${r.tip}:${leaseFilePath(r.agentId)}\n`).join(""),
	});
	let at = 0;
	for (const ref of refs) {
		const eol = stdout.indexOf(0x0a, at);
		if (eol < 0) break;
		const parts = stdout.subarray(at, eol).toString("utf8").split(" ");
		at = eol + 1;
		if (parts.length !== 3 || parts[2] === "missing") continue;
		const size = Number(parts[2]);
		const body = stdout.subarray(at, at + size).toString("utf8");
		at += size + 1;
		if (parts[1] !== "blob") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			continue;
		}
		const lease = decodeJson(Lease, parsed);
		if (lease.ok && lease.value.agentId === ref.agentId) out.set(ref.agentId, { lease: lease.value, tip: ref.tip });
	}
	return out;
}

/** `pushed`: the branch now points at `tip`. Not pushed: another machine moved it first (fetch and decide again); `reason` is git's. */
export type WriteOutcome = { pushed: true; tip: string } | { pushed: false; reason: string };

/**
 * A push that lost the compare-and-swap, in `git push --porcelain` output. Git refuses it in two places:
 *
 * - before sending, or on the remote, when the branch had already moved when the push connected: the
 *   `!` line says `non-fast-forward`, `fetch first` or `stale info`;
 * - on the remote's ref update, when another push landed after this one connected. The remote then
 *   says `cannot lock ref '…': <why>`. The `!` line depends on the remote's git: 2.50 and older say
 *   only `failed to update ref`, newer ones `reference already exists` or `incorrect old value provided`.
 *
 * Any other `cannot lock ref` (no permission, a full disk) is a real failure, not a lost race.
 */
const LOST_RACE = [
	/^!.*(non-fast-forward|fetch first|stale info|already exists|incorrect old value provided)/m,
	/cannot lock ref .*(reference already exists|is at [0-9a-f]+ but expected [0-9a-f]+|\.lock': File exists)/,
];

/**
 * Commit `lease` on top of `parent` (the tip it was decided from; none for a new branch) and push
 * it without force. Only a lost race (`LOST_RACE`) is reported as `pushed: false`; any other failure
 * (network, auth) throws.
 */
export async function writeLease(
	ctx: StateContext,
	lease: Lease,
	parent: string | undefined,
	message: string,
): Promise<WriteOutcome> {
	const { agentId } = lease;
	const blob = await text(ctx, ["hash-object", "-w", "--stdin"], `${JSON.stringify(lease, null, "\t")}\n`);
	const dir = await text(ctx, ["mktree"], `100644 blob ${blob}\t${agentId}.json\n`);
	const root = await text(ctx, ["mktree"], `040000 tree ${dir}\tleases\n`);
	const config = await commitConfig(ctx);
	const commit = await text(
		ctx,
		[...config, "commit-tree", root, ...(parent ? ["-p", parent] : []), "-m", message],
		"",
	);
	const push = await runGit(ctx, ["push", "--porcelain", STATE_REMOTE, `${commit}:${REMOTE_PREFIX}${agentId}`], {
		allowFail: true,
		timeoutMs: NETWORK_TIMEOUT_MS,
	});
	if (push.code !== 0) {
		const output = `${push.stdout.toString("utf8")}\n${push.stderr}`;
		const reason = push.stderr.trim() || `exit ${push.code}`;
		if (LOST_RACE.some((pattern) => pattern.test(output))) return { pushed: false, reason };
		throw new Error(`pushing the lease of ${agentId} failed: ${reason}`);
	}
	await runGit(ctx, ["update-ref", `${LOCAL_PREFIX}${agentId}`, commit]);
	return { pushed: true, tip: commit };
}

async function text(ctx: StateContext, args: string[], stdin: string): Promise<string> {
	return (await runGit(ctx, args, { stdin })).stdout.toString("utf8").trim();
}
