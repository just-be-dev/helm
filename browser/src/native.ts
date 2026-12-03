/**
 * The side panel's line to the native host (`chrome.runtime.connectNative`): request/response by
 * id, plus pushed events and connection status. Reconnects on the next request after the host
 * exits (Chrome ends the host when the port closes, and starts it again on connect).
 */

import type { BrowserMethod, BrowserMethods, BrowserPush } from "../../src/browser/messages.ts";

export const NATIVE_HOST_NAME = "dev.helm.browser";

type Pending = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

export class HostError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.name = "HostError";
		this.code = code;
	}
}

export class NativeLink {
	private port: chrome.runtime.Port | undefined;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly onPush: (push: BrowserPush) => void;
	private readonly onDisconnect: (message: string) => void;

	constructor(handlers: { onPush: (push: BrowserPush) => void; onDisconnect: (message: string) => void }) {
		this.onPush = handlers.onPush;
		this.onDisconnect = handlers.onDisconnect;
	}

	private connect(): chrome.runtime.Port {
		if (this.port) return this.port;
		const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
		port.onMessage.addListener(
			(
				message: { id?: number; result?: unknown; error?: { code: number; message: string } } & Partial<BrowserPush>,
			) => {
				if (typeof message.id === "number") {
					const p = this.pending.get(message.id);
					if (!p) return;
					this.pending.delete(message.id);
					clearTimeout(p.timer);
					if (message.error) p.reject(new HostError(message.error.code, message.error.message));
					else p.resolve(message.result);
				} else if (message.push) this.onPush(message as BrowserPush);
			},
		);
		port.onDisconnect.addListener(() => {
			const reason = chrome.runtime.lastError?.message ?? "the Helm native host exited";
			this.port = undefined;
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.reject(new HostError(-1, reason));
			}
			this.pending.clear();
			this.onDisconnect(reason);
		});
		this.port = port;
		return port;
	}

	request<M extends BrowserMethod>(
		method: M,
		...[params]: BrowserMethods[M]["params"] extends undefined ? [] : [BrowserMethods[M]["params"]]
	): Promise<BrowserMethods[M]["result"]> {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new HostError(-2, `${method} timed out`));
			}, 60_000);
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
			try {
				this.connect().postMessage(params === undefined ? { id, method } : { id, method, params });
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	close(): void {
		this.port?.disconnect();
		this.port = undefined;
	}
}
