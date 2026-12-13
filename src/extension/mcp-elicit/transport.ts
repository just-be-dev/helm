/**
 * `ElicitingTransport` (plan-elicit-v2 §3.2, T4): wraps a thread's MCP transport so a server can
 * ask the user through Helm. Pi's `McpClient` never sees an elicitation:
 *
 * - **Capabilities.** `elicitation: { form, url }` goes into `initialize` and, on the stateless
 *   revision (2026-07-28), into every request's `_meta["io.modelcontextprotocol/clientCapabilities"]`.
 * - **`-32042` (URLElicitationRequiredError, 2025-11-25)** to a `tools/call`: each URL elicitation
 *   in `data.elicitations` is asked; on accept the identical call is sent again.
 * - **`input_required` (MRTR, 2026-07-28)** to a `tools/call`: each `elicitation/create` in
 *   `inputRequests` is asked; the call is sent again with `inputResponses` and the `requestState`.
 *
 * A URL elicitation answered "accept" is not asked again when the server repeats it (the approval is
 * still pending in the browser): the call is retried after `retryDelayMs` until it returns. Every
 * retry is a new JSON-RPC id; the final response goes to Pi under its original id. While waiting,
 * a synthetic `notifications/progress` every `keepaliveMs` resets Pi's request timeout. When Pi
 * aborts the call (signal, `notifications/cancelled`, timeout), an MRTR server is told `decline`
 * and the open items are dropped.
 * - **`elicitation/create` requests** from the server (on an SSE stream or stdio): asked the same
 *   way and answered with the `ElicitResult`; a `notifications/cancelled` for one drops its item.
 *
 * The transport types are declared here (structurally Pi's `McpTransport` from
 * `@earendil-works/pi-mcp`), so this module needs no runtime import.
 */

import { type ElicitRequest, type ElicitResult, validateContent } from "../../protocol/elicitation-map.ts";
import type { ElicitationOpenParams, EventsSubscribeParams, HelmEvent, NeedsYouOutcome } from "../../protocol/index.ts";

// ------------------------------------------------------------------ MCP transport shape

type JsonRpcId = string | number;
type Json = Record<string, unknown>;

