import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HelmClient } from "../../src/client/client.ts";
import {
	CLIENT_CAPABILITIES_META,
	type ElicitationClient,
	ElicitingTransport,
	type Elicitor,
	helmElicitor,
	type JsonRpcMessage,
	KEEPALIVE_MESSAGE,
	type McpTransport,
	type McpTransportSendOptions,
	URL_ELICITATION_REQUIRED,
} from "../../src/extension/mcp-elicit/transport.ts";
import type { ElicitRequest, ElicitResult } from "../../src/protocol/elicitation-map.ts";
import type { HelmEvent } from "../../src/protocol/index.ts";
import { deferred, waitFor } from "../helpers.ts";

// HelmClient satisfies what helmElicitor needs.
const _clientFits = (c: HelmClient): ElicitationClient => c;
void _clientFits;

type Reply = (req: JsonRpcMessage) => Omit<JsonRpcMessage, "jsonrpc" | "id"> | undefined;

/** A fake inner transport: answers requests from a script, one reply per request, in order. */
class FakeInner implements McpTransport {
	sent: { message: JsonRpcMessage; options?: McpTransportSendOptions }[] = [];
	#listeners: ((m: JsonRpcMessage) => void)[] = [];
	readonly script: Reply[];
	constructor(script: Reply[] = []) {
		this.script = script;
	}
	async start() {}
	async close() {}
	async send(message: JsonRpcMessage, options?: McpTransportSendOptions) {
		this.sent.push({ message, ...(options ? { options } : {}) });
		if (message.id === undefined || message.method === undefined) return;
		const reply = this.script.shift();
		const body = reply?.(message);
		if (body) setImmediate(() => this.push({ jsonrpc: "2.0", id: message.id, ...body }));
	}
	push(message: JsonRpcMessage) {
		for (const l of this.#listeners) l(message);
	}
	onMessage(l: (m: JsonRpcMessage) => void) {
		this.#listeners.push(l);
		return () => {};
	}
	onError() {
		return () => {};
	}
	onClose() {
		return () => {};
	}
	requests(method = "tools/call") {
		return this.sent.map((s) => s.message).filter((m) => m.method === method && m.id !== undefined);
	}
}

/** A scripted user: answers each opened item from `answers` in order (or never, when out). */
function scriptedElicitor(answers: (ElicitResult | "never")[]) {
	const opened: { itemId: string; req: ElicitRequest }[] = [];
	const closed: { itemId: string; outcome: string }[] = [];
	const elicitor: Elicitor = {
		async open(req) {
			const itemId = `item-${opened.length + 1}`;
			opened.push({ itemId, req });
			const a = answers.shift() ?? "never";
			return { itemId, answer: a === "never" ? new Promise(() => {}) : Promise.resolve(a) };
		},
		async close(itemId, outcome) {
			closed.push({ itemId, outcome });
		},
	};
	return { elicitor, opened, closed };
}

const urlElicitation = {
	mode: "url",
	elicitationId: "ap-1",
	url: "https://hub.example/approvals/ap-1",
	message: "Approve desk_add_comment?",
};
const legacyError = () => ({
	error: { code: URL_ELICITATION_REQUIRED, message: "approval needed", data: { elicitations: [urlElicitation] } },
});
const inputRequired = (requestState: string, params: Record<string, unknown> = urlElicitation) => ({
	result: {
		resultType: "input_required",
		inputRequests: { approval: { method: "elicitation/create", params } },
		requestState,
	},
});
const done = () => ({ result: { content: [{ type: "text", text: "ok" }] } });

function setup(script: Reply[], answers: (ElicitResult | "never")[], keepaliveMs = 60_000) {
	const inner = new FakeInner(script);
	const user = scriptedElicitor(answers);
	const elicited: { tool: string; arguments: unknown }[] = [];
	const t = new ElicitingTransport(inner, {
		server: "hub",
		elicitor: user.elicitor,
		keepaliveMs,
		retryDelayMs: 1,
		onElicited: (c) => elicited.push(c),
	});
	const received: JsonRpcMessage[] = [];
	t.onMessage((m) => received.push(m));
	const call = (id = 7, signal?: AbortSignal) =>
		t.send(
			{
				jsonrpc: "2.0",
				id,
				method: "tools/call",
				params: { name: "desk_add_comment", arguments: { text: "hi" }, _meta: { progressToken: id } },
			},
			{ ...(signal ? { signal } : {}), headers: { "Mcp-Method": "tools/call" } },
		);
	const final = () => received.find((m) => m.id !== undefined);
	return { inner, user, t, received, call, final, elicited };
}

describe("ElicitingTransport", () => {
	it("declares elicitation at initialize and in stateless _meta, and passes other messages through", async () => {
		const { inner, t } = setup([() => ({ result: {} }), () => ({ result: {} }), () => ({ result: {} })], []);
		await t.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } },
		});
		await t.send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
			params: { _meta: { [CLIENT_CAPABILITIES_META]: { roots: {} }, other: 1 } },
		});
		await t.send({ jsonrpc: "2.0", id: 3, method: "ping" });
		const [init, list, ping] = inner.sent.map((s) => s.message);
		assert.deepEqual((init?.params as { capabilities: unknown } | undefined)?.capabilities, {
			roots: {},
			elicitation: { form: {}, url: {} },
		});
		assert.deepEqual((list?.params as { _meta: unknown } | undefined)?._meta, {
			[CLIENT_CAPABILITIES_META]: { roots: {}, elicitation: { form: {}, url: {} } },
			other: 1,
		});
		assert.deepEqual(ping, { jsonrpc: "2.0", id: 3, method: "ping" });
	});

	it("passes a plain tools/call result through under its id", async () => {
		const { inner, user, call, final } = setup([done], []);
		await call();
		await waitFor(() => final());
		assert.deepEqual(final(), { jsonrpc: "2.0", id: 7, ...done() });
		assert.equal(inner.requests().length, 1);
		assert.equal(user.opened.length, 0);
	});

	it("-32042: asks once, retries the identical call with new ids while pending, delivers under the original id", async () => {
		const { inner, user, call, final, received } = setup(
			[legacyError, legacyError, legacyError, done],
			[{ action: "accept" }],
			5,
		);
		await call();
		await waitFor(() => final());
		assert.deepEqual(final(), { jsonrpc: "2.0", id: 7, ...done() });
		assert.equal(user.opened.length, 1, "the pending approval is not asked again");
		assert.deepEqual(user.opened[0]?.req, {
			server: "hub",
			mode: "url",
			message: urlElicitation.message,
			url: urlElicitation.url,
			elicitationId: "ap-1",
		});
		const reqs = inner.requests();
		assert.equal(reqs.length, 4);
		assert.equal(new Set(reqs.map((r) => r.id)).size, 4, "every attempt has its own id");
		assert.equal(reqs[0]?.id, 7);
		for (const r of reqs.slice(1)) assert.deepEqual(r.params, reqs[0]?.params, "identical call");
		assert.deepEqual(
			inner.sent.filter((s) => s.message.method === "tools/call").map((s) => s.options?.headers),
			reqs.map(() => ({ "Mcp-Method": "tools/call" })),
			"headers kept on every attempt",
		);
		assert.deepEqual(user.closed, [{ itemId: "item-1", outcome: "resolved" }]);
		const progress = received.filter((m) => m.method === "notifications/progress");
		assert.ok(progress.length >= 1);
		assert.deepEqual(progress[0]?.params, { progressToken: 7, progress: 1, message: KEEPALIVE_MESSAGE });
		assert.equal(received.at(-1)?.id, 7, "no progress after the result");
	});

	it("-32042 declined: no retry, Pi gets an error result", async () => {
		const { inner, user, call, final } = setup([legacyError], [{ action: "decline" }]);
		await call();
		await waitFor(() => final());
		const result = final()?.result as { isError: boolean; content: { text: string }[] };
		assert.equal(final()?.id, 7);
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /declined in Helm/);
		assert.equal(inner.requests().length, 1);
		assert.deepEqual(user.closed, [{ itemId: "item-1", outcome: "resolved" }]);
	});

	it("MRTR: answers inputRequests, echoes requestState, loops while pending", async () => {
		const { inner, user, call, final } = setup(
			[() => inputRequired("s1"), () => inputRequired("s2"), done],
			[{ action: "accept" }],
		);
		await call();
		await waitFor(() => final());
		assert.deepEqual(final(), { jsonrpc: "2.0", id: 7, ...done() });
		assert.equal(user.opened.length, 1);
		const [first, second, third] = inner.requests().map((r) => r.params as Record<string, unknown>);
		assert.equal(first?.inputResponses, undefined);
		assert.deepEqual(second?.inputResponses, { approval: { action: "accept" } });
		assert.equal(second?.requestState, "s1");
		assert.deepEqual(third?.inputResponses, { approval: { action: "accept" } });
		assert.equal(third?.requestState, "s2");
		assert.deepEqual(third?.arguments, { text: "hi" });
		assert.deepEqual(user.closed, [{ itemId: "item-1", outcome: "resolved" }]);
	});

	it("MRTR form: a bad answer is asked again, the valid content is sent", async () => {
		const form = {
			mode: "form",
			message: "How many?",
			requestedSchema: { type: "object", properties: { n: { type: "integer", minimum: 1 } }, required: ["n"] },
		};
		const { inner, user, call, final } = setup(
			[() => inputRequired("s1", form), done],
			[
				{ action: "accept", content: { n: 0 } },
				{ action: "accept", content: { n: 3 } },
			],
		);
		await call();
		await waitFor(() => final());
		assert.equal(user.opened.length, 2);
		assert.match(user.opened[1]?.req.message ?? "", /last answer/);
		const retry = inner.requests()[1]?.params as Record<string, unknown>;
		assert.deepEqual(retry.inputResponses, { approval: { action: "accept", content: { n: 3 } } });
		assert.deepEqual(user.closed, [
			{ itemId: "item-1", outcome: "dropped" },
			{ itemId: "item-2", outcome: "resolved" },
		]);
	});

	it("passes through input requests it cannot answer", async () => {
		const sampling = () => ({
			result: {
				resultType: "input_required",
				inputRequests: { s: { method: "sampling/createMessage", params: {} } },
			},
		});
		const { call, final, user } = setup([sampling], []);
		await call();
		await waitFor(() => final());
		assert.deepEqual(final(), { jsonrpc: "2.0", id: 7, ...sampling() });
		assert.equal(user.opened.length, 0);
	});

	it("abort (notifications/cancelled) while asking: drops the item, tells an MRTR server decline", async () => {
		const { inner, user, t, call, received } = setup(
			[() => inputRequired("s1"), () => inputRequired("s2"), done],
			[{ action: "accept" }, "never"],
		);
		// Second round asks something new, which the user never answers.
		inner.script[1] = () => inputRequired("s2", { ...urlElicitation, elicitationId: "ap-2" });
		const ac = new AbortController();
		await call(7, ac.signal);
		await waitFor(() => user.opened.length === 2);
		// Pi's order: the send signal aborts, then notifications/cancelled goes out.
		ac.abort();
		await t.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "aborted" } });
		await waitFor(() => inner.requests().length === 3);
		const decline = inner.requests()[2];
		assert.deepEqual((decline?.params as Record<string, unknown> | undefined)?.inputResponses, {
			approval: { action: "decline" },
		});
		assert.equal((decline?.params as Record<string, unknown> | undefined)?.requestState, "s2");
		const cancelled = inner.sent.find((s) => s.message.method === "notifications/cancelled")?.message;
		assert.notEqual(
			(cancelled?.params as { requestId: unknown } | undefined)?.requestId,
			7,
			"cancels the attempt in flight",
		);
		assert.deepEqual(
			user.closed.map((c) => c.outcome),
			["dropped", "dropped"],
		);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(
			received.find((m) => m.id !== undefined),
			undefined,
			"the decline's response does not reach Pi",
		);
	});

	it("abort by signal during a -32042 wait: drops the item, sends nothing more", async () => {
		const { inner, user, call, received } = setup([legacyError], ["never"]);
		const ac = new AbortController();
		await call(7, ac.signal);
		await waitFor(() => user.opened.length === 1);
		ac.abort();
		await waitFor(() => user.closed.length === 1);
		assert.deepEqual(user.closed, [{ itemId: "item-1", outcome: "dropped" }]);
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(inner.requests().length, 1);
		assert.equal(
			received.find((m) => m.id !== undefined),
			undefined,
		);
	});

	it("keeps Pi's request alive with synthetic progress while the user decides", async () => {
		const answer = deferred<ElicitResult>();
		const inner = new FakeInner([legacyError, done]);
		const t = new ElicitingTransport(inner, {
			server: "hub",
			keepaliveMs: 5,
			retryDelayMs: 1,
			elicitor: { open: async () => ({ itemId: "i", answer: answer.promise }), close: async () => {} },
		});
		const received: JsonRpcMessage[] = [];
		t.onMessage((m) => received.push(m));
		await t.send({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "x", _meta: { progressToken: 1 } },
		});
		await waitFor(() => received.filter((m) => m.method === "notifications/progress").length >= 3);
		const values = received.map((m) => (m.params as { progress: number }).progress);
		assert.deepEqual(values.slice(0, 3), [1, 2, 3]);
		answer.resolve({ action: "accept" });
		await waitFor(() => received.some((m) => m.id === 1));
	});

	it("answers a server's elicitation/create request (SSE or stdio) without Pi seeing it", async () => {
		const { inner, user, received } = setup(
			[],
			[
				{ action: "accept", content: { n: "x" } },
				{ action: "accept", content: { n: 3 } },
			],
		);
		const requestedSchema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
		inner.push({
			jsonrpc: "2.0",
			id: "s1",
			method: "elicitation/create",
			params: { message: "How many?", requestedSchema },
		});
		await waitFor(() => inner.sent.some((s) => s.message.id === "s1"));
		assert.deepEqual(inner.sent.at(-1)?.message, {
			jsonrpc: "2.0",
			id: "s1",
			result: { action: "accept", content: { n: 3 } },
		});
		assert.equal(user.opened.length, 2, "the invalid answer is asked again");
		assert.match(user.opened[1]?.req.message ?? "", /last answer/);
		assert.deepEqual(user.closed, [
			{ itemId: "item-1", outcome: "dropped" },
			{ itemId: "item-2", outcome: "resolved" },
		]);
		assert.equal(received.length, 0);

		inner.push({ jsonrpc: "2.0", id: "s2", method: "elicitation/create", params: { mode: "bogus" } });
		await waitFor(() => inner.sent.some((s) => s.message.id === "s2"));
		assert.equal(inner.sent.at(-1)?.message.error?.code, -32602);
	});

	it("drops the item when the server cancels its elicitation/create request", async () => {
		const { inner, user, received } = setup([], ["never"]);
		inner.push({
			jsonrpc: "2.0",
			id: 9,
			method: "elicitation/create",
			params: { mode: "url", url: "https://x", message: "m", elicitationId: "e" },
		});
		await waitFor(() => user.opened.length === 1);
		inner.push({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } });
		await waitFor(() => user.closed.length === 1);
		assert.deepEqual(user.closed, [{ itemId: "item-1", outcome: "dropped" }]);
		assert.equal(inner.sent.length, 0, "no answer to a cancelled request");
		assert.equal(received.length, 0);
	});

	it("reports each call that asks the user once, for the fallback mirror", async () => {
		// A call whose own result asks (input_required, twice): reported once.
		const a = setup(
			[() => inputRequired("s1"), () => inputRequired("s2"), done],
			[{ action: "accept" }, { action: "accept" }],
		);
		await a.call();
		await waitFor(() => a.final() !== undefined);
		assert.deepEqual(a.elicited, [{ tool: "desk_add_comment", arguments: { text: "hi" } }]);
		// A plain call is not reported.
		const c = setup([done], []);
		await c.call();
		await waitFor(() => c.final() !== undefined);
		assert.deepEqual(c.elicited, []);
		// A server request while a call is in flight counts for that call.
		const b = setup([() => undefined], [{ action: "accept" }]);
		await b.call(8);
		b.inner.push({
			jsonrpc: "2.0",
			id: "s1",
			method: "elicitation/create",
			params: { mode: "url", url: "https://x", message: "m", elicitationId: "e" },
		});
		await waitFor(() => b.inner.sent.some((s) => s.message.id === "s1"));
		assert.deepEqual(b.elicited, [{ tool: "desk_add_comment", arguments: { text: "hi" } }]);
	});
});

