/**
 * `handover.acquire` (portable agents design §2, P0-14): take an agent on this machine, the mirror
 * of `release.ts`.
 *
 * In order:
 *   1. pull the state repo (`helm state sync`), so the agent's records, profile and lease are current;
 *   2. refuse, before the lease is touched, when the agent's profile policy does not allow this
 *      machine (`canRunOn`, fails closed; an agent the sparse set leaves out of this checkout is
 *      refused the same way), or when this machine is not ready for the profile
 *      (`profileReadiness`: secret providers to unlock, logins to make here);
 *   3. take the lease (a CAS by git push; it clears the release's `handoverTo`);
 *   4. find the project here (`resolveProject`: the `config.local.json` map, or the stored path);
 *      a missing one is reported (what to map or clone), one without a remote is a warning;
 *   5. per thread: rebase its paths from the old machine's Helm home, recreate its worktree from the
 *      pushed branch, and rewrite its session header's cwd to the new path (spike P0-13: Pi runs
 *      tools in the header's cwd). A thread whose project or worktree cannot be made here is
 *      `blocked`: it stays paused with the reason in the result;
 *   6. restore the waiting messages from `agents/<id>/handover.json` and delete it;
 *   7. index the agent's sessions again (`history.db` never travels), sync the state repo;
 *   8. resume the threads paused for the handover with a `[helm]` note that they moved machines,
 *      start what waits, and run the scheduler once (an overdue schedule fires once, not once per
 *      missed run; one whose message already waits is not fired again).
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type {
	HandoverAcquireParams,
	HandoverAcquireResult,
	HandoverAcquireThread,
	HandoverProject,
} from "../../protocol/handover.ts";
import { ErrorCode, HelmError, invalidState, notFound } from "../../protocol/errors.ts";
import type { Agent, Thread } from "../../protocol/model.ts";
import { canRunOn, describeMachinePolicy, MAIN_PROFILE_ID } from "../../protocol/profiles.ts";
import { rewriteSessionCwd } from "../../pi-child/session-cwd.ts";
import { isStateRepo, type StateContext, stateSync } from "../../state/git.ts";
import type { ExcludedAgent } from "../../state/sparse.ts";
import { loadLocalConfig } from "../../store/config.ts";
import { readJson } from "../../store/fs.ts";
import { readProfiles } from "../../store/profiles.ts";
import type { DaemonContext } from "../context.ts";
import { historyOf } from "../history/index.ts";
import { leaseService } from "../lease/gate.ts";
import { mailService } from "../mail/gate.ts";
import { type ProjectResolution, resolveProject } from "../projects.ts";
import { profileReadiness } from "../profiles/secrets.ts";
import { secretsRegistryOf } from "../secrets/index.ts";
import { backgroundOf, schedulerOf } from "../supervisor/index.ts";
import type { PendingState } from "../supervisor/pending.ts";
import type { Supervisor } from "../supervisor/supervisor.ts";
import { describeSeed, seedWorktree } from "../supervisor/worktree-seed.ts";
import { recreateWorktree } from "../supervisor/worktrees.ts";
import { type HandoverFile, handoverFilePath } from "./release.ts";

export interface AcquireDeps {
	ctx: DaemonContext;
	supervisor: Supervisor;
	env: NodeJS.ProcessEnv;
}

/** The `[helm]` note a resumed thread gets. */
export function movedNote(from: string | undefined, to: string, cwd: string): string {
	return `[helm] This conversation moved from machine ${from ?? "another machine"} to machine ${to} (a handover), and your run was paused for it. Paths on this machine may differ from the ones above: your working directory is now ${cwd}. Continue where you left off.`;
}

