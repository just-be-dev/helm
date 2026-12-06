/**
 * helmd's connectivity monitor (docs/DESIGN.md "Offline"). One per helmd, on `ctx.network`.
 *
 * It does not poll while online. A model call that failed on a network error (a thread's run, or
 * a Pi process calling `network.report`) asks it to check now; a failed check makes it `offline`,
 * and it checks again with backoff until one succeeds. Each transition publishes
 * `network.changed` and calls the in-process listeners (the supervisor resumes the threads that
 * wait for the network).
 *
 * A check is a TCP connection to the provider's API host (DNS plus a route there), so it costs
 * no model call and no TLS handshake. Node built-ins only.
 */

import { connect } from "node:net";
import type { NetworkState, NetworkStatus } from "../protocol/network.ts";
import { networkErrorLine } from "../protocol/network.ts";
import { type Clock, type ClockTimer, systemClock } from "./clock.ts";

/**
 * Resolves when the network answered; rejects with the reason it did not. `hosts`: hosts the
 * failing calls named (e.g. `getaddrinfo ENOTFOUND api.openai.com`), tried besides the default.
 */
export type NetworkProbe = (hosts: readonly string[]) => Promise<void>;

export interface NetworkMonitorOptions {
	/** Default: a TCP connection to api.anthropic.com:443 within 5 s. */
	probe?: NetworkProbe;
	/** Delays between checks while offline; the last one repeats. Default 2 s, 5 s, 10 s, 20 s, 30 s, 60 s. */
	backoffMs?: readonly number[];
	/** The time source of the backoff (`ctx.clock`). Default the system clock. */
	clock?: Clock;
	/** Told about every transition (helmd publishes `network.changed`). */
	onChange?: (status: NetworkStatus, offlineSince: string | undefined) => void;
	log?: { info(message: string): void; warn(message: string): void };
}

export const DEFAULT_NETWORK_BACKOFF_MS: readonly number[] = [2000, 5000, 10_000, 20_000, 30_000, 60_000];

/**
 * Online when a TCP connection to port 443 of any of the hosts (`defaultHost` and those the
 * failing calls named) opens within `timeoutMs`: a provider the user does not use being blocked
 * must not keep helm offline.
 */
export function tcpProbe(defaultHost = "api.anthropic.com", timeoutMs = 5000): NetworkProbe {
	return async (hosts) => {
		const targets = [...new Set([defaultHost, ...hosts])].slice(0, 4);
		try {
			await Promise.any(targets.map((host) => tcpConnect(host, 443, timeoutMs)));
		} catch (error) {
			throw error instanceof AggregateError && error.errors[0] ? error.errors[0] : error;
		}
	};
}

/** The host a network error names (`getaddrinfo ENOTFOUND api.anthropic.com`), if any. */
export function hostOfError(error: string): string | undefined {
	const m = /\b(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL)\s+([a-z0-9.-]+\.[a-z]{2,})/i.exec(error);
	return m?.[1]?.toLowerCase();
}

function tcpConnect(host: string, port: number, timeoutMs: number): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const socket = connect({ host, port });
		const done = (error?: Error): void => {
			socket.removeAllListeners();
			socket.destroy();
			if (error) reject(error);
			else resolve();
		};
		socket.setTimeout(timeoutMs, () => done(new Error(`connecting to ${host}:${port} timed out (ETIMEDOUT)`)));
		socket.once("connect", () => done());
		socket.once("error", (error) => done(error));
	});
}

export class NetworkMonitor {
	private state: NetworkState = "online";
	private since: string;
	private lastError: string | undefined;
	private nextCheckAt: number | undefined;
	private attempt = 0;
	private timer: ClockTimer | undefined;
	private checking: Promise<NetworkStatus> | undefined;
	private disposed = false;
	private readonly listeners = new Set<(status: NetworkStatus) => void>();
	/** Hosts the failing calls named since the network was last online (probed too). */
	private readonly failingHosts = new Set<string>();
	private readonly probe: NetworkProbe;
	private readonly backoffMs: readonly number[];
	private readonly clock: Clock;
	private readonly options: NetworkMonitorOptions;

