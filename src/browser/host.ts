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
import { decodeJson } from "../protocol/schema.ts";
import { cachedMentionSource, type MentionSource, toMentionCaptain } from "../extension/dispatch/mentions.ts";
import { compose } from "./compose.ts";
import { type CaptainHint, MAX_HINTS } from "./context-block.ts";
import { browserConversation, DEFAULT_CONVERSATION } from "./conversation.ts";
import { encodeFrame, FrameDecoder, FrameTooLargeError, MAX_HOST_MESSAGE_BYTES } from "./framing.ts";
import { type LocalServer, localPort, matchTab } from "./match.ts";
import {
	type BrowserPush,
	BrowserRequest,
	type BrowserResponse,
	ConversationParams,
	FORWARDED_EVENTS,
	MatchParams,
	MentionsParams,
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

export class NativeHost {
	private readonly options: NativeHostOptions;
	private client: HelmClient | undefined;
	private connecting: Promise<HelmClient> | undefined;
	private subscription: Subscription | undefined;
	private closed = false;
	/** Captains for `@` completion, cached a few seconds while the user types. */
	private readonly captains: MentionSource = cachedMentionSource(async () => {
		const { captains } = await (await this.helm()).request("captain.list", { includeArchived: true });
		return captains.map(toMentionCaptain);
	});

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
			case "match":
				return this.match(decode(MatchParams, params).url);
			case "conversation": {
				const p = decode(ConversationParams, params);
				const read = await (await this.helm()).request("dispatch.read", { limit: 400 });
				return { items: browserConversation(read.items, p.limit ?? DEFAULT_CONVERSATION) };
			}
			case "send": {
				const p = decode(SendParams, params);
				if (!p.text.trim() && !p.images?.length) throw new HelmError(ErrorCode.InvalidParams, "empty message");
				// The Helm app's path: the message reaches Dispatch as the user's, and its router decides.
				const result = await (await this.helm()).request("dispatch.send", {
					text: p.text,
					...(p.images?.length ? { images: p.images } : {}),
				});
				return { disposition: result.disposition };
			}
			case "mentions": {
				const p = decode(MentionsParams, params);
				const captains = (await this.captains(new AbortController().signal)) ?? [];
				return compose(p.text, p.cursor ?? p.text.length, captains);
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
		const byId = new Map(captains.map((c) => [c.captain.id, c.captain]));
		const hints: CaptainHint[] = result.candidates.slice(0, MAX_HINTS).flatMap((c) => {
			const captain = byId.get(c.captainId);
			if (!captain) return [];
			const hint: CaptainHint = { captainId: c.captainId, name: captain.name, why: c.why };
			if (captain.projectDir) hint.projectDir = captain.projectDir;
			return [hint];
		});
		return {
			...result,
			hints,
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
