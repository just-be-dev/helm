/**
 * `helm state init|clone|status|sync`: the state repo that carries agents between machines
 * (portable agents design §6; src/state/). Runs git directly in Helm's home; helmd is
 * involved only in `init`'s lease claim, and only when it runs (`lease.claim`).
 *
 *   helm state init [--remote <url>]   make ~/.helm a state repo in place (first machine); with a remote,
 *                                      claim the lease of every agent here
 *   helm state clone <url> [--force]   join an existing one (another machine), then fetch the leases
 *   helm state status                  branch, remote, ahead/behind, pending changes, what is left out here
 *   helm state sync                    commit, merge the remote's changes, push
 */

import { existsSync, readdirSync } from "node:fs";
import { systemClock } from "../daemon/clock.ts";
import { fetchLeases } from "../daemon/lease/refs.ts";
import { LeaseService } from "../daemon/lease/service.ts";
import { socketAlive } from "../daemon/lock.ts";
import { createMemoryLogger } from "../daemon/log.ts";
import type { LeaseClaim, LeaseClaimResult } from "../protocol/lease.ts";
import { agentPaths, type HelmPaths } from "../store/paths.ts";
import { ensureMachine } from "../store/machine.ts";
import { StateError, type StateContext, stateClone, stateInit, stateStatus, stateSync } from "../state/git.ts";
import type { Exclusions } from "../state/sparse.ts";
import { formatClaims } from "./handover.ts";
import { type CliIO, CliError, cliPaths, printJson } from "./io.ts";
import { withClient } from "./machines.ts";

export const STATE_USAGE = "helm state init [--remote <url>] | clone <url> [--force] | status | sync [--json]";

export interface StateCommandOptions {
	json: boolean;
	remote?: string;
	force: boolean;
}

export async function stateCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	options: StateCommandOptions,
): Promise<number> {
	const paths = cliPaths(io);
	// machine.json is normally written by helmd at start; a machine that has never run helmd gets
	// its identity here (the same function, so the id is the one helmd would pick).
	const ctx: StateContext = { home: paths.home, env: io.env, machine: ensureMachine(paths.machine) };
	const expect = (n: number) => {
		if (args.length !== n) throw new CliError(`usage: ${STATE_USAGE}`);
	};
	try {
		switch (action) {
			case "init": {
				expect(0);
				const result = await stateInit(ctx, options.remote !== undefined ? { remote: options.remote } : {});
				// With a remote, this machine takes the lease of every agent it has, so a machine that joins
				// later finds them held here instead of free (a free agent runs nowhere on a shared home).
				const leases = result.remote !== undefined ? await claimLocalAgents(io, ctx, paths) : undefined;
				if (options.json) return json(io, { ...result, ...(leases ? { leases } : {}) });
				io.stdout(
					`${result.created ? "Made" : "Refreshed"} the state repo in ${ctx.home} (machine ${ctx.machine.id}): ` +
						`${result.commit.files} files committed.\n`,
				);
				io.stdout(
					result.remote
						? `Remote: ${result.remote}. Run \`helm state sync\` to push.\n`
						: "No remote yet: `helm state init --remote <url>` adds one.\n",
				);
				printUntracked(io, result.commit.untracked);
				printExclusions(io, result.exclusions);
				if (leases) io.stdout(`Leases: ${formatClaims(leases)}\n`);
				return leases?.claims.some((c) => c.outcome === "refused") ? 1 : 0;
			}
			case "clone": {
				expect(1);
				if (!options.force && (await socketAlive(paths.socket))) {
					throw new CliError(
						"helmd is running: stop it first (`helm daemon stop`), so it does not overwrite what the clone brings, or pass --force.",
					);
				}
				const result = await stateClone(ctx, args[0] as string);
				// The leases before anything else: helmd starts from the last fetch, and an agent whose lease
				// it has not seen looks free (it then stays inert here, but `helm lease` would mislead).
				let leaseFetchError: string | undefined;
				if (!result.empty) {
					try {
						await fetchLeases(ctx);
					} catch (error) {
						leaseFetchError = (error as Error).message;
					}
				}
				if (options.json) return json(io, { ...result, ...(leaseFetchError ? { leaseFetchError } : {}) });
				if (leaseFetchError)
					io.stderr(
						`helm: could not fetch the leases (${leaseFetchError}); helmd fetches them on its first heartbeat.\n`,
					);
				io.stdout(
					result.empty
						? `${ctx.home} now tracks ${result.remote}, which is empty: \`helm state sync\` pushes this machine's state.\n`
						: `${ctx.home} now has the state from ${result.remote}. Local files were kept; \`helm state sync\` adds them.\n`,
				);
				printExclusions(io, result.exclusions);
				return 0;
			}
			case "status":
			case undefined: {
				expect(0);
				const status = await stateStatus(ctx);
				if (options.json) return json(io, status);
				if (!status.initialized) {
					io.stdout(`${ctx.home} is not a state repo. \`helm state init\` or \`helm state clone <url>\`.\n`);
					return 0;
				}
				io.stdout(`State repo ${status.home} on branch ${status.branch ?? "?"}, machine ${status.machine}\n`);
				if (status.remote === undefined) io.stdout("Remote: none (`helm state init --remote <url>`)\n");
				else
					io.stdout(
						`Remote: ${status.remote} (ahead ${status.ahead ?? 0}, behind ${status.behind ?? 0} as of the last sync)\n`,
					);
				io.stdout(
					status.changes.length === 0
						? "No local changes.\n"
						: `${status.changes.length} changed files not yet synced.\n`,
				);
				if (status.exclusions) printExclusions(io, status.exclusions);
				return 0;
			}
			case "sync": {
				expect(0);
				const result = await stateSync(ctx);
				if (options.json) return json(io, result);
				const parts = [`committed ${result.commit.files} files`];
				if (result.remote) parts.push(`pulled ${result.pulled} commits`, `pushed ${result.pushed}`);
				else parts.push("no remote to push to");
				io.stdout(`Synced: ${parts.join(", ")}.\n`);
				printUntracked(io, result.commit.untracked);
				printExclusions(io, result.exclusions);
				return 0;
			}
			default:
				throw new CliError(`unknown state command "${action}"\nusage: ${STATE_USAGE}`);
		}
	} catch (error) {
		if (error instanceof StateError) throw new CliError(error.message);
		throw error;
	}
}