export interface JsonRpcMessage {
	jsonrpc: "2.0";
	id?: JsonRpcId;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface McpTransportSendOptions {
	signal?: AbortSignal;
	headers?: Record<string, string>;
}

export interface McpTransport {
	start(): Promise<void>;
	send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void>;
	close(): Promise<void>;
	onMessage(listener: (message: JsonRpcMessage) => void): () => void;
	onError(listener: (error: Error) => void): () => void;
	onClose(listener: () => void): () => void;
	readonly sendsHeaders?: boolean;
	setProtocolVersion?(version: string): void;
}

// ------------------------------------------------------------------ the Helm side

/** An open elicitation: a needs-you item and the user's answer to come. */
export interface ElicitHandle {
	itemId: string;
	answer: Promise<ElicitResult>;
}

/** How the transport asks the user (helmd's `elicitation.open`/`close`; a script in tests). */
export interface Elicitor {
	open(req: ElicitRequest): Promise<ElicitHandle>;
	close(itemId: string, outcome: NeedsYouOutcome): Promise<void>;
}

export interface ElicitingTransportOptions {
	/** The MCP server's name, as in mcp.json (shown on the item). */
	server: string;
	elicitor: Elicitor;
	/** Synthetic progress interval while waiting on the user. Default 20 s. */
	keepaliveMs?: number;
	/** Pause before re-sending a call whose elicitations were all answered already. Default 1 s. */
	retryDelayMs?: number;
	/**
	 * A `tools/call` is about to ask the user (once per call): an elicitation of its own, or a server
	 * `elicitation/create` request while it is in flight. Pi's tool call id is not on the wire, so the
	 * caller matches the tool name and arguments (index.ts), to keep the fallback mirror off it.
	 */
	onElicited?: (call: { tool: string; arguments: unknown }) => void;
}

export const URL_ELICITATION_REQUIRED = -32042;
export const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
export const ELICITATION_CAPABILITY = { form: {}, url: {} } as const;
export const KEEPALIVE_MESSAGE = "waiting for approval in Helm";

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

const withElicitation = (caps: unknown): Json => ({
	...(isObject(caps) ? caps : {}),
	elicitation: { ...ELICITATION_CAPABILITY },
});

/** A request with the elicitation capability declared (initialize and stateless `_meta`). */
export function injectCapabilities(message: JsonRpcMessage): JsonRpcMessage {
	if (message.method === undefined || message.id === undefined || !isObject(message.params)) return message;
	let params = message.params;
	if (message.method === "initialize") params = { ...params, capabilities: withElicitation(params.capabilities) };
	const meta = params._meta;
	if (isObject(meta) && CLIENT_CAPABILITIES_META in meta)
		params = {
			...params,
			_meta: { ...meta, [CLIENT_CAPABILITIES_META]: withElicitation(meta[CLIENT_CAPABILITIES_META]) },
		};
	return params === message.params ? message : { ...message, params };
}

/** Reads an MCP elicitation's params (`elicitation/create` or a `-32042` entry). */
function elicitRequest(server: string, params: unknown): (ElicitRequest & { elicitationId?: string }) | undefined {
	if (!isObject(params)) return undefined;
	const message = typeof params.message === "string" ? params.message : "";
	const elicitationId = typeof params.elicitationId === "string" ? params.elicitationId : undefined;
	if (params.mode === "url") {
		if (typeof params.url !== "string") return undefined;
		return { server, mode: "url", message, url: params.url, ...(elicitationId ? { elicitationId } : {}) };
	}
	if (params.mode === undefined || params.mode === "form") {
		if (!isObject(params.requestedSchema)) return undefined;
		return { server, mode: "form", message, requestedSchema: params.requestedSchema };
	}
	return undefined;
}

type Round =
	| { kind: "legacy"; requests: (ElicitRequest & { elicitationId?: string })[] }
	| {
			kind: "mrtr";
			requests: [string, ElicitRequest & { elicitationId?: string }][];
			requestState: string | undefined;
	  };

/** What a `tools/call` response asks for, or undefined when it is final for Pi. */
function readRound(server: string, response: JsonRpcMessage): Round | undefined {
	if (response.error?.code === URL_ELICITATION_REQUIRED) {
		const data = response.error.data;
		const list = isObject(data) && Array.isArray(data.elicitations) ? data.elicitations : [];
		const requests = list.map((e) => elicitRequest(server, e));
		if (requests.length === 0 || requests.some((r) => r?.mode !== "url")) return undefined;
		return { kind: "legacy", requests: requests as (ElicitRequest & { elicitationId?: string })[] };
	}
	const result = response.result;
	if (!isObject(result) || result.resultType !== "input_required" || !isObject(result.inputRequests)) return undefined;
	const requests: [string, ElicitRequest & { elicitationId?: string }][] = [];
	for (const [key, input] of Object.entries(result.inputRequests)) {
		// Only elicitations: anything else (sampling, roots) goes to Pi, which says it cannot.
		if (!isObject(input) || input.method !== "elicitation/create") return undefined;
		const req = elicitRequest(server, input.params);
		if (!req) return undefined;
		requests.push([key, req]);
	}
	if (requests.length === 0) return undefined;
	const requestState = typeof result.requestState === "string" ? result.requestState : undefined;
	return { kind: "mrtr", requests, requestState };
}

class Aborted extends Error {}

/** What asking the user needs: an abort signal and the items opened. */
interface Asker {
	abort: AbortController;
	/** Items opened, by elicitation key; `result` once answered. */
	items: Map<string, { itemId: string; result?: ElicitResult }>;
}

interface Call extends Asker {
	origId: JsonRpcId;
	request: JsonRpcMessage & { params: Json };
	headers: Record<string, string> | undefined;
	progressToken: JsonRpcId | undefined;
	/** The id of the attempt in flight (the original id first). */
	wireId: JsonRpcId;
	/** Resolves with the response to the attempt in flight. */
	response: ((message: JsonRpcMessage) => void) | undefined;
	lastState: { keys: string[]; requestState: string | undefined } | undefined;
	keepalive: NodeJS.Timeout | undefined;
	progress: number;
	done: boolean;
	/** `onElicited` was called for it. */
	reported?: boolean;
}

export class ElicitingTransport implements McpTransport {
	readonly #inner: McpTransport;
	readonly #opts: Required<ElicitingTransportOptions>;
	readonly #listeners = new Set<(message: JsonRpcMessage) => void>();
	/** Calls being tracked, by the id of their attempt in flight. */
	readonly #byWire = new Map<JsonRpcId, Call>();
	readonly #byOrig = new Map<JsonRpcId, Call>();
	/** Ids of fire-and-forget requests (abort's decline) whose responses Pi must not see. */
	readonly #ignored = new Set<JsonRpcId>();
	/** Aborted calls' attempt in flight, by original id, for Pi's `notifications/cancelled` that follows. */
	readonly #abortedWire = new Map<JsonRpcId, JsonRpcId>();
	/** Server `elicitation/create` requests being asked, by their JSON-RPC id. */
	readonly #serverRequests = new Map<JsonRpcId, Asker>();
	#nextId = 1;

