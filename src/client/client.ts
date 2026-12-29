/**
 * HelmClient: a typed client for the helmd socket, used by the extension (all roles) and the
 * `helm` CLI.
 *
 * - `request(method, params)` is typed by the protocol's method table.
 * - `subscribe({ sinceSeq }, onEvent)` streams events; after a disconnect the client reconnects
 *   with backoff, repeats `hello`, and re-subscribes from the last seq it delivered, so a
 *   subscriber sees every event once, in order.
 * - Requests made while disconnected wait for the reconnect (up to `requestTimeoutMs`).
 */

import { createConnection, type Socket } from "node:net";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import type { HelmEvent } from "../protocol/events.ts";
import { encodeLine, isNotification, isResponse, type JsonRpcResponse, LineReader } from "../protocol/jsonrpc.ts";
import {
	EVENT_NOTIFICATION,
	type EventNotificationParams,
	type EventsSubscribeParams,
	type HelloParams,
	type HelloResult,
	type HelmMethod,
	legacyMethodName,
	type ParamsOf,
	PROTOCOL_VERSION,
	type ResultOf,
	resolveMethodAlias,
} from "../protocol/methods.ts";
import { legacyRoleName, resolveRole } from "../protocol/model.ts";

export type ClientStatus = "connecting" | "connected" | "reconnecting" | "closed";

export interface HelmClientOptions {
	socketPath: string;
	/** Sent on every (re)connect. `protocolVersion` is filled in. */
	hello: Omit<HelloParams, "protocolVersion">;
	/** Reconnect after the connection drops. Default true. */
	reconnect?: boolean;
	/** Called before each reconnect attempt, e.g. to start helmd again (`ensureDaemon`). */
	beforeReconnect?: () => Promise<void>;
	/** Default 30 s. */
	requestTimeoutMs?: number;
	/** Reconnect backoff. Default 200 ms doubling to 5 s. */
	backoff?: { initialMs?: number; maxMs?: number };
}

export interface Subscription {
	/** Seq of the newest event delivered to this subscriber (or the head when it subscribed). */
	readonly lastSeq: number;
	close(): Promise<void>;
}

type StatusListener = (status: ClientStatus, error?: Error) => void;

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

class SubscriptionImpl implements Subscription {
	serverId: string | undefined;
	lastSeq: number;
	closed = false;
	readonly params: EventsSubscribeParams;
	readonly onEvent: (event: HelmEvent) => void;
	private readonly client: HelmClient;

	constructor(client: HelmClient, params: EventsSubscribeParams, onEvent: (event: HelmEvent) => void) {
		this.client = client;
		this.params = params;
		this.onEvent = onEvent;
		this.lastSeq = params.sinceSeq ?? -1;
	}

	deliver(event: HelmEvent): void {
		if (this.closed || event.seq <= this.lastSeq) return;
		this.lastSeq = event.seq;
		try {
			this.onEvent(event);
		} catch {
			// subscriber errors must not break the stream
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.client.dropSubscription(this);
	}
}

export class HelmClient {
	readonly options: HelmClientOptions;
	private socket: Socket | undefined;
	private _status: ClientStatus = "connecting";
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly subscriptions = new Set<SubscriptionImpl>();
	private readonly byServerId = new Map<string, SubscriptionImpl>();
	/**
	 * Events for a subscription id we have not mapped yet: helmd writes the replay right after the
	 * `events.subscribe` response, often in the same chunk, before our await continues.
	 */
	private readonly orphanEvents = new Map<string, HelmEvent[]>();
	private readonly statusListeners = new Set<StatusListener>();
	private readonly notificationListeners = new Map<string, Set<(params: unknown) => void>>();
	private connectedWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
	private _hello: HelloResult | undefined;
	private reconnectTimer: NodeJS.Timeout | undefined;
	private attemptInFlight = false;

	private constructor(options: HelmClientOptions) {
		this.options = options;
	}

