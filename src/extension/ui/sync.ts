/**
 * Keeps a `UiSnapshot` current: connects through the shared client, takes a picture with
 * `status` (+ `thread.list`, `config.get`), subscribes to events from that picture's seq, applies
 * events with the pure reducer, and takes a new picture when the reducer asks for one, after a
 * reconnect, and every `periodicMs` as a safety net.
 *
 * Failure handling: nothing here throws to the caller. If helmd cannot be reached the snapshot
 * goes `offline` and the controller retries with backoff; when the socket drops it goes
 * `reconnecting` and keeps the last picture (the widget marks it stale); the shared client
 * reconnects and re-subscribes by itself, and we resync on `connected`.
 */

import type { HelmClient, Subscription } from "../../client/client.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import type { StatusResult } from "../../protocol/methods.ts";
import type { Thread } from "../../protocol/model.ts";
import { applyEvent, fromStatus, initialSnapshot, type UiSnapshot, withConnection } from "./state.ts";

export type SyncClient = Pick<HelmClient, "request" | "subscribe" | "onStatus" | "status">;

export interface UiSyncOptions {
	/** The shared client (`helm.client()`); may reject when helmd cannot be reached. */
	client: () => Promise<SyncClient>;
	now?: () => number;
	/** Delay before a resync the reducer asked for (coalesces bursts). Default 200 ms. */
	resyncDelayMs?: number;
	/** Safety-net resync while live. Default 30 s. */
	periodicMs?: number;
	/** First retry delay when helmd cannot be reached; doubles to `maxRetryMs`. Default 1 s / 15 s. */
	retryMs?: number;
	maxRetryMs?: number;
	/** Re-emit while stale so "as of 3m ago" stays true. Default 15 s. */
	staleTickMs?: number;
	onError?: (error: unknown) => void;
	/** Whether helmd was stopped on purpose (`run/stopped` exists); checked while not live. */
	stoppedOnPurpose?: () => boolean;
}