	constructor(inner: McpTransport, options: ElicitingTransportOptions) {
		this.#inner = inner;
		this.#opts = { keepaliveMs: 20_000, retryDelayMs: 1_000, onElicited: () => {}, ...options };
		inner.onMessage((message) => this.#receive(message));
	}

	get sendsHeaders(): boolean | undefined {
		return this.#inner.sendsHeaders;
	}

	setProtocolVersion(version: string): void {
		this.#inner.setProtocolVersion?.(version);
	}

	start(): Promise<void> {
		return this.#inner.start();
	}

	async close(): Promise<void> {
		for (const call of [...this.#byOrig.values()]) this.#abort(call);
		for (const id of [...this.#serverRequests.keys()]) this.#dropServerRequest(id);
		await this.#inner.close();
	}

	onMessage(listener: (message: JsonRpcMessage) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	onError(listener: (error: Error) => void): () => void {
		return this.#inner.onError(listener);
	}

	onClose(listener: () => void): () => void {
		return this.#inner.onClose(listener);
	}

	async send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void> {
		if (message.method === "notifications/cancelled" && message.id === undefined && isObject(message.params)) {
			const origId = message.params.requestId as JsonRpcId;
			const call = this.#byOrig.get(origId);
			if (call) this.#abort(call);
			// The server knows the attempt in flight under its own id. Pi aborts the send signal
			// before it sends this, so the call may be gone already.
			const wireId = this.#abortedWire.get(origId);
			if (wireId !== undefined) {
				this.#abortedWire.delete(origId);
				if (wireId !== origId)
					return this.#inner.send({ ...message, params: { ...message.params, requestId: wireId } });
			}
		}
		const out = injectCapabilities(message);
		if (out.method !== "tools/call" || out.id === undefined || !isObject(out.params))
			return this.#inner.send(out, options);
		const params = out.params;
		const meta = params._meta;
		const progressToken = isObject(meta) ? (meta.progressToken as JsonRpcId | undefined) : undefined;
		const call: Call = {
			origId: out.id,
			request: { ...out, params },
			headers: options?.headers,
			progressToken,
			wireId: out.id,
			response: undefined,
			abort: new AbortController(),
			items: new Map(),
			lastState: undefined,
			keepalive: undefined,
			progress: 0,
			done: false,
		};
		// Pi aborts its send signal once it stops waiting (answered, cancelled or timed out).
		options?.signal?.addEventListener("abort", () => this.#abort(call), { once: true });
		this.#byOrig.set(call.origId, call);
		const first = this.#attempt(call, out);
		void this.#run(call, first);
	}

	// ------------------------------------------------------------------ the call loop

	/** Sends one attempt; resolves with its response. */
	#attempt(call: Call, message: JsonRpcMessage): Promise<JsonRpcMessage> {
		const id = message.id as JsonRpcId;
		call.wireId = id;
		this.#byWire.set(id, call);
		return new Promise<JsonRpcMessage>((resolve, reject) => {
			call.response = resolve;
			const onAbort = () => reject(new Aborted());
			if (call.abort.signal.aborted) return onAbort();
			call.abort.signal.addEventListener("abort", onAbort, { once: true });
			this.#inner
				.send(message, { signal: call.abort.signal, ...(call.headers ? { headers: call.headers } : {}) })
				.catch(reject);
		}).finally(() => {
			this.#byWire.delete(id);
			call.response = undefined;
		});
	}

	async #run(call: Call, first: Promise<JsonRpcMessage>): Promise<void> {
		let pending = first;
		try {
			for (;;) {
				const response = await pending;
				const round = readRound(this.#opts.server, response);
				if (!round) return this.#finish(call, { ...response, id: call.origId });
				if (round.kind === "mrtr")
					call.lastState = { keys: round.requests.map(([k]) => k), requestState: round.requestState };
				this.#startKeepalive(call);
				const { answers, asked } = await this.#ask(call, round);
				if (round.kind === "legacy") {
					const refused = answers.findIndex((a) => a.action !== "accept");
					if (refused >= 0) {
						const req = round.requests[refused] as ElicitRequest;
						return this.#finish(call, {
							jsonrpc: "2.0",
							id: call.origId,
							result: {
								content: [
									{
										type: "text",
										text: `${req.server}: ${answers[refused]?.action === "cancel" ? "cancelled" : "declined"} in Helm (${req.message})`,
									},
								],
								isError: true,
							},
						});
					}
				}
				if (!asked) await this.#sleep(call, this.#opts.retryDelayMs);
				let params = call.request.params;
				if (round.kind === "mrtr") {
					const inputResponses: Json = {};
					round.requests.forEach(([key], i) => {
						inputResponses[key] = answers[i];
					});
					params = {
						...params,
						inputResponses,
						...(round.requestState === undefined ? {} : { requestState: round.requestState }),
					};
				}
				pending = this.#attempt(call, { ...call.request, id: this.#newId(), params });
			}
		} catch (error) {
			if (error instanceof Aborted || call.abort.signal.aborted) return;
			this.#finish(call, {
				jsonrpc: "2.0",
				id: call.origId,
				error: { code: -32603, message: `Helm elicitation failed: ${(error as Error).message}` },
			});
		}
	}

	/** Answers one round: asks what is new, reuses accepted URL elicitations. */
	async #ask(call: Call, round: Round): Promise<{ answers: ElicitResult[]; asked: boolean }> {
		const list: [string, ElicitRequest & { elicitationId?: string }][] =
			round.kind === "mrtr" ? round.requests : round.requests.map((r, i) => [r.elicitationId ?? `#${i}`, r]);
		const answers: ElicitResult[] = [];
		let asked = false;
		for (const [key, req] of list) {
			// The same URL elicitation again: the user is deciding in the browser.
			const reuseKey = req.mode === "url" && req.elicitationId ? `url:${req.elicitationId}` : undefined;
			const known = reuseKey ? call.items.get(reuseKey) : undefined;
			if (known?.result?.action === "accept") {
				answers.push(known.result);
				continue;
			}
			asked = true;
			answers.push(await this.#elicit(call, reuseKey ?? `${key}:${this.#nextId++}`, req));
		}
		return { answers, asked };
	}

	/** Opens one item and waits for a valid answer (a form answer failing the schema is asked again). */
	/** Tells `onElicited` about a call that asks the user (once per call). */
	#reportElicited(call: Call): void {
		if (call.reported || call.done) return;
		call.reported = true;
		try {
			this.#opts.onElicited({ tool: String(call.request.params.name), arguments: call.request.params.arguments });
		} catch {
			// The fallback mirror's bookkeeping must not break the call.
		}
	}

	async #elicit(call: Asker, key: string, req: ElicitRequest): Promise<ElicitResult> {
		if ("request" in call) this.#reportElicited(call as Call);
		let ask: ElicitRequest = req;
		for (;;) {
			const handle = await this.#abortable(call, this.#opts.elicitor.open(ask));
			call.items.set(key, { itemId: handle.itemId });
			const result = await this.#abortable(call, handle.answer);
			if (req.mode === "form" && result.action === "accept") {
				const check = validateContent(req.requestedSchema, result.content ?? {});
				if (!check.ok) {
					call.items.delete(key);
					void this.#opts.elicitor.close(handle.itemId, "dropped").catch(() => undefined);
					ask = { ...req, message: `${req.message} (last answer: ${check.error})` };
					continue;
				}
				call.items.set(key, { itemId: handle.itemId, result: check.result });
				return check.result;
			}
			call.items.set(key, { itemId: handle.itemId, result });
			return result;
		}
	}