export async function acquireAgent(deps: AcquireDeps, params: HandoverAcquireParams): Promise<HandoverAcquireResult> {
	const { ctx, supervisor, env } = deps;
	const log = ctx.log.child("handover");
	const agentId = params.agentId;
	const leases = leaseService(ctx);
	if (!leases) throw new HelmError(ErrorCode.Unavailable, "leases are not loaded in this helmd");
	const here = leases.machine.id;
	if (leases.getMode() === "local" || !isStateRepo(ctx.paths.home)) {
		throw invalidState(
			"this machine has no state remote, so there is nothing to acquire from: run `helm state clone <url>` (or `helm state init --remote <url>`) first",
		);
	}
	const stateCtx: StateContext = { home: ctx.paths.home, env, machine: leases.machine };

	supervisor.beginAcquire(agentId);
	let leaseTaken = false;
	try {
		// 1. Pull.
		const before = await stateSync(stateCtx, { message: `helm acquire ${agentId}: pull on ${here}` });
		if (!before.remote) throw invalidState("the state repo has no remote; there is nothing to acquire from");
		await leases.refresh().catch(() => undefined);

		// 2. Refusals.
		const agent = await assertMayAcquire(ctx, env, agentId, before.exclusions.agents);
		const file = handoverFilePath(ctx, agentId);
		const handover = readJson<HandoverFile>(file);
		const previous = leases.view(agentId);
		if (previous.role === "holder" && !handover) throw invalidState(`agent ${agentId} already runs on this machine`);

		// 3. Lease.
		const warnings: string[] = [];
		const handedTo = previous.lease?.released ? previous.lease.handoverTo : undefined;
		if (handedTo && handedTo !== here) warnings.push(`the release handed ${agentId} to ${handedTo}, not to ${here}`);
		const taken = await leases.acquire(agentId, params.force ? { force: true } : {});
		leaseTaken = true;
		const from =
			handover?.from ??
			(previous.lease && previous.lease.holder !== here ? previous.lease.holder : undefined) ??
			taken.tookOverFrom;

		// 4. Project.
		const local = loadLocalConfig(ctx.paths.configLocal).config;
		const projectsRoot = ctx.config().projects.root;
		const oldProjectDir = handover?.projectDir ?? agent.projectDir;
		const projectRemote = handover?.projectRemote ?? handover?.branches.find((b) => b.remote)?.remote;
		const resolution = resolveProject({
			...(oldProjectDir ? { projectDir: oldProjectDir } : {}),
			...(projectRemote ? { remote: projectRemote } : {}),
			...(local.projects ? { projects: local.projects } : {}),
			projectsRoot,
		});
		const project = projectOf(resolution);
		if (resolution.status === "ok" && resolution.dir !== agent.projectDir) {
			ctx.store.saveAgent({ ...agent, projectDir: resolution.dir });
		}
		if (resolution.status === "missing" || resolution.status === "no-remote") warnings.push(resolution.message);

		// 5. Threads.
		const oldHome = handover?.home ?? oldHomeOf(agentId, ctx.store.getThread(agent.threadId)?.sessionFile);
		const rebase = (path: string): string => rebaseUnder(path, oldHome, ctx.paths.home);
		const projectDir = resolution.status === "ok" ? resolution.dir : undefined;
		const threads: HandoverAcquireThread[] = [];
		for (const thread of ctx.store.listThreads({ agentId })) {
			if (thread.state === "archived") continue;
			const out = await acquireThread(deps, thread, {
				rebase,
				oldProjectDir,
				projectDir,
				resolution,
				branchRemote: handover?.branches.find((b) => b.threadId === thread.id)?.remote,
				projects: local.projects,
				projectsRoot,
			});
			if (out.error) warnings.push(`${thread.id}: ${out.error}`);
			threads.push(out);
		}

		// 6. Waiting messages.
		let pendingMessages = 0;
		if (handover) {
			const pending: Record<string, PendingState> = handover.pending ?? {};
			pendingMessages = Object.values(pending).reduce(
				(n, p) => n + p.inbox.length + p.deferred.length + p.reports.length,
				0,
			);
			await supervisor.restorePending(pending);
			backgroundOf(ctx)?.adopt(agentId, handover.background ?? []);
			mailService(ctx)?.adoptEntries(agentId, handover.mail);
			rmSync(file, { force: true });
		}

		// 7. History and state.
		historyOf(ctx)?.rebuildAgent(agentId);
		let after = { pushed: 0, pulled: 0 };
		try {
			const synced = await stateSync(stateCtx, { message: `helm acquire ${agentId}: ${from ?? "?"} -> ${here}` });
			after = { pushed: synced.pushed, pulled: synced.pulled };
		} catch (error) {
			warnings.push(`state sync after the acquire failed (it runs again later): ${errorText(error)}`);
		}

		// 8. Resume.
		const blocked = new Set(threads.filter((t) => t.status === "blocked").map((t) => t.threadId));
		const pausedHere = ctx.store
			.listThreads({ agentId })
			.filter((t) => t.pause?.reason === "restart" || t.pausedForRestart)
			.map((t) => t.id);
		const toResume = [...new Set([...(handover?.paused ?? []), ...pausedHere])].filter((id) => !blocked.has(id));
		const cwdOf = new Map(threads.map((t) => [t.threadId, t.cwd]));
		const resumed = await supervisor.finishAcquire(agentId, {
			resume: toResume,
			note: (id) => movedNote(from, here, cwdOf.get(id) ?? ""),
		});
		for (const t of threads) if (resumed.includes(t.threadId)) t.status = "resumed";
		// A command its last machine did not hand over (it was taken without a handover) is reported lost.
		backgroundOf(ctx)?.reportMissing(agentId);
		await schedulerOf(ctx)?.tick();
		// Messages forwarded to the agent while it moved: take them from its inbox now.
		mailService(ctx)?.poke();

		log.info(
			`acquired ${agentId} from ${from ?? "?"}: project ${project.status}, ${resumed.length} resumed, ${blocked.size} blocked, ${pendingMessages} waiting message(s)`,
		);
		const result: HandoverAcquireResult = {
			agentId,
			to: here,
			lease: taken.view,
			project,
			threads,
			resumed,
			pendingMessages,
			state: { pushed: before.pushed + after.pushed, pulled: before.pulled + after.pulled },
			warnings,
		};
		if (from) result.from = from;
		if (taken.tookOverFrom) result.tookOverFrom = taken.tookOverFrom;
		return result;
	} catch (error) {
		if (leaseTaken) {
			// Past the lease the agent is this machine's: what was done stays; start what can run.
			log.error(`acquire of ${agentId}: a step after taking the lease failed`, error);
			await supervisor.finishAcquire(agentId, {});
		} else {
			await supervisor.finishAcquire(agentId, { cancelled: true });
		}
		throw error;
	}
}

