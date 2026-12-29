/**
 * `handover.release` (portable agents design §2, P0-11): hand an agent from this machine to another.
 *
 * In order, stopping at the first failure (and putting back what it did, so the agent runs here again):
 *   1. refuse when the agent's profile policy does not allow the target machine (`canRunOn`, fails
 *      closed), when there is no state remote (leases are `local`), or when this machine does not run it;
 *   2. quiesce: no new turn starts, running turns pause at their next step boundary (`interrupt`:
 *      are stopped now; still running at `timeoutMs`: stopped), the agent's Pi processes stop;
 *   3. `wip:` commit each thread worktree's uncommitted changes and push its branch to the project's
 *      remote (a project without a remote is a warning: that branch stays on this machine);
 *   4. move the waiting messages (`agents/<id>/pending/`, machine-local) into `agents/<id>/handover.json`;
 *   5. `helm state sync`;
 *   6. release the lease with `handoverTo` (from then on the lease gate keeps the agent off this
 *      machine until it is acquired back);
 *   7. clear the secrets cache (values resolved for the agent's profile do not outlive the handover).
 *
 * The target's acquire (P0-14) reads `handover.json`, restores the messages, and resumes the
 * threads paused here (`pause.reason: "restart"`).
 */

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HandoverBranch, HandoverReleaseParams, HandoverReleaseResult } from "../../protocol/handover.ts";
import { ErrorCode, HelmError, invalidState, notFound } from "../../protocol/errors.ts";
import { canRunOn, describeMachinePolicy, MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import { isStateRepo, stateSync } from "../../state/git.ts";
import { writeJsonAtomic } from "../../store/fs.ts";
import { readProfiles } from "../../store/profiles.ts";
import type { DaemonContext } from "../context.ts";
import { leaseService } from "../lease/gate.ts";
import { mailService } from "../mail/gate.ts";
import type { DeliveredEntry } from "../mail/service.ts";
import { normalizeRemote, projectRemoteOf } from "../projects.ts";
import { secretsRegistryOf } from "../secrets/index.ts";
import type { BackgroundEntry } from "../supervisor/background.ts";
import { backgroundOf } from "../supervisor/index.ts";
import type { PendingState } from "../supervisor/pending.ts";
import type { Supervisor } from "../supervisor/supervisor.ts";
import { git, pushBranch, pushRemoteName, wipCommit } from "../supervisor/worktrees.ts";

/** How long running turns get to reach a step boundary (default). */
export const DEFAULT_RELEASE_TIMEOUT_MS = 90_000;

/** `agents/<id>/handover.json`: what the releasing machine hands the target (tracked in the state repo). */
export interface HandoverFile {
	version: 1;
	agentId: string;
	from: string;
	to: string;
	at: string;
	/** Waiting messages by thread id (`PendingState` of each thread that had any). */
	pending: Record<string, PendingState>;
	/** Threads paused for the handover: the target resumes them. */
	paused: string[];
	branches: HandoverBranch[];
	/** The releasing machine's Helm home: paths in the agent's records under it are rebased on the target. */
	home?: string;
	/** The agent's `projectDir` there and its normalized remote, so the target can find its checkout. */
	projectDir?: string;
	projectRemote?: string;
	/**
	 * Forwarded messages this machine delivered (mail ledger entries by mail id): the target does not
	 * deliver them again if they are still in the agent's inbox.
	 */
	mail?: Record<string, DeliveredEntry>;
	/** Background commands the target starts again. */
	background?: BackgroundEntry[];
}

export function handoverFilePath(ctx: DaemonContext, agentId: string): string {
	return join(ctx.store.agentPaths(agentId).dir, "handover.json");
}

export interface ReleaseDeps {
	ctx: DaemonContext;
	supervisor: Supervisor;
	env: NodeJS.ProcessEnv;
}

export async function releaseAgent(deps: ReleaseDeps, params: HandoverReleaseParams): Promise<HandoverReleaseResult> {
	const { ctx, supervisor } = deps;
	const log = ctx.log.child("handover");
	const agentId = params.agentId;
	const to = params.to.trim();
	const agent = ctx.store.getAgent(agentId);
	if (!agent) throw notFound(`agent ${agentId}`);
	if (agent.state === "archived") throw invalidState(`agent ${agentId} is archived`);
	const leases = leaseService(ctx);
	if (!leases) throw new HelmError(ErrorCode.Unavailable, "leases are not loaded in this helmd");
	const from = leases.machine.id;
	if (!to) throw new HelmError(ErrorCode.InvalidParams, "to: name the machine to hand the agent to");
	if (to === from) throw invalidState(`agent ${agentId} already runs on this machine (${from})`);

	// 1. Refusals, before anything changes.
	const profileId = agent.profile ?? MAIN_PROFILE_ID;
	const profile = readProfiles(ctx.paths).profiles.find((p) => p.id === profileId);
	if (!canRunOn(profile, to)) {
		throw new HelmError(
			ErrorCode.InvalidState,
			profile
				? `the profile ${profile.name} of agent ${agentId} may run ${describeMachinePolicy(profile.machinePolicy)}, not on ${to}`
				: `the profile ${profileId} of agent ${agentId} is not known on this machine; refusing to hand it to ${to}`,
			{ reason: "policy", agentId, profile: profileId, machine: to },
		);
	}
	if (leases.getMode() === "local" || !isStateRepo(ctx.paths.home)) {
		throw invalidState(
			"this machine has no state remote, so no other machine can take the agent: run `helm state init --remote <url>` first",
		);
	}
	if (supervisor.isHandingOver(agentId)) throw invalidState(`agent ${agentId} is already being handed over`);
	supervisor.assertRunsHere(agentId, "hand it over");
	if (leases.view(agentId).role !== "holder") {
		// Never leased (or released without a handover): take it, so the release below is fenced.
		await leases.acquire(agentId);
	}

	// 2. Quiesce.
	const warnings: string[] = [];
	let paused: string[];
	try {
		paused = await supervisor.quiesceAgent(agentId, {
			...(params.interrupt ? { interrupt: true } : {}),
			timeoutMs: params.timeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS,
		});
	} catch (err) {
		supervisor.endHandover(agentId, { cancelled: true });
		throw err;
	}

	let taken: Record<string, PendingState> | undefined;
	const file = handoverFilePath(ctx, agentId);
	try {
		// Background commands end here and start again on the target; one that must not run twice is
		// reported to its thread instead, with the waiting messages below.
		const background = (await backgroundOf(ctx)?.suspend(agentId)) ?? [];

		// 3. Thread branches.
		const branches: HandoverBranch[] = [];
		for (const thread of ctx.store.listThreads({ agentId, includeArchived: true })) {
			const wt = thread.worktree;
			// A worktree that was not made yet has no branch: the target makes it.
			if (!wt || thread.worktreePending || thread.state === "archived") continue;
			branches.push(await releaseBranch(thread.id, wt, from, warnings));
		}

		// 4. Waiting messages. A forwarded message in delivery lands first; then what this machine
		// delivered of the agent's inbox goes along, so the target does not deliver it again.
		const delivered = await mailService(ctx)?.handoverEntries(agentId);
		taken = await supervisor.takePending(agentId);
		const pendingMessages = Object.values(taken).reduce(
			(n, p) => n + p.inbox.length + p.deferred.length + p.reports.length,
			0,
		);
		const handover: HandoverFile = {
			version: 1,
			agentId,
			from,
			to,
			at: new Date(ctx.clock.now()).toISOString(),
			pending: taken,
			paused,
			branches,
			home: ctx.paths.home,
			...(delivered && Object.keys(delivered).length > 0 ? { mail: delivered } : {}),
		};
		if (background.length > 0) handover.background = background;
		if (agent.projectDir) {
			handover.projectDir = agent.projectDir;
			const projectRemote = projectRemoteOf(agent.projectDir);
			if (projectRemote) handover.projectRemote = projectRemote;
		}
		writeJsonAtomic(file, handover);

		// 5. State sync.
		const sync = await stateSync(
			{ home: ctx.paths.home, env: deps.env, machine: leases.machine },
			{ message: `helm handover ${agentId}: ${from} -> ${to}` },
		);
		if (!sync.remote) throw invalidState("the state repo has no remote; the agent cannot be handed over");

		// 6. Lease.
		const lease = await leases.release(agentId, { handoverTo: to });
		supervisor.endHandover(agentId, { cancelled: false });
		backgroundOf(ctx)?.moved(agentId);

		// 7. Secrets.
		secretsRegistryOf(ctx)?.clearCaches();

		log.info(
			`handed ${agentId} to ${to}: ${paused.length} paused, ${branches.filter((b) => b.pushed).length}/${branches.length} branch(es) pushed, ${pendingMessages} waiting message(s)`,
		);
		return {
			agentId,
			from,
			to,
			lease,
			paused,
			branches,
			pendingMessages,
			state: { pushed: sync.pushed, pulled: sync.pulled },
			warnings,
		};
	} catch (err) {
		log.warn(`handover of ${agentId} to ${to} failed, it runs here again: ${errorText(err)}`);
		if (taken) await supervisor.restorePending(taken);
		if (existsSync(file)) rmSync(file, { force: true });
		supervisor.endHandover(agentId, { cancelled: true });
		throw err;
	}
}

/** `wip:` commit and push one thread branch. A push that fails throws (the handover stops). */
async function releaseBranch(
	threadId: string,
	wt: { path: string; branch: string; repo: string },
	from: string,
	warnings: string[],
): Promise<HandoverBranch> {
	const out: HandoverBranch = { threadId, branch: wt.branch, wip: false, pushed: false };
	if (!existsSync(wt.path)) {
		out.warning = `worktree ${wt.path} is gone; branch ${wt.branch} not pushed`;
		warnings.push(`${threadId}: ${out.warning}`);
		return out;
	}
	const wip = await wipCommit(wt.path, `wip: handover of ${threadId} from ${from}`);
	if (wip) out.wip = true;
	const remote = await pushRemoteName(wt.repo);
	if (!remote) {
		out.commit = await git(wt.path, ["rev-parse", "HEAD"]);
		out.warning = `project ${wt.repo} has no remote; branch ${wt.branch} stays on this machine`;
		warnings.push(`${threadId}: ${out.warning}`);
		return out;
	}
	// As configured (before insteadOf rewriting): the project's identity on every machine.
	const url =
		(await git(wt.repo, ["config", "--get", `remote.${remote}.url`]).catch(() => "")) ||
		(await git(wt.repo, ["remote", "get-url", remote]).catch(() => ""));
	const normalized = normalizeRemote(url);
	if (normalized) out.remote = normalized;
	try {
		out.commit = await pushBranch(wt.repo, remote, wt.branch);
	} catch (err) {
		throw new HelmError(
			ErrorCode.Unavailable,
			`cannot push ${wt.branch} of ${threadId} to ${remote}: ${errorText(err)}`,
			{ threadId, branch: wt.branch },
		);
	}
	out.pushed = true;
	return out;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