describe("helmElicitor", () => {
	function fakeClient() {
		let onEvent: ((e: HelmEvent) => void) | undefined;
		const calls: { method: string; params: unknown }[] = [];
		const client: ElicitationClient = {
			async request(method: string, params: unknown) {
				calls.push({ method, params });
				return { itemId: "it-1", closed: true };
			},
			async subscribe(_params, cb) {
				onEvent = cb;
				return {};
			},
		} as ElicitationClient;
		const answer = (itemId: string, action: "accept" | "decline", content?: Record<string, unknown>) =>
			onEvent?.({
				type: "elicitation.answered",
				seq: 1,
				time: "2026-01-01T00:00:00Z",
				agentId: "a",
				threadId: "t",
				itemId,
				action,
				...(content ? { content } : {}),
			} as HelmEvent);
		return { client, calls, answer };
	}

	it("opens through helmd and resolves on elicitation.answered", async () => {
		const f = fakeClient();
		const e = helmElicitor(async () => f.client);
		const h = await e.open({ server: "hub", mode: "url", message: "Approve?", url: "https://x/1" });
		assert.equal(h.itemId, "it-1");
		assert.deepEqual(f.calls[0], {
			method: "elicitation.open",
			params: { server: "hub", mode: "url", message: "Approve?", url: "https://x/1" },
		});
		f.answer("other", "decline");
		f.answer("it-1", "accept", { a: 1 });
		assert.deepEqual(await h.answer, { action: "accept", content: { a: 1 } });
		await e.close("it-1", "resolved");
		assert.deepEqual(f.calls[1], { method: "elicitation.close", params: { itemId: "it-1", outcome: "resolved" } });
	});

	it("keeps an answer that arrives before open returns", async () => {
		const f = fakeClient();
		const inner = f.client.request.bind(f.client);
		f.client.request = (async (method: string, params: unknown) => {
			const r = await inner(method as "elicitation.open", params as never);
			if (method === "elicitation.open") f.answer("it-1", "decline");
			return r;
		}) as ElicitationClient["request"];
		const e = helmElicitor(async () => f.client);
		const h = await e.open({ server: "hub", mode: "form", message: "?", requestedSchema: { type: "object" } });
		assert.deepEqual(await h.answer, { action: "decline" });
	});
});