	/** Connect and complete `hello`. Rejects if the first connection fails (no retry). */
	static async connect(options: HelmClientOptions): Promise<HelmClient> {
		const client = new HelmClient(options);
		await client.open();
		return client;
	}

	get status(): ClientStatus {
		return this._status;
	}

	/** Result of the latest `hello` (daemon info, connection id, `self` for children). */
	get hello(): HelloResult {
		if (!this._hello) throw new Error("not connected");
		return this._hello;
	}

	onStatus(listener: StatusListener): () => void {
		this.statusListeners.add(listener);
		return () => this.statusListeners.delete(listener);
	}

	/**
	 * Listen to server notifications other than events (WP10: `dispatch.event`). Not re-subscribed
	 * on reconnect: the caller subscribes again (watch `onStatus`).
	 */
	onNotification(method: string, listener: (params: unknown) => void): () => void {
		let set = this.notificationListeners.get(method);
		if (!set) {
			set = new Set();
			this.notificationListeners.set(method, set);
		}
		set.add(listener);
		return () => set.delete(listener);
	}

	/**
	 * Call a method. `timeoutMs` overrides `requestTimeoutMs` for this call: for a method that waits on
	 * purpose (`handover.acquire` waits up to its `waitMs` for another machine).
	 */
	async request<M extends HelmMethod>(
		method: M,
		params: ParamsOf<M>,
		options: { timeoutMs?: number } = {},
	): Promise<ResultOf<M>> {
		if (this._status === "closed") throw new HelmError(ErrorCode.Unavailable, "client closed");
		if (this._status !== "connected") await this.waitConnected();
		try {
			return (await this.rawRequest(method, params, options.timeoutMs)) as ResultOf<M>;
		} catch (error) {
			// An older helmd knows Orchestrator's methods by their old names (`bridge.open`).
			const legacy = legacyMethodName(method);
			if (!legacy || !(error instanceof HelmError) || error.code !== ErrorCode.MethodNotFound) throw error;
			return (await this.rawRequest(legacy, params, options.timeoutMs)) as ResultOf<M>;
		}
	}

	/**
	 * Subscribe to events. With `sinceSeq`, events after it are replayed first. The subscription
	 * survives reconnects and resumes from the last delivered seq.
	 */
	async subscribe(params: EventsSubscribeParams, onEvent: (event: HelmEvent) => void): Promise<Subscription> {
		const sub = new SubscriptionImpl(this, params, onEvent);
		this.subscriptions.add(sub);
		try {
			if (this._status !== "connected") await this.waitConnected();
			await this.startSubscription(sub, params.sinceSeq);
		} catch (error) {
			this.subscriptions.delete(sub);
			throw error;
		}
		return sub;
	}

	/** Close the connection for good. */
	async close(): Promise<void> {
		if (this._status === "closed") return;
		this.setStatus("closed");
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.failPending(new HelmError(ErrorCode.Unavailable, "client closed"));
		for (const waiter of this.connectedWaiters.splice(0))
			waiter.reject(new HelmError(ErrorCode.Unavailable, "client closed"));
		const socket = this.socket;
		this.socket = undefined;
		if (socket && !socket.destroyed) {
			await new Promise<void>((resolve) => {
				socket.once("close", () => resolve());
				socket.end();
				setTimeout(() => {
					socket.destroy();
					resolve();
				}, 500).unref();
			});
		}
	}

	/** @internal */
	dropSubscription(sub: SubscriptionImpl): void {
		this.subscriptions.delete(sub);
		if (sub.serverId) {
			this.byServerId.delete(sub.serverId);
			if (this._status === "connected") {
				void this.rawRequest("events.unsubscribe", { subscriptionId: sub.serverId }).catch(() => undefined);
			}
		}
	}

	// ------------------------------------------------------------------ internals

	private isClosed(): boolean {
		return this._status === "closed";
	}

