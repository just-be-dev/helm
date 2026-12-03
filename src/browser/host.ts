/**
 * The native messaging host: Chrome starts it (through the wrapper `helm browser install` writes)
 * when the extension calls `chrome.runtime.connectNative`, and talks to it over stdin/stdout in
 * length-prefixed JSON frames. It connects to helmd as a `cli` client and answers the small set
 * of requests in `messages.ts`; it never exposes arbitrary helmd methods to the page side.
 */

import type { Readable, Writable } from "node:stream";
import type { HelmClient, Subscription } from "../client/index.ts";
import { ErrorCode, HelmError } from "../protocol/errors.ts";
import type { HelmEvent } from "../protocol/events.ts";
import type { CaptainInfo } from "../protocol/methods.ts";
import type { TranscriptItem } from "../protocol/model.ts";
import { decodeJson } from "../protocol/schema.ts";
import { encodeFrame, FrameDecoder, FrameTooLargeError, MAX_HOST_MESSAGE_BYTES } from "./framing.ts";
import { type LocalServer, localPort, matchTab } from "./match.ts";
import {
	type BrowserPush,
	BrowserRequest,
	type BrowserResponse,
	CaptainParams,
	type CaptainSummary,
	type ConversationItem,
	FORWARDED_EVENTS,
	MatchParams,
	SendParams,
} from "./messages.ts";

export interface NativeHostOptions {
	/** Connect to helmd (called again after a failed attempt, on the next request). */
	connect: () => Promise<HelmClient>;
	/** Write one frame to the browser. */
	write: (frame: Buffer) => void;
	/** Find the dev server on a localhost port (`ports.ts`). */
	findServer: (port: number) => Promise<LocalServer>;
	helmHome: string;
	worktreesDir: string;
	homeDir?: string;
	version: string;
	/** Diagnostics (stderr: Chrome shows a native host's stderr in its own log). */
	log?: (line: string) => void;
}

/** Longest text of one conversation item sent to the panel. */
const ITEM_TEXT_MAX = 6000;
const DEFAULT_CONVERSATION = 30;

export function summarizeCaptain(info: CaptainInfo): CaptainSummary {
	const s: CaptainSummary = {
		id: info.captain.id,
		name: info.captain.name,
		headline: info.digest.headline,
		deployments: info.digest.deployments ?? [],
		needsYou: info.digest.needsYou.length,
		state: info.thread.state,
		threadId: info.thread.id,
	};
	if (info.captain.alias) s.alias = info.captain.alias;
	if (info.captain.projectDir) s.projectDir = info.captain.projectDir;
	return s;
}

/** The user's messages and the captain's text replies, newest last, at most `limit`. */
export function toConversation(items: readonly TranscriptItem[], limit = DEFAULT_CONVERSATION): ConversationItem[] {
	const out: ConversationItem[] = [];
	for (const item of items) {
		if (item.role !== "user" && item.role !== "assistant") continue;
		const text = item.text.trim();
		if (!text) continue;
		out.push({
			entryId: item.entryId,
			timestamp: item.timestamp,
			role: item.role === "user" ? "user" : "captain",
			text: text.length > ITEM_TEXT_MAX ? `${text.slice(0, ITEM_TEXT_MAX)}…` : text,
		});
	}
	return out.slice(-Math.max(1, limit));
}

export class NativeHost {
	private readonly options: NativeHostOptions;
	private client: HelmClient | undefined;
	private connecting: Promise<HelmClient> | undefined;
	private subscription: Subscription | undefined;
	private closed = false;

	constructor(options: NativeHostOptions) {
		this.options = options;
	}

