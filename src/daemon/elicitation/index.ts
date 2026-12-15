/**
 * MCP elicitation in helmd (plan elicit-v2 §3, task T2): a thread's MCP transport asks the user
 * through a needs-you item on the thread's agent.
 *
 * - `elicitation.open` (thread or agent role) adds the item, owned by the calling thread
 *   (`DigestItem.elicitation`).
 * - `needsYou.answer` on such an item records the answer and publishes `elicitation.answered` to
 *   the waiting thread; the agent gets no `[helm]` message. Other items go to the supervisor's handler.
 * - `elicitation.close` (only by the owning thread), the item's `expiresAt`, the thread ending and a
 *   helmd restart (the waiting transport is gone) take the item off the list.
 */

import { randomUUID } from "node:crypto";
import { forbidden, invalidParams, invalidState, notFound } from "../../protocol/errors.ts";
import type { DigestItem, NeedsYouAnswer, Thread } from "../../protocol/model.ts";
import type { NeedsYouAnswerResult } from "../../protocol/index.ts";
import { type ElicitRequest, elicitationItem, elicitationResult } from "../../protocol/elicitation-map.ts";
import { newDigestItemId } from "../../store/digest.ts";
import type { ClockTimer } from "../clock.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { actsHere } from "../lease/gate.ts";
import type { HandlerContext } from "../registry.ts";
import { checkNeedsYouAnswer } from "../supervisor/handlers.ts";
import { askedFrom, digestsOf } from "../supervisor/digests.ts";

/** Thread states in which no MCP call can still be waiting. */
const ENDED_STATES: ReadonlySet<Thread["state"]> = new Set(["stopped", "archived", "error", "interrupted"]);

type Schema = Record<string, unknown>;

/** The elicitation an item stands for, in the shape of the shared mapping (src/protocol/elicitation-map.ts). */
function elicitRequest(params: {
	server: string;
	mode: "form" | "url";
	message: string;
	url?: string;
	requestedSchema?: Schema;
}): ElicitRequest {
	return params.mode === "url"
		? { server: params.server, mode: "url", message: params.message, url: params.url ?? "" }
		: { server: params.server, mode: "form", message: params.message, requestedSchema: params.requestedSchema ?? {} };
}

interface Open {
	agentId: string;
	threadId: string;
	/** What was asked (the requested schema is kept here, not in the digest). */
	request: ElicitRequest;
	timer?: ClockTimer;
}