/**
 * Claim the lease of every agent in this home for this machine (`helm state init` with a remote).
 * Through helmd when it runs (so it acts on the claims at once), else directly over git.
 */
async function claimLocalAgents(io: CliIO, ctx: StateContext, paths: HelmPaths): Promise<LeaseClaimResult> {
	if (await socketAlive(paths.socket)) return withClient(io, (c) => c.request("lease.claim", { all: true }));
	const service = new LeaseService({
		home: ctx.home,
		env: ctx.env,
		machine: ctx.machine,
		clock: systemClock,
		log: createMemoryLogger(),
	});
	const ids = existsSync(paths.agentsDir)
		? readdirSync(paths.agentsDir)
				.filter((id) => existsSync(agentPaths(paths, id).agentJson))
				.sort()
		: [];
	const { mode } = await service.refresh();
	const claims: LeaseClaim[] = [];
	for (const agentId of ids) {
		const before = service.view(agentId).role;
		try {
			const lease = await service.claim(agentId);
			claims.push({ agentId, outcome: mode === "local" || before === "holder" ? "held" : "claimed", lease });
		} catch (error) {
			claims.push({ agentId, outcome: "refused", error: (error as Error).message });
		}
	}
	return { machine: ctx.machine.id, mode, claims };
}

function json(io: CliIO, value: unknown): number {
	printJson(io, value);
	return 0;
}

function printUntracked(io: CliIO, paths: string[]): void {
	if (paths.length === 0) return;
	io.stdout(`Taken out of the repo (they never travel; the files stay here):\n  ${paths.join("\n  ")}\n`);
}

function printExclusions(io: CliIO, exclusions: Exclusions): void {
	if (exclusions.agents.length === 0 && exclusions.profiles.length === 0) return;
	io.stdout("Not on this machine (profile policy):\n");
	for (const a of exclusions.agents) io.stdout(`  agent ${a.id}: ${a.reason}\n`);
	for (const p of exclusions.profiles) io.stdout(`  profile ${p.id} (secret references): ${p.reason}\n`);
}
