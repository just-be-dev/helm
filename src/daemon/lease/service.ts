/**
 * The lease logic of one helmd (portable agents design §2): which agents this machine holds, the
 * compare-and-swap moves (acquire, heartbeat, release) over the lease branches (`refs.ts`), epoch
 * fencing, expiry and forced takeover, and the synchronous viewer check the supervisor asks before
 * running anything for an agent.
 *
 * Git operations run one at a time (a promise chain), so a heartbeat tick and a `lease.acquire`
 * never interleave their fetch and push.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ErrorCode, HelmError, invalidParams, invalidState } from "../../protocol/errors.ts";
import type { Lease, LeaseMode, LeaseView } from "../../protocol/lease.ts";
import type { Machine } from "../../protocol/machine.ts";
import { isStateRepo, remoteUrl, type StateContext } from "../../state/git.ts";
import type { Clock, ClockTimer } from "../clock.ts";
import type { Logger } from "../log.ts";
import { fetchLeases, type LeaseEntry, readLeases, validLeaseAgentId, writeLease } from "./refs.ts";

/** Defaults: a heartbeat every 5 minutes; a lease expires after 3 missed heartbeats. */
export const DEFAULT_HEARTBEAT_MS = 5 * 60_000;
export const DEFAULT_LEASE_TTL_MS = 15 * 60_000;
/** Compare-and-swap attempts before giving up when other machines keep moving the branch. */
const CAS_ATTEMPTS = 5;
/** How long shutdown waits for a lease operation in flight. */
const STOP_WAIT_MS = 5_000;

export interface LeaseServiceOptions {
	home: string;
	env: NodeJS.ProcessEnv;
	machine: Machine;
	clock: Clock;
	log: Logger;
	heartbeatMs?: number;
	ttlMs?: number;
	/** Called when an agent's view changed (acquire, release, takeover, lost, expired). */
	onChange?: (view: LeaseView) => void;
}

export interface Refreshed {
	mode: LeaseMode;
	fetchError?: string;
}

export class LeaseService {
	readonly machine: Machine;
	readonly heartbeatMs: number;
	readonly ttlMs: number;
	private readonly state: StateContext;
	private readonly clock: Clock;
	private readonly log: Logger;
	/** Leases as of the last fetch (or the last push from here). */
	private cache = new Map<string, LeaseEntry>();
	/** The epoch of each lease this machine believes it holds. A fetch that disagrees means it was lost. */
	private readonly held = new Map<string, number>();
	private mode: LeaseMode = "local";
	private chain: Promise<unknown> = Promise.resolve();
	private timer: ClockTimer | undefined;
	private readonly onChange: ((view: LeaseView) => void) | undefined;
	/** What `onChange` last saw per agent. */
	private readonly seen = new Map<string, string>();
	/** Agents created on this machine by this helmd: exempt from the free fence until they have a lease. */
	private readonly createdHere = new Set<string>();
	/** `otherMachinesKnown()`, once true. */
	private othersKnown = false;

	constructor(options: LeaseServiceOptions) {
		this.machine = options.machine;
		this.onChange = options.onChange;
		this.clock = options.clock;
		this.log = options.log;
		this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
		this.ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
		this.state = { home: options.home, env: options.env, machine: options.machine };
	}

	// ---- reading ---------------------------------------------------------------------------

	/** The mode and the leases as of the last fetch, without the network (helmd's start). */
	load(): Promise<LeaseMode> {
		return this.serial(async () => {
			await this.detectMode();
			if (this.mode === "shared") this.adopt(await readLeases(this.state));
			return this.mode;
		});
	}

	/** Fetch the lease branches and update what this machine holds. A failed fetch keeps the old view. */
	refresh(): Promise<Refreshed> {
		return this.serial(() => this.refreshNow());
	}

	private async refreshNow(): Promise<Refreshed> {
		await this.detectMode();
		if (this.mode === "local") return { mode: this.mode };
		try {
			await fetchLeases(this.state);
		} catch (error) {
			return { mode: this.mode, fetchError: (error as Error).message };
		}
		this.adopt(await readLeases(this.state));
		return { mode: this.mode };
	}

