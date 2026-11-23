/**
 * Putting Helm items into the bridge thread (types and details in `../shared/messages.ts`; the ui
 * module draws them). Each item has a plain-text `content` that reads well without a renderer.
 *
 * Message or entry (does the bridge model see it on a later escalation?):
 *
 * | Item | As | Why |
 * | --- | --- | --- |
 * | `helm-routed` | message | Short; the model needs it to answer "what did I tell Board?" or to move a message. |
 * | `helm-reply` | message, text capped at `REPLY_CONTEXT_MAX` | Answers the user; follow-ups ("do the second one") need it. The full text stays in `details`. |
 * | `helm-needs-you` with new items | message | The user's next short reply usually answers it. |
 * | `helm-needs-you` with only removals | entry | Bookkeeping; the digest shows the current list. |
 * | `helm-notice` (errors, restarts) | entry + `ui.notify` | Not worth context; notify makes it visible without the ui renderer. |
 * | catch-up summary | message (`helm-notice`) | One bounded summary of what happened while the bridge was closed. |
 *
 * Messages are sent with `triggerTurn: false`: they never start a bridge model turn. While the
 * bridge model is streaming, Pi appends them after the current turn.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	HELM_MESSAGE,
	type HelmMessageDetails,
	type HelmNeedsYouDetails,
	type HelmNoticeDetails,
	type HelmReplyDetails,
	type HelmRoutedDetails,
} from "../shared/messages.ts";

/** Longest captain reply put into the model's context (the renderer shows `details.text` in full). */
export const REPLY_CONTEXT_MAX = 1500;

/** The part of the Pi API this module uses. */
export type ThreadSink = Pick<ExtensionAPI, "sendMessage" | "appendEntry">;

export interface Notifier {
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

function cap(text: string, max: number, more: string): string {
	return text.length <= max ? text : `${text.slice(0, max).trimEnd()}… ${more}`;
}

export function routedContent(d: HelmRoutedDetails): string {
	const how =
		d.step === "classifier" && d.confidence !== undefined
			? ` (${d.classifier ?? "classifier"} ${d.confidence.toFixed(2)})`
			: d.step === "escalation"
				? " (bridge)"
				: d.step === "command"
					? " (/to)"
					: "";
	const mode = d.delivery === "queue" ? "" : ` [${d.delivery}]`;
	const moved = d.reroutedFrom ? ` (moved from ${d.reroutedFrom})` : "";
	return `→ ${d.captainName}${how}${mode}${moved}: ${d.text}`;
}

export function replyContent(d: HelmReplyDetails): string {
	const label = d.catchUp ? `${d.captainName} (while you were away)` : d.captainName;
	return `${label}: ${cap(d.text, REPLY_CONTEXT_MAX, `(truncated; /thread ${d.threadId} shows all)`)}`;
}

export function needsYouContent(d: HelmNeedsYouDetails): string {
	if (d.items.length === 0) return `${d.captainName}: nothing needs you any more.`;
	const added = new Set(d.added);
	const lines = d.items.map((item) => `- ${item.text}${added.has(item.id) ? " (new)" : ""}`);
	return `${d.captainName} needs you:\n${lines.join("\n")}`;
}

export function noticeContent(d: HelmNoticeDetails): string {
	return `${d.level === "error" ? "Helm error: " : "Helm: "}${d.text}`;
}

export class ThreadEmitter {
	private readonly sink: ThreadSink;
	private notifier: Notifier | undefined;

	constructor(sink: ThreadSink) {
		this.sink = sink;
	}

	/** The current context's UI (set on every session_start / handler; may be absent in print mode). */
	setNotifier(notifier: Notifier | undefined): void {
		this.notifier = notifier;
	}

	notify(message: string, type: "info" | "warning" | "error" = "info"): void {
		try {
			this.notifier?.notify(message, type);
		} catch {
			// a stale context after a session replacement; nothing to show it on
		}
	}

	private message<K extends keyof HelmMessageDetails>(customType: K, content: string, details: HelmMessageDetails[K]) {
		this.sink.sendMessage({ customType, content, display: true, details }, { triggerTurn: false });
	}

	routed(details: HelmRoutedDetails): void {
		this.message(HELM_MESSAGE.routed, routedContent(details), details);
	}

	reply(details: HelmReplyDetails): void {
		this.message(HELM_MESSAGE.reply, replyContent(details), details);
	}

	needsYou(details: HelmNeedsYouDetails): void {
		if (details.added.length > 0) this.message(HELM_MESSAGE.needsYou, needsYouContent(details), details);
		else this.sink.appendEntry(HELM_MESSAGE.needsYou, details);
	}

	/** A notice kept out of the model's context: an entry, plus a transient notify for warnings and errors. */
	notice(details: HelmNoticeDetails): void {
		this.sink.appendEntry(HELM_MESSAGE.notice, details);
		if (details.level !== "info") this.notify(noticeContent(details), details.level);
	}

	/** A notice the bridge model should see later (catch-up summaries). */
	noticeMessage(details: HelmNoticeDetails): void {
		this.message(HELM_MESSAGE.notice, noticeContent(details), details);
	}
}
