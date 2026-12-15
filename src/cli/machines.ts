/**
 * `helm machines [list] | rename <name> | purge <machine>`: the machines Helm knows of.
 *
 * There is no machine registry: a machine is known from this machine's `machine.json`, the lease
 * holders and handover targets (`lease.status`), and the profile machine policies (`profile.list`).
 * `rename` changes this machine's display name (its id never changes). `purge` forgets another
 * machine: it is removed from every profile's allow-list; refused while it holds an unreleased lease.
 */

import type { HelmClient } from "../client/index.ts";
import type { LeaseStatusResult } from "../protocol/lease.ts";
import type { Machine } from "../protocol/machine.ts";
import type { ProfileInfo } from "../protocol/profiles.ts";
import { renameMachine } from "../store/machine.ts";
import { CliError, type CliIO, cliPaths, connectCli, printJson } from "./io.ts";

export const MACHINES_USAGE = "helm machines [list] | rename <new name…> | purge <machine> [--json]";

export interface KnownMachine {
	id: string;
	/** This machine (helmd's `machine.json`). */
	current: boolean;
	name?: string;
	platform?: string;
	/** Agents whose unreleased lease this machine holds. */
	holds: string[];
	/** Agents handed over to it and not taken yet. */
	handedOver: string[];
	/** Profiles whose policy names it. */
	profiles: string[];
}

export async function withClient<T>(io: CliIO, fn: (client: HelmClient) => Promise<T>): Promise<T> {
	const client = await connectCli(io);
	try {
		return await fn(client);
	} finally {
		await client.close();
	}
}

/** Every machine named by this machine, the leases and the profile policies. */
export function knownMachines(self: Machine, leases: LeaseStatusResult, profiles: ProfileInfo[]): KnownMachine[] {
	const byId = new Map<string, KnownMachine>();
	const get = (id: string): KnownMachine => {
		let m = byId.get(id);
		if (!m) {
			m = { id, current: false, holds: [], handedOver: [], profiles: [] };
			byId.set(id, m);
		}
		return m;
	};
	Object.assign(get(self.id), { current: true, name: self.name, platform: self.platform });
	for (const view of leases.leases) {
		const lease = view.lease;
		if (!lease) continue;
		if (!lease.released) get(lease.holder).holds.push(view.agentId);
		else get(lease.holder);
		if (lease.released && lease.handoverTo) get(lease.handoverTo).handedOver.push(view.agentId);
	}
	for (const p of profiles) for (const id of p.machinePolicy?.machines ?? []) get(id).profiles.push(p.id);
	return [...byId.values()].sort((a, b) => Number(b.current) - Number(a.current) || a.id.localeCompare(b.id));
}

export function formatMachine(m: KnownMachine): string {
	const head = `${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}${m.platform ? ` ${m.platform}` : ""}${m.current ? " [this machine]" : ""}`;
	const lines = [head];
	if (m.holds.length) lines.push(`  holds: ${m.holds.join(", ")}`);
	if (m.handedOver.length) lines.push(`  handed over, not taken yet: ${m.handedOver.join(", ")}`);
	if (m.profiles.length) lines.push(`  allowed by profiles: ${m.profiles.join(", ")}`);
	return lines.join("\n");
}

export async function machinesCommand(
	io: CliIO,
	action: string | undefined,
	args: string[],
	opts: { json: boolean },
): Promise<number> {
	switch (action) {
		case undefined:
		case "list": {
			if (args.length > 0) throw new CliError(`usage: ${MACHINES_USAGE}`);
			const machines = await withClient(io, async (c) => {
				const [{ machine }, leases, { profiles }] = await Promise.all([
					c.request("machine.get", {}),
					c.request("lease.status", {}),
					c.request("profile.list", {}),
				]);
				if (leases.fetchError)
					io.stderr(`helm: lease fetch failed (${leases.fetchError}); leases as of the last fetch\n`);
				return knownMachines(machine, leases, profiles);
			});
			if (opts.json) printJson(io, { machines });
			else io.stdout(`${machines.map(formatMachine).join("\n")}\n`);
			return 0;
		}
		case "rename": {
			const name = args.join(" ").trim();
			if (!name) throw new CliError(`usage: ${MACHINES_USAGE}`);
			// machine.json is this machine's own file (never synced); helmd re-reads it on machine.get.
			const machine = renameMachine(cliPaths(io).machine, name);
			if (opts.json) printJson(io, { machine });
			else io.stdout(`This machine (${machine.id}) is now called "${machine.name}"; its id is unchanged.\n`);
			return 0;
		}
		case "purge": {
			const [id, ...extra] = args;
			if (!id || extra.length > 0) throw new CliError(`usage: ${MACHINES_USAGE}`);
			const changed = await withClient(io, async (c) => {
				const [{ machine }, leases, { profiles }] = await Promise.all([
					c.request("machine.get", {}),
					c.request("lease.status", {}),
					c.request("profile.list", {}),
				]);
				if (id === machine.id) throw new CliError("cannot purge this machine");
				const known = knownMachines(machine, leases, profiles).find((m) => m.id === id);
				if (!known) throw new CliError(`no machine "${id}" is known here`);
				if (known.holds.length > 0)
					throw new CliError(
						`${id} holds ${known.holds.join(", ")}: release or take them first (helm agent acquire <agent> --force once its lease expired)`,
					);
				const named = profiles.filter((p) => p.machinePolicy?.machines?.includes(id));
				for (const p of named) {
					const policy = p.machinePolicy;
					if (policy?.mode !== "allow" || policy.machines?.length === 1)
						throw new CliError(
							`profile ${p.id} allows only ${id}: change its policy first (helm profile policy ${p.id} --allow <machines> | --any)`,
						);
				}
				for (const p of named) {
					const machines = (p.machinePolicy?.machines ?? []).filter((m) => m !== id);
					await c.request("profile.update", { profileId: p.id, patch: { machinePolicy: { mode: "allow", machines } } });
				}
				return named.map((p) => p.id);
			});
			if (opts.json) printJson(io, { purged: id, profiles: changed });
			else
				io.stdout(
					changed.length
						? `Forgot ${id}: removed from the policies of ${changed.join(", ")}.\n`
						: `Forgot ${id}: no profile policy named it.\n`,
				);
			return 0;
		}
		default:
			throw new CliError(`usage: ${MACHINES_USAGE}`);
	}
}