	private async detectMode(): Promise<void> {
		this.mode = isStateRepo(this.state.home) && (await remoteUrl(this.state)) !== undefined ? "shared" : "local";
	}

	/** Take a fetched set of leases as the truth: drop held leases another holder or epoch replaced. */
	private adopt(leases: Map<string, LeaseEntry>): void {
		this.cache = leases;
		for (const [agentId, epoch] of [...this.held]) {
			const lease = leases.get(agentId)?.lease;
			if (!this.holds(lease, epoch)) this.lose(agentId, lease);
		}
		// Leases this machine holds that it did not know of (helmd restarted): adopt them.
		for (const [agentId, { lease }] of leases) {
			if (lease.holder === this.machine.id && !lease.released && !this.held.has(agentId)) {
				this.held.set(agentId, lease.epoch);
			}
		}
		this.notify();
	}

	/** Publish the agents whose view differs from the last one published (the first sighting by a fetch is silent). */
	private notify(only?: string[]): void {
		const explicit = only !== undefined;
		if (!this.onChange) return;
		const ids = only ?? [...new Set([...this.cache.keys(), ...this.seen.keys()])];
		for (const id of ids) {
			const view = this.view(id);
			const key = `${view.role}|${view.lease?.holder}|${view.lease?.epoch}|${view.lease?.released ?? ""}|${view.expired ?? false}`;
			const before = this.seen.get(id);
			this.seen.set(id, key);
			if (before !== key && (before !== undefined || explicit)) this.onChange(view);
		}
	}

	private holds(lease: Lease | undefined, epoch: number): boolean {
		return lease !== undefined && lease.holder === this.machine.id && lease.epoch === epoch && !lease.released;
	}

	private lose(agentId: string, now: Lease | undefined): void {
		this.held.delete(agentId);
		const by = now && !now.released ? `${now.holder} (epoch ${now.epoch})` : "nobody (released)";
		this.log.warn(`lease of ${agentId} lost: now held by ${by}; this machine is a viewer`);
	}

	getMode(): LeaseMode {
		return this.mode;
	}

	/** This machine's view of one agent, from the cache. */
	view(agentId: string): LeaseView {
		if (this.mode === "local") return { agentId, role: "holder" };
		const lease = this.cache.get(agentId)?.lease;
		if (!lease) return { agentId, role: "free" };
		if (lease.released) return { agentId, role: "free", lease };
		const expiresAt = Date.parse(lease.heartbeat) + this.ttlMs;
		const mine = this.held.get(agentId);
		return {
			agentId,
			role: mine !== undefined && this.holds(lease, mine) ? "holder" : "viewer",
			lease,
			expired: this.clock.now() > expiresAt,
			expiresAt: new Date(expiresAt).toISOString(),
		};
	}

