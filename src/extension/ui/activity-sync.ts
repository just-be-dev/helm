/**
 * Keeps Orchestrator's copy of helmd's activity picture (`activity.subscribe` + `activity`
 * notifications). helmd throttles the pushes; this only replaces the list and tells listeners.
 *
 * Nothing here throws to the caller. A helmd older than the activity methods answers
 * `activity.subscribe` with an error: the widget then simply stays empty. After a reconnect the
 * subscription is made again (helmd forgets it with the connection).
 */

import type { HelmClient } from "../../client/client.ts";
import {
	ACTIVITY_NOTIFICATION,
	type ActivityNotificationParams,
	type ThreadActivity,
} from "../../protocol/activity.ts";
import { ErrorCode } from "../../protocol/errors.ts";

export type ActivityClient = Pick<HelmClient, "request" | "onNotification" | "onStatus">;

type Listener = (threads: readonly ThreadActivity[]) => void;

export class ActivitySync {
	private readonly client: () => Promise<ActivityClient>;
	private readonly onError: ((error: unknown) => void) | undefined;
	private readonly listeners = new Set<Listener>();
	private list: readonly ThreadActivity[] = [];
	private subscriptionId: string | undefined;
	private connected: ActivityClient | undefined;
	private offs: Array<() => void> = [];
	private started = false;
	private stopped = false;
	/** helmd does not know `activity.*` (older than this build). */
	unsupported = false;

	constructor(client: () => Promise<ActivityClient>, onError?: (error: unknown) => void) {
		this.client = client;
		this.onError = onError;
	}

	get threads(): readonly ThreadActivity[] {
		return this.list;
	}

	onChange(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private set(threads: readonly ThreadActivity[]): void {
		if (threads === this.list || (threads.length === 0 && this.list.length === 0)) return;
		this.list = threads;
		for (const listener of [...this.listeners]) {
			try {
				listener(threads);
			} catch (error) {
				this.onError?.(error);
			}
		}
	}

	/** Connect and subscribe. Idempotent; retries with the client's own reconnects. */
	start(): void {
		if (this.started || this.stopped) return;
		this.started = true;
		void this.attach();
	}

	private async attach(): Promise<void> {
		let client: ActivityClient;
		try {
			client = await this.client();
		} catch (error) {
			this.onError?.(error);
			return; // the ui sync retries the connection; we try again when Orchestrator restarts
		}
		if (this.stopped) return;
		this.connected = client;
		this.offs.push(
			client.onNotification(ACTIVITY_NOTIFICATION, (params) => {
				const p = params as Partial<ActivityNotificationParams> | undefined;
				if (!p || p.subscriptionId !== this.subscriptionId || !Array.isArray(p.threads)) return;
				this.set(p.threads);
			}),
			client.onStatus((status) => {
				if (status === "connected") void this.subscribe();
				else {
					this.subscriptionId = undefined;
					this.set([]); // unknown while disconnected; the digest widget says so
				}
			}),
		);
		await this.subscribe();
	}

	private async subscribe(): Promise<void> {
		const client = this.connected;
		if (!client || this.stopped || this.unsupported) return;
		try {
			const result = await client.request("activity.subscribe", {});
			if (this.stopped) return;
			this.subscriptionId = result.subscriptionId;
			this.set(Array.isArray(result.threads) ? result.threads : []);
		} catch (error) {
			const code = (error as { code?: number } | undefined)?.code;
			// An older helmd: it does not know the method.
			if (code === ErrorCode.MethodNotFound || code === ErrorCode.NotImplemented) this.unsupported = true;
			else this.onError?.(error);
		}
	}

	/** One thread's activity with all its kept steps. */
	async get(threadId?: string): Promise<ThreadActivity[]> {
		const client = this.connected ?? (await this.client());
		const result = await client.request("activity.get", threadId ? { threadId } : {});
		return result.threads;
	}

	stop(): Promise<void> {
		this.stopped = true;
		for (const off of this.offs.splice(0)) off();
		this.listeners.clear();
		const id = this.subscriptionId;
		this.subscriptionId = undefined;
		// Not awaited: while reconnecting the request would wait, and closing the connection ends
		// the subscription on helmd's side anyway.
		if (id && this.connected)
			void this.connected.request("activity.unsubscribe", { subscriptionId: id }).catch(() => undefined);
		return Promise.resolve();
	}
}
