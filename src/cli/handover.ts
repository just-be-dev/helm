/**
 * Moving agents between machines (portable agents design §2):
 *
 *   helm agent handover <agent> --to <machine> [--interrupt] [--timeout s]   release it here for <machine>
 *   helm agent acquire <agent> [--force]                                     take it on this machine
 *   helm lease [status] [agent] [--no-fetch]                                 who runs which agent
 *   helm lease claim [--all | <agent>…]                                     take free leases of agents run here
 */

import type { HelmClient } from "../client/index.ts";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import type { HandoverAcquireResult, HandoverReleaseResult } from "../protocol/handover.ts";
import type { LeaseClaimResult, LeaseStatusResult, LeaseView } from "../protocol/lease.ts";
import { formatLocalTime } from "../protocol/time.ts";
import { resolveAgent } from "./commands.ts";
import { CliError, type CliIO, printJson } from "./io.ts";
import { withClient } from "./machines.ts";

export const HANDOVER_USAGE = "helm agent handover <agent> --to <machine> [--interrupt] [--timeout s] [--json]";
/** How long `helm agent acquire` waits for helmd: its 60 s wait for the holder plus syncs and the acquire. */
const ACQUIRE_TIMEOUT_MS = 3 * 60_000;

export const ACQUIRE_USAGE = "helm agent acquire <agent> [--force] [--json]";
export const LEASE_USAGE = "helm lease [status] [agent] [--no-fetch] [--json] | claim [--all | <agent>…] [--json]";

async function agentId(client: HelmClient, ref: string): Promise<string> {
	const { agents } = await client.request("agent.list", { includeArchived: true });
	return resolveAgent(agents, ref).agent.id;
}

export function formatRelease(r: HandoverReleaseResult): string {
	const lines = [`Released ${r.agentId} on ${r.from} for ${r.to}.`];
	if (r.paused.length) lines.push(`Paused: ${r.paused.join(", ")}`);
	for (const b of r.branches)
		lines.push(
			`  ${b.threadId} ${b.branch}: ${b.pushed ? "pushed" : "not pushed"}${b.wip ? " (wip commit)" : ""}${b.warning ? ` (${b.warning})` : ""}`,
		);
	if (r.pendingMessages) lines.push(`Waiting messages handed over: ${r.pendingMessages}`);
	for (const w of r.warnings) lines.push(`warning: ${w}`);
	lines.push(`Next, on ${r.to}: helm agent acquire ${r.agentId}`);
	return lines.join("\n");
}

export function formatAcquire(r: HandoverAcquireResult): string {
	const lines = [
		`Acquired ${r.agentId} on ${r.to}${r.from ? ` from ${r.from}` : ""}${r.tookOverFrom ? ` (took over the expired lease of ${r.tookOverFrom})` : ""}.`,
	];
	const p = r.project;
	if (p.status !== "none") {
		lines.push(`Project: ${p.status}${p.dir ? ` ${p.dir}` : ""}${p.remote ? ` (${p.remote})` : ""}`);
		if (p.message) lines.push(`  ${p.message}`);
		if (p.cloneUrl) lines.push(`  clone: ${p.cloneUrl}`);
		if (p.suggestedDir) lines.push(`  suggested directory: ${p.suggestedDir}`);
	}
	const blocked = r.threads.filter((t) => t.status === "blocked");
	if (blocked.length) {
		lines.push(`Blocked threads (stay paused):`);
		for (const t of blocked) lines.push(`  ${t.threadId}: ${t.error ?? "not runnable here"}`);
	}
	if (r.resumed.length) lines.push(`Resumed: ${r.resumed.join(", ")}`);
	if (r.pendingMessages) lines.push(`Waiting messages restored: ${r.pendingMessages}`);
	for (const w of r.warnings) lines.push(`warning: ${w}`);
	return lines.join("\n");
}

/** A refusal of `handover.acquire` (`InvalidState` with `data.reason`), for the user; undefined for other errors. */
export function formatAcquireRefusal(error: unknown): string | undefined {
	if (!(error instanceof HelmError) || error.code !== ErrorCode.InvalidState) return undefined;
	const data = (error.data ?? {}) as { reason?: string; problems?: string[]; profile?: string; machine?: string };
	if (data.reason !== "policy" && data.reason !== "not-ready") return undefined;
	const lines = [
		data.reason === "policy"
			? `Refused by policy: ${error.message}`
			: `This machine is not ready${data.profile ? ` for profile ${data.profile}` : ""}. Fix this here first:`,
	];
	if (data.reason === "policy" && data.profile)
		lines.push(`  change it with: helm profile policy ${data.profile} --allow <machines> | --any`);
	for (const p of data.problems ?? []) lines.push(`  - ${p}`);
	return lines.join("\n");
}

export async function handoverCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; to: string; interrupt?: boolean; timeoutSeconds?: number },
): Promise<number> {
	const result = await withClient(io, async (c) =>
		c.request("handover.release", {
			agentId: await agentId(c, ref),
			to: opts.to,
			...(opts.interrupt ? { interrupt: true } : {}),
			...(opts.timeoutSeconds !== undefined ? { timeoutMs: opts.timeoutSeconds * 1000 } : {}),
		}),
	);
	if (opts.json) printJson(io, result);
	else io.stdout(`${formatRelease(result)}\n`);
	return 0;
}