	constructor(options: NetworkMonitorOptions = {}) {
		this.options = options;
		this.probe = options.probe ?? tcpProbe();
		this.backoffMs = options.backoffMs && options.backoffMs.length > 0 ? options.backoffMs : DEFAULT_NETWORK_BACKOFF_MS;
		this.clock = options.clock ?? systemClock;
		this.since = new Date(this.clock.now()).toISOString();
	}

	get online(): boolean {
		return this.state === "online";
	}

	status(): NetworkStatus {
		const status: NetworkStatus = { state: this.state, since: this.since };
		if (this.state === "offline") {
			if (this.lastError) status.error = this.lastError;
			if (this.nextCheckAt !== undefined) status.nextCheckAt = new Date(this.nextCheckAt).toISOString();
		}
		return status;
	}

	/** Called on every transition (online → offline and back). Returns an unsubscribe function. */
	onChange(listener: (status: NetworkStatus) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * A call failed on what looks like a network error: check now. Resolves with what the check
	 * found (online when the failure was a blip). While offline it joins the backoff instead of
	 * checking again at once.
	 */
	report(error: unknown): Promise<NetworkStatus> {
		if (this.disposed) return Promise.resolve(this.status());
		const host = hostOfError(networkErrorLine(error, 500));
		if (host && this.failingHosts.size < 8) this.failingHosts.add(host);
		if (this.state === "offline") {
			this.lastError = networkErrorLine(error) || this.lastError;
			return this.checking ?? Promise.resolve(this.status());
		}
		return this.check(networkErrorLine(error));
	}

	/** Check now (also while offline, e.g. the user asked). */
	check(cause?: string): Promise<NetworkStatus> {
		if (this.disposed) return Promise.resolve(this.status());
		this.checking ??= this.runCheck(cause).finally(() => {
			this.checking = undefined;
		});
		return this.checking;
	}

	/** A model call got through: if helm thought it was offline, it is not. */
	noteSuccess(): void {
		if (!this.disposed && this.state === "offline") this.setOnline();
	}

	/** Resolves when the network is online (at once if it is). */
	whenOnline(): Promise<void> {
		if (this.state === "online" || this.disposed) return Promise.resolve();
		return new Promise((resolve) => {
			const off = this.onChange((status) => {
				if (status.state !== "online") return;
				off();
				resolve();
			});
		});
	}

	dispose(): void {
		this.disposed = true;
		this.timer?.clear();
		this.timer = undefined;
		this.listeners.clear();
	}

	private async runCheck(cause: string | undefined): Promise<NetworkStatus> {
		try {
			await this.probe([...this.failingHosts]);
			this.setOnline();
		} catch (error) {
			this.setOffline(cause || networkErrorLine(error));
		}
		return this.status();
	}

	private setOnline(): void {
		this.timer?.clear();
		this.timer = undefined;
		this.nextCheckAt = undefined;
		this.attempt = 0;
		this.failingHosts.clear();
		if (this.state === "online") return;
		const offlineSince = this.since;
		this.state = "online";
		this.since = new Date(this.clock.now()).toISOString();
		this.lastError = undefined;
		this.options.log?.info(`network: back online (offline since ${offlineSince})`);
		this.emit(offlineSince);
	}

	private setOffline(error: string): void {
		const was = this.state;
		this.lastError = error;
		if (was === "online") {
			this.state = "offline";
			this.since = new Date(this.clock.now()).toISOString();
			this.attempt = 0;
		}
		this.scheduleCheck();
		if (was === "online") {
			this.options.log?.warn(`network: offline (${error}); checking again with backoff`);
			this.emit(undefined);
		}
	}

	private scheduleCheck(): void {
		if (this.disposed) return;
		this.timer?.clear();
		const delay = this.backoffMs[Math.min(this.attempt, this.backoffMs.length - 1)] ?? 60_000;
		this.attempt++;
		this.nextCheckAt = this.clock.now() + delay;
		this.timer = this.clock.setTimeout(() => {
			this.timer = undefined;
			void this.check();
		}, delay);
	}

	private emit(offlineSince: string | undefined): void {
		const status = this.status();
		try {
			this.options.onChange?.(status, offlineSince);
		} catch {
			// a failing publisher must not stop the listeners
		}
		for (const listener of [...this.listeners]) {
			try {
				listener(status);
			} catch {
				// listeners log their own failures
			}
		}
	}
}