	private setStatus(status: ClientStatus, error?: Error): void {
		if (this._status === status) return;
		this._status = status;
		for (const listener of [...this.statusListeners]) {
			try {
				listener(status, error);
			} catch {
				// ignore
			}
		}
	}

	private waitConnected(): Promise<void> {
		return new Promise((resolve, reject) => {
			const waiter = { resolve, reject };
			this.connectedWaiters.push(waiter);
			const timer = setTimeout(() => {
				this.connectedWaiters = this.connectedWaiters.filter((w) => w !== waiter);
				reject(new HelmError(ErrorCode.Unavailable, "not connected to helmd"));
			}, this.options.requestTimeoutMs ?? 30_000);
			timer.unref();
			const done = waiter.resolve;
			waiter.resolve = () => {
				clearTimeout(timer);
				done();
			};
		});
	}

	private async open(): Promise<void> {
		const socket = await new Promise<Socket>((resolve, reject) => {
			const s = createConnection(this.options.socketPath);
			s.once("connect", () => {
				s.off("error", reject);
				resolve(s);
			});
			s.once("error", reject);
		});
		if (this.isClosed()) {
			socket.destroy();
			throw new HelmError(ErrorCode.Unavailable, "client closed");
		}
		this.socket = socket;
		const reader = new LineReader((line) => this.handleLine(line));
		socket.on("data", (chunk) => {
			try {
				reader.push(chunk);
			} catch {
				socket.destroy();
			}
		});
		socket.on("error", () => {
			// "close" follows
		});
		socket.on("close", () => this.handleClose(socket));

		try {
			const hello = { ...this.options.hello, protocolVersion: PROTOCOL_VERSION };
			try {
				this._hello = (await this.rawRequest("hello", hello)) as HelloResult;
			} catch (error) {
				// An older helmd knows the dispatch role only by its old name (`bridge`).
				const legacy = legacyRoleName(hello.role);
				if (!legacy || !(error instanceof HelmError) || error.code !== ErrorCode.InvalidParams) throw error;
				const result = (await this.rawRequest("hello", { ...hello, role: legacy })) as HelloResult;
				this._hello = { ...result, role: resolveRole(hello.role) ?? result.role };
			}
		} catch (error) {
			// Detach first so the close event does not start a reconnect loop of its own.
			if (this.socket === socket) this.socket = undefined;
			socket.destroy();
			throw error;
		}
		if (this.isClosed()) {
			if (this.socket === socket) this.socket = undefined;
			socket.destroy();
			throw new HelmError(ErrorCode.Unavailable, "client closed");
		}
		this.setStatus("connected");
		for (const waiter of this.connectedWaiters.splice(0)) waiter.resolve();
	}

	private async startSubscription(sub: SubscriptionImpl, sinceSeq: number | undefined): Promise<void> {
		const params: EventsSubscribeParams = { ...sub.params };
		if (sinceSeq !== undefined && sinceSeq >= 0) params.sinceSeq = sinceSeq;
		else delete params.sinceSeq;
		const result = (await this.rawRequest("events.subscribe", params)) as ResultOf<"events.subscribe">;
		// The event log was reset (head below our cursor): resume from the new head.
		if (sinceSeq !== undefined && result.headSeq < sinceSeq) sub.lastSeq = result.headSeq;
		if (sub.closed) {
			this.orphanEvents.delete(result.subscriptionId);
			void this.rawRequest("events.unsubscribe", { subscriptionId: result.subscriptionId }).catch(() => undefined);
			return;
		}
		if (sub.serverId) this.byServerId.delete(sub.serverId);
		sub.serverId = result.subscriptionId;
		this.byServerId.set(result.subscriptionId, sub);
		// Live-only subscriptions start at the head, so a reconnect resumes from there.
		if (sub.lastSeq < 0 && sinceSeq === undefined) sub.lastSeq = result.headSeq;
		const early = this.orphanEvents.get(result.subscriptionId);
		this.orphanEvents.delete(result.subscriptionId);
		for (const event of early ?? []) sub.deliver(event);
	}