export async function acquireCommand(
	io: CliIO,
	ref: string,
	opts: { json: boolean; force?: boolean },
): Promise<number> {
	let result: HandoverAcquireResult;
	try {
		result = await withClient(io, async (c) => {
			const id = await agentId(c, ref);
			// Only for the note below: an older helmd (or a failed fetch) just goes without it.
			const view = (await c.request("lease.status", { agentId: id }).catch(() => undefined))?.leases[0];
			const lease = view?.lease;
			if (!opts.json && view?.role === "viewer" && lease && !lease.released && !view.expired) {
				io.stderr(`${lease.holder} runs ${id}: asking it to hand it over once it is idle (waiting up to 60 s)…\n`);
			}
			// helmd waits up to 60 s for the holder, after a state sync and before its own acquire: the
			// client's default request timeout (30 s) must not end the call first.
			return c.request(
				"handover.acquire",
				{ agentId: id, ...(opts.force ? { force: true } : {}) },
				{ timeoutMs: ACQUIRE_TIMEOUT_MS },
			);
		});
	} catch (error) {
		const refusal = formatAcquireRefusal(error);
		if (refusal === undefined) throw error;
		if (opts.json) printJson(io, { refused: (error as HelmError).data, message: (error as HelmError).message });
		else io.stderr(`${refusal}\n`);
		return 1;
	}
	if (opts.json) printJson(io, result);
	else io.stdout(`${formatAcquire(result)}\n`);
	return result.threads.some((t) => t.status === "blocked") || result.project.status === "missing" ? 2 : 0;
}

function describeLease(v: LeaseView, here: string): string {
	const l = v.lease;
	if (!l) return `${v.agentId}: ${v.role} (no lease)`;
	const who = l.holder === here ? "this machine" : l.holder;
	if (l.released)
		return `${v.agentId}: ${v.role}, released by ${who}${l.handoverTo ? `, handed over to ${l.handoverTo}` : ""}`;
	return `${v.agentId}: ${v.role}, held by ${who} (epoch ${l.epoch}, heartbeat ${formatLocalTime(l.heartbeat)}${v.expired ? ", EXPIRED" : v.expiresAt ? `, expires ${formatLocalTime(v.expiresAt)}` : ""})`;
}

export function formatLeases(r: LeaseStatusResult): string {
	const lines = [`machine ${r.machine}, ${r.mode} mode`];
	if (r.fetchError) lines.push(`fetch failed (${r.fetchError}): as of the last fetch`);
	if (r.leases.length === 0) lines.push("(no agents)");
	for (const v of r.leases) lines.push(describeLease(v, r.machine));
	return lines.join("\n");
}

export async function leaseCommand(
	io: CliIO,
	args: string[],
	opts: { json: boolean; noFetch?: boolean; all?: boolean },
): Promise<number> {
	if (args[0] === "claim") return claimCommand(io, args.slice(1), opts);
	const rest = args[0] === "status" ? args.slice(1) : args;
	if (rest.length > 1) throw new CliError(`usage: ${LEASE_USAGE}`);
	const result = await withClient(io, async (c) =>
		c.request("lease.status", {
			...(rest[0] ? { agentId: await agentId(c, rest[0]) } : {}),
			...(opts.noFetch ? { fetch: false } : {}),
		}),
	);
	if (opts.json) printJson(io, result);
	else io.stdout(`${formatLeases(result)}\n`);
	return 0;
}

export function formatClaims(r: LeaseClaimResult): string {
	if (r.mode === "local")
		return `machine ${r.machine}, local mode (no state remote): every agent runs here, nothing to claim.`;
	const lines = [`machine ${r.machine}:`];
	for (const c of r.claims) {
		if (c.outcome === "claimed") lines.push(`${c.agentId}: claimed (epoch ${c.lease?.lease?.epoch ?? "?"})`);
		else if (c.outcome === "held") lines.push(`${c.agentId}: already held here`);
		else lines.push(`${c.agentId}: refused: ${c.error ?? "?"}`);
	}
	return lines.join("\n");
}

/** `helm lease claim [--all | <agent>…]`: exit 1 when any claim was refused. */
async function claimCommand(io: CliIO, refs: string[], opts: { json: boolean; all?: boolean }): Promise<number> {
	if (opts.all === true ? refs.length > 0 : refs.length === 0) throw new CliError(`usage: ${LEASE_USAGE}`);
	const result = await withClient(io, async (c) => {
		const agentIds = opts.all === true ? [] : await Promise.all(refs.map((ref) => agentId(c, ref)));
		return c.request("lease.claim", opts.all === true ? { all: true } : { agentIds });
	});
	if (opts.json) printJson(io, result);
	else io.stdout(`${formatClaims(result)}\n`);
	return result.claims.some((c) => c.outcome === "refused") ? 1 : 0;
}