	/** Whether this machine may act for `agentId` (the viewer check as a boolean). */
	actsHere(agentId: string): boolean {
		try {
			this.assertNotViewer(agentId);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Is a free agent fenced here? Yes in shared mode once another machine is known (a lease another
	 * machine holds or held, or another machine's `machines/<id>.json`): any of them could run it, so
	 * none does until one claims it. A single machine with a state remote runs free agents as before.
	 * An agent created here in this helmd's life is exempt while it has no lease (its claim may still be
	 * on the way, or failed offline).
	 */
	private fencesFree(agentId: string): boolean {
		if (this.mode !== "shared") return false;
		if (this.createdHere.has(agentId) && !this.cache.has(agentId)) return false;
		return this.otherMachinesKnown();
	}

	/** Another machine shares this home: a lease of another holder, or another machine's record. Sticky once true. */
	otherMachinesKnown(): boolean {
		if (this.othersKnown) return true;
		for (const { lease } of this.cache.values()) {
			if (lease.holder !== this.machine.id) this.othersKnown = true;
		}
		if (!this.othersKnown) {
			try {
				const mine = `${this.machine.id}.json`;
				this.othersKnown = readdirSync(join(this.state.home, "machines")).some(
					(name) => name.endsWith(".json") && name !== mine,
				);
			} catch {
				// No machines/ directory: no other machine yet.
			}
		}
		return this.othersKnown;
	}

	/** Agent ids with a lease in the cache. */
	knownAgents(): string[] {
		return [...this.cache.keys()];
	}

	/** Agents this machine holds. */
	heldAgents(): string[] {
		return [...this.held.keys()];
	}

	/**
	 * The viewer check: throws when another machine holds `agentId` (expired or not), so this
	 * machine must not run it. Synchronous, from the cache.
	 */
	assertNotViewer(agentId: string, what = "run it"): void {
		const view = this.view(agentId);
		const handedTo = view.lease?.released ? view.lease.handoverTo : undefined;
		if (handedTo && handedTo !== this.machine.id && view.lease?.holder === this.machine.id) {
			// This machine handed the agent over (`handover.release`) and nobody took it yet: it stays out.
			throw new HelmError(
				ErrorCode.InvalidState,
				`agent ${agentId} was handed over to machine ${handedTo}; this machine (${this.machine.id}) cannot ${what}. Take it back with \`helm agent acquire ${agentId}\`.`,
				{ reason: "lease", agentId, handoverTo: handedTo, epoch: view.lease?.epoch ?? 0 },
			);
		}
		if (view.role === "free" && this.fencesFree(agentId)) {
			// Shared with other machines and nobody holds it: it may run on any of them, so it runs on none
			// until one takes the lease (`helm lease claim`, or `helm agent acquire` after a handover).
			const take = handedTo
				? `\`helm agent acquire ${agentId}\` (it was handed over to ${handedTo})`
				: `\`helm lease claim ${agentId}\` on the machine that runs it`;
			throw new HelmError(
				ErrorCode.InvalidState,
				`agent ${agentId} is free (no machine holds its lease) and this Helm home is shared with other machines; this machine (${this.machine.id}) cannot ${what} until it takes the lease: ${take}.`,
				{ reason: "lease", agentId, free: true, epoch: view.lease?.epoch ?? 0 },
			);
		}
		if (view.role !== "viewer" || !view.lease) return;
		const { holder, epoch } = view.lease;
		throw new HelmError(
			ErrorCode.InvalidState,
			`agent ${agentId} is held by machine ${holder}; this machine (${this.machine.id}) is a viewer and cannot ${what}. Move it here with \`helm agent acquire ${agentId}\`${view.expired ? " (its lease has expired: force takeover is allowed)" : ""}.`,
			{ reason: "lease", agentId, holder, epoch, ...(view.expired ? { expired: true } : {}) },
		);
	}

	// ---- moves -----------------------------------------------------------------------------

	/**
	 * Take the lease of `agentId`: free (no lease or released) → taken; held here → kept as is;
	 * held elsewhere → refused, unless `force` and its heartbeat expired (a takeover). Every take
	 * bumps the epoch.
	 */
	acquire(agentId: string, options: { force?: boolean } = {}): Promise<{ view: LeaseView; tookOverFrom?: string }> {
		checkId(agentId);
		return this.serial(async () => {
			let tookOverFrom: string | undefined;
			const view = await this.cas(agentId, `lease ${agentId}: acquire on ${this.machine.id}`, (current) => {
				tookOverFrom = undefined;
				const now = this.iso();
				if (current && !current.released) {
					if (current.holder === this.machine.id) return undefined; // held here already
					const expired = this.clock.now() > Date.parse(current.heartbeat) + this.ttlMs;
					if (!expired) {
						throw invalidState(
							`agent ${agentId} is held by machine ${current.holder} (epoch ${current.epoch}, heartbeat ${current.heartbeat}); hand it over from there, or wait for its lease to expire`,
						);
					}
					if (!options.force) {
						throw invalidState(
							`the lease of ${agentId} held by ${current.holder} expired (heartbeat ${current.heartbeat}); pass force to take it over`,
						);
					}
					tookOverFrom = current.holder;
				}
				return { agentId, holder: this.machine.id, epoch: (current?.epoch ?? 0) + 1, since: now, heartbeat: now };
			});
			if (tookOverFrom) this.log.warn(`lease of ${agentId} taken over from ${tookOverFrom}`);
			return { view, ...(tookOverFrom ? { tookOverFrom } : {}) };
		});
	}

	/**
	 * Claim the lease of `agentId` for this machine, which already runs it (`helm lease claim`, `helm
	 * state init`): a plain take of a free lease, nothing else (no worktrees, no resume; moving an
	 * agent between machines is `handover.acquire`). Free (no lease, or released) → taken; held here
	 * → kept; held by another machine (expired or not) or released for a handover → refused.
	 */
	claim(agentId: string): Promise<LeaseView> {
		checkId(agentId);
		return this.serial(() =>
			this.cas(agentId, `lease ${agentId}: claim on ${this.machine.id}`, (current) => {
				if (current && !current.released) {
					if (current.holder === this.machine.id) return undefined;
					throw new HelmError(
						ErrorCode.InvalidState,
						`agent ${agentId} is held by machine ${current.holder} (epoch ${current.epoch}); claim takes only free leases: hand it over from there, or \`helm agent acquire ${agentId} --force\` once its lease expired`,
						{ reason: "lease", agentId, holder: current.holder, epoch: current.epoch },
					);
				}
				if (current?.handoverTo) {
					throw new HelmError(
						ErrorCode.InvalidState,
						`agent ${agentId} was handed over from ${current.holder} to ${current.handoverTo}; take it with \`helm agent acquire ${agentId}\`, which also moves its worktrees`,
						{ reason: "lease", agentId, handoverTo: current.handoverTo, epoch: current.epoch },
					);
				}
				const now = this.iso();
				return { agentId, holder: this.machine.id, epoch: (current?.epoch ?? 0) + 1, since: now, heartbeat: now };
			}),
		);
	}

	/**
	 * An agent was just created here (`agent.create`): it runs here at once, and its lease is claimed
	 * in the background. A failed claim (offline) is retried on each heartbeat tick while it has no lease.
	 */
	createdLocally(agentId: string): Promise<void> {
		if (!validLeaseAgentId(agentId)) return Promise.resolve();
		this.createdHere.add(agentId);
		return this.claimCreated(agentId);
	}

	private async claimCreated(agentId: string): Promise<void> {
		try {
			await this.claim(agentId); // local mode (no remote): nothing to claim, a no-op
		} catch (error) {
			this.log.warn(`could not claim the lease of new agent ${agentId}: ${(error as Error).message}`);
		}
	}

	/** Renew the lease of `agentId`. Throws (and forgets the lease) when another holder or epoch replaced it. */
	heartbeat(agentId: string): Promise<LeaseView> {
		checkId(agentId);
		return this.serial(() => this.heartbeatNow(agentId));
	}

	private heartbeatNow(agentId: string): Promise<LeaseView> {
		const mine = this.held.get(agentId);
		return this.cas(agentId, `lease ${agentId}: heartbeat from ${this.machine.id}`, (current) => {
			this.assertHolder(agentId, mine, current);
			return { ...(current as Lease), heartbeat: this.iso() };
		});
	}

	/** Renew every lease this machine holds; ones it lost are reported, not thrown. */
	heartbeatAll(): Promise<{ leases: LeaseView[]; lost: string[] }> {
		return this.serial(async () => {
			const leases: LeaseView[] = [];
			const lost: string[] = [];
			if (this.mode === "local") return { leases, lost };
			for (const agentId of this.heldAgents()) {
				try {
					leases.push(await this.heartbeatNow(agentId));
				} catch (error) {
					if (!this.held.has(agentId)) lost.push(agentId);
					else this.log.warn(`lease heartbeat of ${agentId} failed: ${(error as Error).message}`);
				}
			}
			return { leases, lost };
		});
	}

	/**
	 * Release the lease of `agentId` (it must be held here at the epoch this machine took).
	 * `handoverTo`: a handover to that machine; this machine then stays out until a machine acquires it.
	 */
	release(agentId: string, options: { handoverTo?: string } = {}): Promise<LeaseView> {
		checkId(agentId);
		return this.serial(async () => {
			const mine = this.held.get(agentId);
			const view = await this.cas(agentId, `lease ${agentId}: release by ${this.machine.id}`, (current) => {
				this.assertHolder(agentId, mine, current);
				const now = this.iso();
				const { handoverTo: _old, ...lease } = current as Lease;
				return {
					...lease,
					heartbeat: now,
					released: now,
					...(options.handoverTo ? { handoverTo: options.handoverTo } : {}),
				};
			});
			this.held.delete(agentId);
			this.notify([agentId]);
			return this.mode === "local" ? view : this.view(agentId);
		});
	}

	/**
	 * Fencing: only the holder at the epoch it took (`mine`, as known before the fetch) may renew or
	 * release.
	 */
	private assertHolder(agentId: string, mine: number | undefined, current: Lease | undefined): void {
		if (mine !== undefined && this.holds(current, mine)) return;
		if (this.held.has(agentId)) this.lose(agentId, current);
		const now = current && !current.released ? `held by ${current.holder} at epoch ${current.epoch}` : "not held";
		throw new HelmError(
			ErrorCode.InvalidState,
			`this machine (${this.machine.id}) does not hold the lease of ${agentId}${mine !== undefined ? ` any more (had epoch ${mine})` : ""}: it is ${now}`,
			{ reason: "lease", agentId, ...(current ? { holder: current.holder, epoch: current.epoch } : {}) },
		);
	}

	/**
	 * Fetch, decide the next lease from the current one, push it as a fast-forward; on a rejected
	 * push fetch again and decide again. `decide` returns undefined for "no change" and throws to refuse.
	 */
	private async cas(
		agentId: string,
		message: string,
		decide: (current: Lease | undefined) => Lease | undefined,
	): Promise<LeaseView> {
		const refreshed = await this.refreshNow();
		if (this.mode === "local") return this.view(agentId);
		if (refreshed.fetchError) {
			throw new HelmError(ErrorCode.Unavailable, `cannot reach the state remote: ${refreshed.fetchError}`);
		}
		for (let attempt = 1; ; attempt++) {
			const entry = this.cache.get(agentId);
			const next = decide(entry?.lease);
			if (next === undefined) {
				if (entry) this.held.set(agentId, entry.lease.epoch);
				return this.view(agentId);
			}
			const outcome = await writeLease(this.state, next, entry?.tip, message);
			if (outcome.pushed) {
				this.cache.set(agentId, { lease: next, tip: outcome.tip });
				if (!next.released) this.held.set(agentId, next.epoch);
				this.notify([agentId]);
				return this.view(agentId);
			}
			if (attempt >= CAS_ATTEMPTS) {
				throw new HelmError(ErrorCode.Conflict, `the lease of ${agentId} kept moving; try again (${outcome.reason})`);
			}
			const again = await this.refreshNow();
			if (again.fetchError)
				throw new HelmError(ErrorCode.Unavailable, `cannot reach the state remote: ${again.fetchError}`);
		}
	}

	// ---- the heartbeat timer ---------------------------------------------------------------

	/** Arm the heartbeat timer (helmd's start). Each tick fetches and renews what this machine holds. */
	start(): void {
		if (this.timer) return;
		this.timer = this.clock.setInterval(() => {
			void this.tick();
		}, this.heartbeatMs);
	}

	/** One tick: renew held leases (each renewal fetches), or just fetch when nothing is held. */
	async tick(): Promise<void> {
		try {
			this.notify(); // a lease may have expired since the last look
			// Agents created here whose claim failed (offline): try again.
			for (const agentId of this.createdHere) {
				if (!this.cache.has(agentId)) await this.claimCreated(agentId);
			}
			if (this.held.size > 0) await this.heartbeatAll();
			else {
				const refreshed = await this.refresh();
				if (refreshed.fetchError) this.log.warn(`lease fetch failed: ${refreshed.fetchError}`);
			}
		} catch (error) {
			this.log.warn(`lease tick failed: ${(error as Error).message}`);
		}
	}

	stop(): Promise<void> {
		this.timer?.clear();
		this.timer = undefined;
		// Let a running git operation finish, but never hold helmd's shutdown on a hung network.
		let timer: NodeJS.Timeout | undefined;
		const cap = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, STOP_WAIT_MS);
			timer.unref();
		});
		return Promise.race([this.chain.then(() => undefined), cap]).finally(() => clearTimeout(timer));
	}

	private iso(): string {
		return new Date(this.clock.now()).toISOString();
	}

	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => undefined);
		return run;
	}
}

function checkId(agentId: string): void {
	if (!validLeaseAgentId(agentId)) throw invalidParams(`not an agent id: ${JSON.stringify(agentId)}`);
}
