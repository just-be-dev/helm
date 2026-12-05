/**
 * The side panel's conversation, read from the Dispatch transcript (`dispatch.read`): every message
 * sent from the browser (it carries a `[browser]` block, `context-block.ts`), where the router sent
 * it, and the replies to it: the captain's (`helm-reply` items naming the message id) and Dispatch's
 * own (assistant text before the user's next message). Everything else in Dispatch stays out.
 * Pure.
 */

import type { DispatchItem } from "../protocol/dispatch.ts";
import { splitBrowserContext } from "./context-block.ts";
import type { ConversationItem } from "./messages.ts";

/** Longest text of one conversation item sent to the panel. */
export const ITEM_TEXT_MAX = 6000;
export const DEFAULT_CONVERSATION = 40;

interface RoutedDetails {
	messageId?: string;
	text?: string;
	captainName?: string;
	captainId?: string;
	step?: string;
	rerouted?: boolean;
	split?: { index?: number; message?: string };
}

interface ReplyDetails {
	captainId?: string;
	captainName?: string;
	text?: string;
	inReplyTo?: string;
	/** A later answer to an open question: the message it answers is `question.messageId`. */
	question?: { messageId?: string; status?: string };
}

function cut(text: string): string {
	return text.length > ITEM_TEXT_MAX ? `${text.slice(0, ITEM_TEXT_MAX)}…` : text;
}

function details<T>(item: DispatchItem): T {
	// SAFETY: helm items carry their `Helm*Details` (src/extension/shared/messages.ts); every field
	// is read as optional and checked before use.
	return (typeof item.details === "object" && item.details !== null ? item.details : {}) as unknown as T;
}

/** The browser's exchanges in a Dispatch transcript, oldest first, at most `limit` items. */
export function browserConversation(items: readonly DispatchItem[], limit = DEFAULT_CONVERSATION): ConversationItem[] {
	const out: ConversationItem[] = [];
	/** The browser message the next routing and Dispatch replies belong to (until the user's next message). */
	let open: ConversationItem | undefined;
	const byMessageId = new Map<string, ConversationItem>();

	const addRoute = (msg: ConversationItem, d: RoutedDetails): void => {
		if (d.messageId) {
			msg.messageId ??= d.messageId;
			byMessageId.set(d.messageId, msg);
		}
		const name = d.captainName ?? d.captainId;
		if (!name) return;
		if (d.rerouted) msg.to = [name];
		else if (!msg.to?.includes(name)) msg.to = [...(msg.to ?? []), name];
	};

	for (const item of items) {
		if (item.role === "user") {
			open = undefined;
			if (!splitBrowserContext(item.text)) continue;
			open = { entryId: item.entryId, timestamp: item.timestamp, role: "user", text: cut(item.text.trim()) };
			out.push(open);
			continue;
		}
		if (item.role === "helm" && item.customType === "helm-routed") {
			const d = details<RoutedDetails>(item);
			const known = d.messageId ? byMessageId.get(d.messageId) : undefined;
			if (known) {
				addRoute(known, d);
				continue;
			}
			// Sent by the Dispatch model (escalation) or rerouted: the message is already in the thread.
			if (d.step === "escalation" || d.rerouted) {
				if (open) addRoute(open, d);
				continue;
			}
			// The router sent it without a model turn: this item is the user's message.
			const text = d.split?.message ?? d.text ?? item.text;
			open = undefined;
			if (!splitBrowserContext(text)) continue;
			open = { entryId: item.entryId, timestamp: item.timestamp, role: "user", text: cut(text.trim()) };
			out.push(open);
			addRoute(open, d);
			continue;
		}
		if (item.role === "helm" && item.customType === "helm-reply") {
			const d = details<ReplyDetails>(item);
			const answered = d.question?.status === "answered" ? d.question.messageId : undefined;
			const to = d.inReplyTo && byMessageId.has(d.inReplyTo) ? d.inReplyTo : answered;
			if (!to || !byMessageId.has(to)) continue;
			const text = (d.text ?? item.text).trim();
			if (!text) continue;
			const reply: ConversationItem = {
				entryId: item.entryId,
				timestamp: item.timestamp,
				role: "captain",
				text: cut(text),
			};
			if (d.captainId) reply.captainId = d.captainId;
			if (d.captainName ?? d.captainId) reply.from = d.captainName ?? d.captainId;
			out.push(reply);
			continue;
		}
		if (item.role === "assistant" && open && item.text.trim()) {
			out.push({ entryId: item.entryId, timestamp: item.timestamp, role: "dispatch", text: cut(item.text.trim()) });
		}
	}
	return out.slice(-Math.max(1, limit));
}