function projectOf(resolution: ProjectResolution): HandoverProject {
	switch (resolution.status) {
		case "ok":
			return { status: "ok", dir: resolution.dir, ...(resolution.remote ? { remote: resolution.remote } : {}) };
		case "missing":
			return {
				status: "missing",
				remote: resolution.remote,
				cloneUrl: resolution.cloneUrl,
				...(resolution.suggestedDir ? { suggestedDir: resolution.suggestedDir } : {}),
				message: resolution.message,
			};
		case "no-remote":
			return { status: "no-remote", ...(resolution.dir ? { dir: resolution.dir } : {}), message: resolution.message };
		case "none":
			return { status: "none" };
	}
}

/** The old machine's Helm home, from a session path `<home>/agents/<id>/sessions/…` (handover files before `home`). */
function oldHomeOf(agentId: string, sessionFile: string | undefined): string | undefined {
	if (!sessionFile) return undefined;
	const marker = `${sep}agents${sep}${agentId}${sep}`;
	const at = sessionFile.lastIndexOf(marker);
	return at > 0 ? sessionFile.slice(0, at) : undefined;
}

/** `path` under `from` moved under `to`; anything else unchanged. */
function rebaseUnder(path: string, from: string | undefined, to: string): string {
	if (!from || from === to) return path;
	const rel = relative(from, path);
	if (rel === "") return to;
	if (rel.startsWith("..") || isAbsolute(rel)) return path;
	return join(to, rel);
}

/** `path` under `from` moved under `to`, or undefined when it is not under `from`. */
function moveUnder(path: string, from: string, to: string): string | undefined {
	const rel = relative(from, path);
	if (rel === "") return to;
	if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return join(to, rel);
}

interface ThreadContext {
	rebase(path: string): string;
	oldProjectDir: string | undefined;
	projectDir: string | undefined;
	resolution: ProjectResolution;
	branchRemote: string | undefined;
	projects: Record<string, string> | undefined;
	projectsRoot: string;
}

/**
 * Make one thread runnable here: its paths, its worktree, its session's header cwd. Never throws:
 * what cannot be done is the thread's `error` (status `blocked`).
 */