type Listener = (snapshot: UiSnapshot) => void;

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class UiSync {
	private snap: UiSnapshot = initialSnapshot();
	private readonly listeners = new Set<Listener>();
	private readonly opts: UiSyncOptions;
	private client: SyncClient | undefined;
	private subscription: Subscription | undefined;
	private offStatus: (() => void) | undefined;
	private started = false;
	private stopped = false;
	private retryDelay: number;
	private retryTimer: NodeJS.Timeout | undefined;
	private resyncTimer: NodeJS.Timeout | undefined;
	private periodicTimer: NodeJS.Timeout | undefined;
	private staleTimer: NodeJS.Timeout | undefined;
	private resyncing: Promise<boolean> | undefined;
	private resyncAgain = false;
	/** Events received while a `status` request is in flight; re-applied on top of the new picture. */
	private inFlight: HelmEvent[] | undefined;

	constructor(opts: UiSyncOptions) {
		this.opts = opts;
		this.retryDelay = opts.retryMs ?? 1000;
	}

	get snapshot(): UiSnapshot {
		return this.snap;
	}

	private now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	onChange(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private set(next: UiSnapshot): void {
		if (next === this.snap) return;
		next = this.markStopped(next);
		this.snap = next;
		this.updateStaleTicker();
		for (const listener of [...this.listeners]) {
			try {
				listener(next);
			} catch (error) {
				this.opts.onError?.(error);
			}
		}
	}

	/** Begin connecting. Idempotent. */
	start(): void {
		if (this.started || this.stopped) return;
		this.started = true;
		void this.attempt();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		for (const timer of [this.retryTimer, this.resyncTimer, this.periodicTimer, this.staleTimer]) {
			if (timer) clearTimeout(timer);
		}
		this.retryTimer = this.resyncTimer = this.periodicTimer = this.staleTimer = undefined;
		this.offStatus?.();
		this.offStatus = undefined;
		const sub = this.subscription;
		this.subscription = undefined;
		this.listeners.clear();
		await sub?.close().catch(() => undefined);
	}

	/** The connected client, or undefined while helmd is unreachable. */
	connectedClient(): SyncClient | undefined {
		return this.client && this.client.status === "connected" ? this.client : undefined;
	}

	private async attempt(): Promise<void> {
		if (this.stopped) return;
		let client: SyncClient;
		try {
			client = await this.opts.client();
		} catch (error) {
			if (this.stopped) return;
			this.set(withConnection(this.snap, "offline", message(error)));
			this.scheduleRetry();
			return;
		}
		if (this.stopped) return;
		this.client = client;
		this.offStatus = client.onStatus((status, error) => this.onClientStatus(status, error));
		try {
			if (!(await this.resyncNow())) throw new Error("could not read helmd status");
			if (this.stopped) return;
			this.subscription = await client.subscribe({ sinceSeq: this.snap.baseSeq }, (event) => this.onEvent(event));
			if (this.stopped) {
				await this.subscription.close().catch(() => undefined);
				return;
			}
			this.retryDelay = this.opts.retryMs ?? 1000;
			this.schedulePeriodic();
		} catch (error) {
			if (this.stopped) return;
			this.opts.onError?.(error);
			this.offStatus?.();
			this.offStatus = undefined;
			this.client = undefined;
			this.set(
				withConnection(this.snap, this.snap.syncedAt === undefined ? "offline" : "reconnecting", message(error)),
			);
			this.scheduleRetry();
		}
	}

	private scheduleRetry(): void {
		if (this.stopped) return;
		const delay = this.retryDelay;
		this.retryDelay = Math.min(this.retryDelay * 2, this.opts.maxRetryMs ?? 15_000);
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			void this.attempt();
		}, delay);
		this.retryTimer.unref?.();
	}

	private onClientStatus(status: string, error?: Error): void {
		if (this.stopped) return;
		if (status === "connected") {
			void this.resyncNow();
		} else if (status === "reconnecting") {
			this.set(withConnection(this.snap, "reconnecting", error ? message(error) : undefined));
		} else if (status === "closed") {
			this.set(withConnection(this.snap, "offline", error ? message(error) : "connection closed"));
		}
	}

	private onEvent(event: HelmEvent): void {
		if (this.stopped) return;
		this.inFlight?.push(event);
		let result: ReturnType<typeof applyEvent>;
		try {
			result = applyEvent(this.snap, event);
		} catch (error) {
			this.opts.onError?.(error);
			this.scheduleResync();
			return;
		}
		if (result.changed) this.set(result.snapshot);
		else this.snap = result.snapshot; // seq bookkeeping only
		if (result.resync) this.scheduleResync();
	}

	/** Take a new picture soon (coalesced). */
	scheduleResync(delayMs = this.opts.resyncDelayMs ?? 200): void {
		if (this.stopped || this.resyncTimer) return;
		this.resyncTimer = setTimeout(() => {
			this.resyncTimer = undefined;
			void this.resyncNow();
		}, delayMs);
		this.resyncTimer.unref?.();
	}

	private schedulePeriodic(): void {
		if (this.stopped) return;
		if (this.periodicTimer) clearTimeout(this.periodicTimer);
		this.periodicTimer = setTimeout(() => {
			this.periodicTimer = undefined;
			if (this.snap.connection === "live") void this.resyncNow();
			this.schedulePeriodic();
		}, this.opts.periodicMs ?? 30_000);
		this.periodicTimer.unref?.();
	}

	/** While helmd is unreachable, say whether it was stopped on purpose (the widget says so). */
	private markStopped(next: UiSnapshot): UiSnapshot {
		const stopped =
			next.connection !== "live" && next.connection !== "connecting" && this.opts.stoppedOnPurpose?.() === true;
		if (stopped === (next.stoppedOnPurpose === true)) return next;
		const out = { ...next };
		if (stopped) out.stoppedOnPurpose = true;
		else delete out.stoppedOnPurpose;
		return out;
	}

	private updateStaleTicker(): void {
		const stale = this.snap.connection !== "live" && this.snap.syncedAt !== undefined;
		if (stale && !this.staleTimer && !this.stopped) {
			this.staleTimer = setInterval(() => {
				this.snap = this.markStopped(this.snap);
				for (const listener of [...this.listeners]) listener(this.snap);
			}, this.opts.staleTickMs ?? 15_000);
			this.staleTimer.unref?.();
		} else if (!stale && this.staleTimer) {
			clearInterval(this.staleTimer);
			this.staleTimer = undefined;
		}
	}

	/** Fetch `status` (and the thread list and widget size) now. Resolves true on success; never rejects. */
	resyncNow(): Promise<boolean> {
		if (this.resyncing) {
			this.resyncAgain = true;
			return this.resyncing;
		}
		this.resyncing = (async () => {
			let ok = false;
			do {
				this.resyncAgain = false;
				ok = await this.resyncOnce().catch((error: unknown) => {
					this.opts.onError?.(error);
					return false;
				});
			} while (this.resyncAgain && !this.stopped);
			return ok;
		})().finally(() => {
			this.resyncing = undefined;
		});
		return this.resyncing;
	}

	private async resyncOnce(): Promise<boolean> {
		const client = this.client;
		if (!client || this.stopped) return false;
		// A drop is reported by the connection status listener; a failing handler by onError.
		this.inFlight = [];
		let status: StatusResult;
		try {
			status = await client.request("status", {});
		} catch (error) {
			this.inFlight = undefined;
			throw error;
		}
		const [threads, widgetLines, needsHistory] = await Promise.all([
			client
				.request("thread.list", {})
				.then((r) => r.threads as Thread[] | undefined)
				.catch(() => undefined),
			client
				.request("config.get", {})
				.then((r) => r.config?.digest?.widgetLines)
				.catch(() => undefined),
			// A helmd from before the record has no such method: cards then show snapshots and digests.
			client
				.request("needsYou.history", {})
				.then((r) => (Array.isArray(r.records) ? r.records : undefined))
				.catch(() => undefined),
		]);
		const raced = this.inFlight ?? [];
		this.inFlight = undefined;
		if (this.stopped) return false;
		let next = fromStatus(
			this.snap,
			status,
			threads,
			this.now(),
			typeof widgetLines === "number" ? widgetLines : undefined,
			needsHistory,
		);
		// An event published while helmd answered may have reached us first; the picture does not
		// include events newer than its headSeq, so apply those again.
		for (const event of raced) if (event.seq > next.baseSeq) next = applyEvent(next, event).snapshot;
		this.set(next);
		return true;
	}

	/** Reload the thread list (the dashboard polls this). Returns the threads, or the last known ones. */
	async refreshThreads(): Promise<Thread[] | undefined> {
		const client = this.connectedClient();
		if (!client) return this.snap.threads;
		try {
			const { threads } = await client.request("thread.list", {});
			if (this.stopped) return threads;
			const next: UiSnapshot = { ...this.snap, threads: threads.filter((t) => t.state !== "archived") };
			this.set(next);
			return next.threads;
		} catch {
			return this.snap.threads;
		}
	}
}