	#abortable<T>(call: Asker, promise: Promise<T>): Promise<T> {
		const signal = call.abort.signal;
		if (signal.aborted) return Promise.reject(new Aborted());
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => reject(new Aborted());
			signal.addEventListener("abort", onAbort, { once: true });
			promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	#sleep(call: Call, ms: number): Promise<void> {
		return this.#abortable(call, new Promise<void>((resolve) => setTimeout(resolve, ms)));
	}

	#newId(): string {
		return `helm-elicit-${this.#nextId++}`;
	}

	// ------------------------------------------------------------------ keepalive, finish, abort

	#startKeepalive(call: Call): void {
		if (call.keepalive || call.progressToken === undefined) return;
		const tick = () => this.#progress(call);
		tick();
		call.keepalive = setInterval(tick, this.#opts.keepaliveMs);
	}

	#progress(call: Call): void {
		if (call.done || call.progressToken === undefined) return;
		this.#emit({
			jsonrpc: "2.0",
			method: "notifications/progress",
			params: { progressToken: call.progressToken, progress: ++call.progress, message: KEEPALIVE_MESSAGE },
		});
	}

	#end(call: Call, outcome: NeedsYouOutcome): void {
		if (call.done) return;
		call.done = true;
		if (call.keepalive) clearInterval(call.keepalive);
		this.#byOrig.delete(call.origId);
		this.#byWire.delete(call.wireId);
		for (const { itemId } of call.items.values())
			void this.#opts.elicitor.close(itemId, outcome).catch(() => undefined);
	}

	#finish(call: Call, response: JsonRpcMessage): void {
		if (call.done) return;
		this.#end(call, "resolved");
		this.#emit(response);
	}

	/** Pi stopped waiting: drop the items and, on MRTR, tell the server `decline`. */
	#abort(call: Call): void {
		if (call.done) return;
		this.#abortedWire.set(call.origId, call.wireId);
		// Bounded: a cancel that never comes must not grow it forever.
		if (this.#abortedWire.size > 100) this.#abortedWire.delete(this.#abortedWire.keys().next().value as JsonRpcId);
		this.#end(call, "dropped");
		call.abort.abort();
		const last = call.lastState;
		if (!last) return;
		const id = this.#newId();
		this.#ignored.add(id);
		const inputResponses = Object.fromEntries(last.keys.map((k) => [k, { action: "decline" }]));
		void this.#inner
			.send(
				{
					...call.request,
					id,
					params: {
						...call.request.params,
						inputResponses,
						...(last.requestState === undefined ? {} : { requestState: last.requestState }),
					},
				},
				call.headers ? { headers: call.headers } : {},
			)
			.catch(() => this.#ignored.delete(id));
	}

	#receive(message: JsonRpcMessage): void {
		if (message.method === "elicitation/create" && message.id !== undefined) {
			void this.#answerServerRequest(message.id, message.params);
			return;
		}
		if (message.method === "notifications/cancelled" && message.id === undefined && isObject(message.params)) {
			const id = message.params.requestId as JsonRpcId;
			if (this.#serverRequests.has(id)) {
				this.#dropServerRequest(id);
				return;
			}
		}
		const isResponse = message.method === undefined && message.id !== undefined;
		if (isResponse) {
			const id = message.id as JsonRpcId;
			if (this.#ignored.delete(id)) return;
			const call = this.#byWire.get(id);
			if (call) {
				call.response?.(message);
				return;
			}
		}
		this.#emit(message);
	}

	/** Asks a server's `elicitation/create` request through Helm and answers it. */
	async #answerServerRequest(id: JsonRpcId, params: unknown): Promise<void> {
		const req = elicitRequest(this.#opts.server, params);
		if (!req) {
			await this.#inner
				.send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unsupported elicitation request" } })
				.catch(() => undefined);
			return;
		}
		// The request belongs to a call in flight (on HTTP, the call's SSE stream), but which one is not
		// on the wire: every tools/call in flight counts as elicited.
		for (const call of this.#byOrig.values()) this.#reportElicited(call);
		const asker: Asker = { abort: new AbortController(), items: new Map() };
		this.#serverRequests.set(id, asker);
		let reply: JsonRpcMessage;
		try {
			const result = await this.#elicit(asker, `request:${id}`, req);
			reply = { jsonrpc: "2.0", id, result };
		} catch (error) {
			if (error instanceof Aborted || asker.abort.signal.aborted) return;
			reply = {
				jsonrpc: "2.0",
				id,
				error: { code: -32603, message: `Helm elicitation failed: ${(error as Error).message}` },
			};
		}
		if (this.#serverRequests.get(id) !== asker) return;
		this.#serverRequests.delete(id);
		for (const { itemId } of asker.items.values())
			void this.#opts.elicitor.close(itemId, "resolved").catch(() => undefined);
		await this.#inner.send(reply).catch(() => undefined);
	}

	/** The server gave up on a request (or the transport closes): drop its items. */
	#dropServerRequest(id: JsonRpcId): void {
		const asker = this.#serverRequests.get(id);
		if (!asker) return;
		this.#serverRequests.delete(id);
		asker.abort.abort();
		for (const { itemId } of asker.items.values())
			void this.#opts.elicitor.close(itemId, "dropped").catch(() => undefined);
	}

	#emit(message: JsonRpcMessage): void {
		for (const listener of this.#listeners) listener(message);
	}
}

// ------------------------------------------------------------------ helmd

/** What `helmElicitor` needs of `HelmClient`. */
export interface ElicitationClient {
	request(method: "elicitation.open", params: ElicitationOpenParams): Promise<{ itemId: string }>;
	request(method: "elicitation.close", params: { itemId: string; outcome: NeedsYouOutcome }): Promise<unknown>;
	subscribe(params: EventsSubscribeParams, onEvent: (event: HelmEvent) => void): Promise<unknown>;
}

/**
 * The `Elicitor` backed by helmd: `elicitation.open` adds the needs-you item on the thread's agent,
 * the `elicitation.answered` event carries the user's answer, `elicitation.close` ends the item.
 * One subscription per transport set, started on the first elicitation.
 */
export function helmElicitor(client: () => Promise<ElicitationClient>): Elicitor {
	const waiting = new Map<string, (result: ElicitResult) => void>();
	/** Answers that arrived before `elicitation.open` returned. */
	const early = new Map<string, ElicitResult>();
	let subscribed: Promise<unknown> | undefined;
	const onEvent = (event: HelmEvent) => {
		if (event.type !== "elicitation.answered") return;
		const result: ElicitResult = {
			action: event.action,
			// SAFETY: helmd builds `content` from the item's requestedSchema (strings, numbers, booleans, string lists).
			...(event.content ? { content: event.content as unknown as ElicitResult["content"] } : {}),
		};
		const resolve = waiting.get(event.itemId);
		if (resolve) {
			waiting.delete(event.itemId);
			resolve(result);
		} else early.set(event.itemId, result);
	};
	return {
		async open(req) {
			const c = await client();
			subscribed ??= c.subscribe({ types: ["elicitation.answered"] }, onEvent).catch((error) => {
				subscribed = undefined;
				throw error;
			});
			await subscribed;
			const { itemId } = await c.request("elicitation.open", {
				server: req.server,
				mode: req.mode,
				message: req.message,
				...(req.mode === "url" ? { url: req.url } : { requestedSchema: req.requestedSchema }),
			});
			const answer = new Promise<ElicitResult>((resolve) => {
				const got = early.get(itemId);
				if (got) {
					early.delete(itemId);
					resolve(got);
				} else waiting.set(itemId, resolve);
			});
			return { itemId, answer };
		},
		async close(itemId, outcome) {
			waiting.delete(itemId);
			early.delete(itemId);
			await (await client()).request("elicitation.close", { itemId, outcome });
		},
	};
}