export function elicitationPlugin(): DaemonPlugin {
	return (ctx: DaemonContext) => {
		const store = ctx.store;
		const reg = ctx.handlers;
		const digests = digestsOf(ctx);
		if (!digests) {
			ctx.log.warn("elicitation: no supervisor digests; elicitation.* stay unimplemented");
			return () => undefined;
		}
		/** Items this helmd opened (the requested schema is kept here, not in the digest). */
		const open = new Map<string, Open>();

		const drop = (itemId: string, resolved = false): boolean => {
			const entry = open.get(itemId);
			if (!entry) return false;
			entry.timer?.clear();
			open.delete(itemId);
			return digests.closeItem(entry.agentId, itemId, !resolved) !== undefined;
		};

		/** The thread a call is for: the caller's own. */
		const ownThread = (h: HandlerContext, threadId: string | undefined): Thread => {
			const own = h.conn.threadId;
			if (!own) throw forbidden("only a thread can open an elicitation");
			if (threadId !== undefined && threadId !== own) throw forbidden("a thread may only elicit for itself");
			const thread = store.getThread(own);
			if (!thread) throw notFound(`thread ${own}`);
			return thread;
		};

		reg.register("elicitation.open", (params, h) => {
			const thread = ownThread(h, params.threadId);
			if (ENDED_STATES.has(thread.state)) throw invalidState(`thread ${thread.id} is ${thread.state}`);
			const server = params.server?.trim();
			if (!server) throw invalidParams("server is required");
			const message = params.message?.trim();
			if (!message) throw invalidParams("message is required");
			if (params.mode === "url" && !params.url) throw invalidParams("url mode needs a url");
			if (params.mode === "form" && !params.requestedSchema) throw invalidParams("form mode needs a requestedSchema");
			let expiresIn: number | undefined;
			if (params.expiresAt !== undefined) {
				const at = Date.parse(params.expiresAt);
				if (Number.isNaN(at)) throw invalidParams("expiresAt must be an ISO 8601 time");
				expiresIn = Math.max(0, at - ctx.clock.now());
			}
			const request = elicitRequest({ ...params, server, message });
			const shape = elicitationItem(request);
			const item: DigestItem = {
				id: newDigestItemId(),
				text: shape.text,
				threadId: thread.id,
				options: shape.options,
				askedAt: new Date(ctx.clock.now()).toISOString(),
				elicitation: { threadId: thread.id, server, mode: params.mode },
			};
			if (!shape.allowText) item.allowText = false;
			if (shape.link) item.link = shape.link;
			if (shape.context) item.context = shape.context;
			const source = askedFrom(ctx, thread.id);
			if (source) item.source = source;
			digests.addCommandItem(thread.agentId, item);
			const entry: Open = { agentId: thread.agentId, threadId: thread.id, request };
			if (expiresIn !== undefined) entry.timer = ctx.clock.setTimeout(() => drop(item.id), expiresIn);
			open.set(item.id, entry);
			return { itemId: item.id };
		});

		reg.register("elicitation.close", (params, h) => {
			const entry = open.get(params.itemId);
			if (!entry) return { closed: false };
			if (h.conn.threadId !== entry.threadId) throw forbidden("only the waiting thread may close its elicitation");
			return { closed: drop(params.itemId, params.outcome === "resolved") };
		});

		const supervisorAnswer = reg.get("needsYou.answer");
		reg.register(
			"needsYou.answer",
			async (params, h) => {
				const entry = typeof params.itemId === "string" ? open.get(params.itemId) : undefined;
				if (!entry) {
					if (!supervisorAnswer) throw notFound(`needs-you item ${params.itemId}`);
					return (await supervisorAnswer(params, h)) as NeedsYouAnswerResult;
				}
				if (params.agentId !== undefined && params.agentId !== entry.agentId)
					throw notFound(`needs-you item ${params.itemId} of agent ${params.agentId}`);
				if (h.conn.role === "agent" || h.conn.role === "thread")
					throw forbidden("an MCP elicitation is answered by the user");
				const item = store.getDigest(entry.agentId).needsYou.find((i) => i.id === params.itemId);
				if (!item?.elicitation) throw notFound(`needs-you item ${params.itemId}`);
				if (item.answer) throw invalidState(`needs-you item ${item.id} is already answered`);
				const answer = checkNeedsYouAnswer(item, params.option, params.text);
				// The shared mapping validates against requestedSchema: a bad answer is refused here, so
				// the user answers again on the same item.
				const mapped = elicitationResult(entry.request, answer);
				if (!mapped.ok) throw invalidParams(mapped.error);
				const messageId = params.messageId || `a-${randomUUID()}`;
				const recorded: NeedsYouAnswer = { ...answer, answeredAt: new Date(ctx.clock.now()).toISOString(), messageId };
				if (h.conn.clientName) recorded.by = h.conn.clientName;
				const marked = digests.markAnswered(entry.agentId, item.id, recorded);
				const result = mapped.result;
				ctx.publish({
					type: "elicitation.answered",
					agentId: entry.agentId,
					threadId: entry.threadId,
					itemId: item.id,
					...result,
				});
				return {
					agentId: entry.agentId,
					item: marked?.item ?? { ...item, answer: recorded },
					digest: marked?.digest ?? store.getDigest(entry.agentId),
					send: { agentId: entry.agentId, threadId: entry.threadId, messageId, delivery: "started" },
				};
			},
			{ replace: true },
		);

		const off = ctx.onEvent((event) => {
			if (event.type === "thread.state" && ENDED_STATES.has(event.state)) {
				for (const [itemId, entry] of open) if (entry.threadId === event.threadId) drop(itemId);
			} else if (event.type === "digest.changed") {
				// Taken off by someone else (the agent's digest, a drop in the app): forget it.
				const ids = new Set(event.digest.needsYou.map((i) => i.id));
				for (const [itemId, entry] of open) {
					if (entry.agentId !== event.agentId || ids.has(itemId)) continue;
					entry.timer?.clear();
					open.delete(itemId);
				}
			} else if (event.type === "daemon.started") {
				// Left over from an earlier helmd: their transports are gone with it.
				for (const agent of store.listAgents()) {
					if (!actsHere(ctx, agent.id)) continue; // another machine's (shared home)
					for (const item of store.getDigest(agent.id).needsYou) {
						if (item.elicitation && !open.has(item.id)) digests.closeItem(agent.id, item.id, true);
					}
				}
			}
		});

		return () => {
			off();
			for (const entry of open.values()) entry.timer?.clear();
			open.clear();
		};
	};
}

export const defaultElicitationPlugin: DaemonPlugin = elicitationPlugin();