async function acquireThread(deps: AcquireDeps, thread: Thread, tc: ThreadContext): Promise<HandoverAcquireThread> {
	const { ctx, supervisor } = deps;
	const patch: Partial<Thread> = {};
	const sessionFile = tc.rebase(thread.sessionFile);
	if (sessionFile !== thread.sessionFile) patch.sessionFile = sessionFile;
	let cwd = tc.rebase(thread.cwd);
	const out: HandoverAcquireThread = { threadId: thread.id, status: "ready", cwd };
	const blocked = (error: string): HandoverAcquireThread => {
		if (Object.keys(patch).length > 0) supervisor.updateThread(thread.id, patch);
		out.status = "blocked";
		out.error = error;
		return out;
	};

	const wt = thread.worktree;
	if (wt) {
		out.branch = wt.branch;
		// The repository: the agent's project, or another checkout the thread was started in.
		let repo: string | undefined;
		if (tc.oldProjectDir && (wt.repo === tc.oldProjectDir || wt.repo === tc.rebase(tc.oldProjectDir))) {
			if (!tc.projectDir) return blocked(projectProblem(tc.resolution));
			repo = tc.projectDir;
		} else {
			const other = resolveProject({
				projectDir: tc.rebase(wt.repo),
				...(tc.branchRemote ? { remote: tc.branchRemote } : {}),
				...(tc.projects ? { projects: tc.projects } : {}),
				projectsRoot: tc.projectsRoot,
			});
			if (other.status !== "ok") return blocked(projectProblem(other));
			repo = other.dir;
		}
		const path = tc.rebase(wt.path);
		// One the other machine had not made yet is made here when the thread starts.
		if (!thread.worktreePending) {
			try {
				const made = await recreateWorktree({ repo, path, branch: wt.branch });
				if (made.created) {
					out.worktreeCreated = true;
					const seeded = await seedWorktree({ source: repo, dest: path });
					if (seeded.length > 0) ctx.log.info(`worktree ${path}: ${describeSeed(seeded)}`);
				}
				if (made.warning) out.error = made.warning;
			} catch (error) {
				return blocked(`cannot recreate the worktree of ${wt.branch}: ${errorText(error)}`);
			}
		}
		if (path !== wt.path || repo !== wt.repo) patch.worktree = { ...wt, path, repo };
		cwd = moveUnder(thread.cwd, wt.path, path) ?? cwd;
	} else if (tc.oldProjectDir && moveUnder(thread.cwd, tc.oldProjectDir, tc.oldProjectDir) !== undefined) {
		// Works in the project itself (no worktree).
		if (!tc.projectDir) return blocked(projectProblem(tc.resolution));
		cwd = moveUnder(thread.cwd, tc.oldProjectDir, tc.projectDir) ?? tc.projectDir;
	}
	out.cwd = cwd;
	if (cwd !== thread.cwd) patch.cwd = cwd;
	if (!thread.worktreePending && !existsSync(cwd)) {
		// A scratch directory (a thread without a project) is empty by design: make it again.
		if (moveUnder(cwd, ctx.paths.worktreesDir, ctx.paths.worktreesDir) !== undefined) {
			mkdirSync(cwd, { recursive: true });
		} else return blocked(`its working directory ${cwd} does not exist on this machine`);
	}
	if (Object.keys(patch).length > 0) supervisor.updateThread(thread.id, patch);
	if (existsSync(sessionFile)) {
		try {
			rewriteSessionCwd(sessionFile, cwd);
		} catch (error) {
			return blocked(`cannot rewrite the working directory of its session ${sessionFile}: ${errorText(error)}`);
		}
	}
	return out;
}

function projectProblem(resolution: ProjectResolution): string {
	switch (resolution.status) {
		case "missing":
		case "no-remote":
			return resolution.message;
		case "none":
			return "its project is not known on this machine";
		case "ok":
			return "";
	}
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Refuse, before any lease moves, when this machine may not run `agentId`: its checkout leaves the
 * agent out, it is unknown or archived, its profile's policy excludes this machine, or the profile's
 * secrets and logins are not ready here. Call after a pull (`excludedAgents`: its exclusions). The agent.
 */
export async function assertMayAcquire(
	ctx: DaemonContext,
	env: NodeJS.ProcessEnv,
	agentId: string,
	excludedAgents: ExcludedAgent[],
): Promise<Agent> {
	const here = leaseService(ctx)?.machine.id ?? "";
	const excluded = excludedAgents.find((a) => a.id === agentId);
	if (excluded) {
		throw new HelmError(
			ErrorCode.InvalidState,
			`agent ${agentId} cannot run on this machine (${here}): ${excluded.reason}`,
			{ reason: "policy", agentId, profile: excluded.profile, machine: here },
		);
	}
	const agent = ctx.store.reloadAgent(agentId);
	if (!agent) throw notFound(`agent ${agentId} (not in the state repo)`);
	if (agent.state === "archived") throw invalidState(`agent ${agentId} is archived`);
	const profileId = agent.profile ?? MAIN_PROFILE_ID;
	const profile = readProfiles(ctx.paths).profiles.find((p) => p.id === profileId);
	if (!canRunOn(profile, here)) {
		throw new HelmError(
			ErrorCode.InvalidState,
			profile
				? `the profile ${profile.name} of agent ${agentId} may run ${describeMachinePolicy(profile.machinePolicy)}, not on ${here}`
				: `the profile ${profileId} of agent ${agentId} is not known on this machine; refusing to acquire it`,
			{ reason: "policy", agentId, profile: profileId, machine: here },
		);
	}
	if (profile) {
		const problems = await profileReadiness(ctx, secretsRegistryOf(ctx), profile, env);
		if (problems.length > 0) {
			throw new HelmError(
				ErrorCode.InvalidState,
				`this machine is not ready for the profile ${profile.name} of agent ${agentId}; fix this here first: ${problems.join("; ")}`,
				{ reason: "not-ready", agentId, profile: profileId, machine: here, problems },
			);
		}
	}
	return agent;
}