	/** Handle one decoded frame from the browser. */
	async handle(message: unknown): Promise<void> {
		const decoded = decodeJson(BrowserRequest, message);
		if (!decoded.ok) {
			this.options.log?.(`bad request: ${decoded.error}`);
			return;
		}
		const { id, method, params } = decoded.value;
		try {
			const result = await this.dispatch(method, params);
			this.send({ id, result });
		} catch (error) {
			const e =
				error instanceof HelmError
					? { code: error.code, message: error.message }
					: { code: ErrorCode.InternalError, message: (error as Error).message ?? String(error) };
			this.send({ id, error: e });
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		await this.subscription?.close().catch(() => undefined);
		await this.client?.close().catch(() => undefined);
	}

	private send(message: BrowserResponse | BrowserPush): void {
		if (this.closed) return;
		let frame: Buffer;
		try {
			frame = encodeFrame(message, MAX_HOST_MESSAGE_BYTES);
		} catch (error) {
			if (!(error instanceof FrameTooLargeError) || !("id" in message)) throw error;
			frame = encodeFrame({
				id: message.id,
				error: { code: ErrorCode.InternalError, message: `reply too large for the browser (${error.bytes} bytes)` },
			});
		}
		this.options.write(frame);
	}

	private async helm(): Promise<HelmClient> {
		if (this.client) return this.client;
		this.connecting ??= this.options.connect().then(
			(client) => {
				this.client = client;
				client.onStatus((status) => {
					if (status === "connected") this.send({ push: "status", status: "connected" });
					else if (status === "reconnecting") this.send({ push: "status", status: "disconnected" });
				});
				return client;
			},
			(error: Error) => {
				this.connecting = undefined;
				throw new HelmError(ErrorCode.Unavailable, `cannot reach helmd: ${error.message}`);
			},
		);
		return this.connecting;
	}

	private async dispatch(method: string, params: unknown): Promise<unknown> {
		switch (method) {
			case "hello": {
				let connected = false;
				try {
					connected = (await this.helm()).status === "connected";
				} catch {
					// reported as connected: false
				}
				return { version: this.options.version, helmHome: this.options.helmHome, connected };
			}
			case "captains": {
				const { captains } = await (await this.helm()).request("captain.list", {});
				return { captains: captains.map(summarizeCaptain) };
			}
			case "match":
				return this.match(decode(MatchParams, params).url);
			case "captain": {
				const p = decode(CaptainParams, params);
				const helm = await this.helm();
				const info = await helm.request("captain.get", { captainId: p.captainId });
				const read = await helm.request("thread.read", { threadId: info.thread.id, transcript: true, limit: 300 });
				const conversation = toConversation(read.transcript?.items ?? [], p.limit ?? DEFAULT_CONVERSATION);
				return { captain: summarizeCaptain(info), needsYou: info.digest.needsYou, conversation };
			}
			case "send": {
				const p = decode(SendParams, params);
				if (!p.text.trim() && !p.images?.length) throw new HelmError(ErrorCode.InvalidParams, "empty message");
				const result = await (await this.helm()).request("captain.send", {
					captainId: p.captainId,
					text: p.text,
					fromUser: true,
					...(p.messageId ? { messageId: p.messageId } : {}),
					...(p.images?.length ? { images: p.images } : {}),
				});
				return {
					messageId: result.messageId,
					delivery: result.delivery,
					...(result.duplicate ? { duplicate: true } : {}),
				};
			}
			case "subscribe": {
				if (!this.subscription) {
					this.subscription = await (await this.helm()).subscribe(
						{ types: [...FORWARDED_EVENTS] },
						(event: HelmEvent) => this.send({ push: "event", event }),
					);
				}
				return { subscribed: true };
			}
			default:
				throw new HelmError(ErrorCode.MethodNotFound, `unknown method ${method}`);
		}
	}

	private async match(url: string): Promise<unknown> {
		const { captains } = await (await this.helm()).request("captain.list", {});
		const port = localPort(url);
		const server = port !== undefined ? await this.options.findServer(port) : undefined;
		const result = matchTab({
			url,
			captains: captains.map((c) => ({
				id: c.captain.id,
				name: c.captain.name,
				...(c.captain.projectDir ? { projectDir: c.captain.projectDir } : {}),
				...(c.digest.deployments ? { deployments: c.digest.deployments } : {}),
			})),
			...(server ? { server } : {}),
			worktreesDir: this.options.worktreesDir,
			...(this.options.homeDir ? { homeDir: this.options.homeDir } : {}),
		});
		return {
			...result,
			...(server?.cwd ? { serverCwd: server.cwd } : {}),
			...(server?.command ? { serverCommand: server.command } : {}),
		};
	}
}

function decode<S extends Parameters<typeof decodeJson>[0]>(schema: S, value: unknown): S["Type"] {
	const r = decodeJson(schema, value ?? {});
	if (!r.ok) throw new HelmError(ErrorCode.InvalidParams, r.error);
	return r.value;
}

/**
 * Run the host on a pair of streams (stdin/stdout in production). Resolves when the input ends
 * (Chrome closed the port) and the host has shut down.
 */
export async function serveNativeHost(
	input: Readable,
	output: Writable,
	options: Omit<NativeHostOptions, "write">,
): Promise<void> {
	const host = new NativeHost({ ...options, write: (frame) => output.write(frame) });
	const decoder = new FrameDecoder();
	const inflight = new Set<Promise<void>>();
	await new Promise<void>((resolve) => {
		input.on("data", (chunk: Buffer) => {
			let messages: unknown[];
			try {
				messages = decoder.push(chunk);
			} catch (error) {
				options.log?.(`bad frame: ${(error as Error).message}`);
				input.destroy();
				resolve();
				return;
			}
			for (const message of messages) {
				const p = host.handle(message).finally(() => inflight.delete(p));
				inflight.add(p);
			}
		});
		input.once("end", () => resolve());
		input.once("close", () => resolve());
	});
	await Promise.allSettled([...inflight]);
	await host.close();
}