	private rawRequest(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
		const socket = this.socket;
		if (!socket || socket.destroyed)
			return Promise.reject(new HelmError(ErrorCode.Unavailable, "not connected to helmd"));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => {
					this.pending.delete(id);
					reject(new HelmError(ErrorCode.Unavailable, `${method} timed out`, { reason: "timeout" }));
				},
				timeoutMs ?? this.options.requestTimeoutMs ?? 30_000,
			);
			timer.unref();
			this.pending.set(id, { resolve, reject, timer });
			socket.write(encodeLine({ jsonrpc: "2.0", id, method, params }));
		});
	}

	private handleLine(line: string): void {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (isResponse(message)) {
			this.handleResponse(message);
			return;
		}
		if (isNotification(message) && message.method === EVENT_NOTIFICATION) {
			const params = message.params as EventNotificationParams;
			const sub = this.byServerId.get(params.subscriptionId);
			if (sub) {
				sub.deliver(params.event);
			} else {
				const list = this.orphanEvents.get(params.subscriptionId) ?? [];
				if (list.length < 100_000) list.push(params.event);
				this.orphanEvents.set(params.subscriptionId, list);
			}
			return;
		}
		if (isNotification(message)) {
			// An older helmd sends Orchestrator's notifications under their old names (`bridge.event`).
			const method = resolveMethodAlias(message.method);
			for (const listener of [...(this.notificationListeners.get(method) ?? [])]) {
				try {
					listener(message.params);
				} catch {
					// a listener's failure is its own
				}
			}
		}
	}

	private handleResponse(message: JsonRpcResponse): void {
		if (typeof message.id !== "number") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		clearTimeout(pending.timer);
		if ("error" in message)
			pending.reject(new HelmError(message.error.code, message.error.message, message.error.data));
		else pending.resolve(message.result);
	}

	private failPending(error: Error): void {
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}

	private handleClose(socket: Socket): void {
		if (this.socket !== socket) return;
		this.socket = undefined;
		this.failPending(new HelmError(ErrorCode.Unavailable, "connection to helmd lost"));
		for (const sub of this.subscriptions) sub.serverId = undefined;
		this.byServerId.clear();
		this.orphanEvents.clear();
		if (this._status === "closed") return;
		// A reconnect attempt in flight handles its own failure (and schedules the next one).
		if (this.attemptInFlight) return;
		if (this.options.reconnect === false) {
			void this.close();
			return;
		}
		this.setStatus("reconnecting");
		this.scheduleReconnect(this.options.backoff?.initialMs ?? 200);
	}

	private scheduleReconnect(delayMs: number): void {
		const max = this.options.backoff?.maxMs ?? 5000;
		this.reconnectTimer = setTimeout(async () => {
			if (this.isClosed()) return;
			this.attemptInFlight = true;
			try {
				await this.options.beforeReconnect?.();
				if (this.isClosed()) return;
				await this.open();
				for (const sub of [...this.subscriptions]) {
					await this.startSubscription(sub, sub.lastSeq >= 0 ? sub.lastSeq : undefined);
				}
				this.attemptInFlight = false;
			} catch (error) {
				this.attemptInFlight = false;
				// close() may have run during the awaits above
				if (this.isClosed()) return;
				const socket = this.socket;
				this.socket = undefined;
				socket?.destroy();
				// A rejected hello will not get better by retrying.
				if (
					error instanceof HelmError &&
					(error.code === ErrorCode.VersionMismatch || error.code === ErrorCode.Unauthorized)
				) {
					this.setStatus("reconnecting", error);
					void this.close();
					return;
				}
				this.failPending(new HelmError(ErrorCode.Unavailable, "connection to helmd lost"));
				this.setStatus("reconnecting", error as Error);
				this.scheduleReconnect(Math.min(delayMs * 2, max));
			} finally {
				this.attemptInFlight = false;
			}
		}, delayMs);
	}
}
