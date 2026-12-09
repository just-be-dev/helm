/**
 * `dispatch.send`'s `replyTo`: find the replied-to feed card in the Orchestrator transcript and build
 * the marker the router reads (src/protocol/reply-to.ts).
 */
import type { DispatchItem, DispatchReplyTo } from "../../protocol/dispatch.ts";
import { invalidParams } from "../../protocol/errors.ts";
import { type ReplyExchange, type ReplyMarker, replyContext, replyQuote } from "../../protocol/reply-to.ts";

type Details = Record<string, unknown>;

function details(item: DispatchItem): Details {
	const d = item.details;
	return typeof d === "object" && d !== null ? (d as Details) : {};
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Check the params' shape (helmd decodes them loosely). */
export function checkReplyTo(value: unknown): DispatchReplyTo | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null) throw invalidParams("replyTo must be an object");
	const v = value as Details;
	const agentId = str(v.agentId);
	if (!agentId) throw invalidParams("replyTo.agentId must be a non-empty string");
	const out: DispatchReplyTo = { agentId };
	if (v.messageId !== undefined) {
		if (!str(v.messageId)) throw invalidParams("replyTo.messageId must be a string");
		out.messageId = v.messageId as string;
	}
	if (v.replyId !== undefined) {
		if (!str(v.replyId)) throw invalidParams("replyTo.replyId must be a string");
		out.replyId = v.replyId as string;
	}
	return out;
}

/**
 * The marker for a reply to a card: the user's question (`helm-routed` with `messageId`) and the
 * agent's answer (the `helm-reply` with `replyId`, else the agent's latest reply to `messageId`).
 * What the transcript no longer holds is left out; the message still goes to `agentId`.
 */
export function resolveReplyTo(items: readonly DispatchItem[], target: DispatchReplyTo): ReplyMarker {
	const x: ReplyExchange = {};
	let messageId = target.messageId;
	let reply: DispatchItem | undefined;
	if (target.replyId) reply = items.find((i) => i.entryId === target.replyId && i.customType === "helm-reply");
	if (reply) messageId ??= str(details(reply).inReplyTo);
	if (!reply && messageId)
		reply = items.findLast(
			(i) =>
				i.customType === "helm-reply" && details(i).inReplyTo === messageId && details(i).agentId === target.agentId,
		);
	if (messageId) {
		x.messageId = messageId;
		const routed = items.find((i) => i.customType === "helm-routed" && details(i).messageId === messageId);
		if (routed) {
			const d = details(routed);
			const split = d.split as Details | undefined;
			x.question = str(split?.message) ?? str(d.text);
			x.at = routed.timestamp;
		}
	}
	if (reply) {
		const d = details(reply);
		x.answer = str(d.text) ?? str(reply.text);
		x.at = reply.timestamp;
		const thread = str(d.threadId);
		if (thread) x.threadId = thread;
	}
	const marker: ReplyMarker = { agentId: target.agentId, quote: replyQuote(x), context: replyContext(x) };
	if (messageId) marker.messageId = messageId;
	if (target.replyId) marker.replyId = target.replyId;
	return marker;
}
