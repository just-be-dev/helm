/**
 * Putting Helm items into the Orchestrator thread (types and details in `../shared/messages.ts`; the ui
 * module draws them). Each item has a plain-text `content` that reads well without a renderer.
 *
 * Message or entry (does the Orchestrator model see it on a later escalation?):
 *
 * | Item | As | Why |
 * | --- | --- | --- |
 * | `helm-routed` | message | Short; the model needs it to answer "what did I tell Board?" or to move a message. |
 * | `helm-reply` | message, text capped at `REPLY_CONTEXT_MAX` | Answers the user; follow-ups ("do the second one") need it. The full text stays in `details`. |
 * | `helm-needs-you` with new or changed items | message | The user's next short reply usually answers it. |
 * | `helm-needs-you` with only removals | entry | Bookkeeping; the digest shows the current list. |
 * | `helm-notice` (errors, restarts) | entry (+ `ui.notify` for warnings outside the TUI) | Not worth context. |
 * | `helm-handoff` | message | One line ("Research → Helm: title"); the model needs it to answer "what did Research send?". |
 * | catch-up summary | message (`helm-notice`) | One bounded summary of what happened while Orchestrator was closed. |
 *
 * Messages are sent with `triggerTurn: false`: they never start a Orchestrator model turn. While the
 * Orchestrator model is streaming, Pi (1.5.2–1.8.0) holds such messages until the current turn ends (and drops
 * them if Orchestrator quits first). So while it streams, a message item is shown at once as an
 * entry, and its copy for the model's context is sent hidden (`display: false`): Pi appends it
 * when the turn ends. Shown once, persisted at once, and still in the model's context. Readers of
 * the session file (helmd's Orchestrator host) skip hidden Helm messages for the same reason, and a
 * hosted Orchestrator sends no `ui.notify` copy of the entry (the host shows the entry itself).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describeImages } from "../../protocol/attachments.ts";
import {
	HELM_MESSAGE,
	type HelmAnswerDetails,
	type HelmHandoffDetails,
	type HelmMessageDetails,
	type HelmNeedsYouDetails,
	type HelmNoticeDetails,
	type HelmReplyDetails,
	type HelmRoutedDetails,
} from "../shared/messages.ts";

/** Longest agent reply put into the model's context (the renderer shows `details.text` in full). */
export const REPLY_CONTEXT_MAX = 1500;

/** The part of the Pi API this module uses. */
export type ThreadSink = Pick<ExtensionAPI, "sendMessage" | "appendEntry">;

export interface Notifier {
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

/** The parts of an ExtensionContext the emitter reads (the newest one Orchestrator was handed). */
export interface EmitterContext {
	readonly hasUI: boolean;
	readonly mode?: string;
	readonly ui: Notifier;
	isIdle(): boolean;
}

function cap(text: string, max: number, more: string): string {
	return text.length <= max ? text : `${text.slice(0, max).trimEnd()}… ${more}`;
}

function quote(text: string, max = 120): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return `"${flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`}"`;
}

/**
 * The routed item's text. It never repeats a message that is already in the thread: an escalated
 * message is there as the user's own message (only the route is added, or what was sent when the
 * Orchestrator model reworded it), and a `/reroute` moves a message shown before (a short quote).
 */
export function routedContent(d: HelmRoutedDetails): string {
	const pics = d.images?.length ? ` (${describeImages(d.images)})` : "";
	const mode = d.delivery === "queue" ? "" : ` [${d.delivery}]`;
	if (d.split) {
		// One line per part: "→ Helm (part 1 of 2): fix the modal wrap". The first item of a message
		// the router split carries the message, which is not in the thread yet.
		const how = d.rerouted
			? `/reroute${d.reroutedFrom ? `, moved from ${d.reroutedFrom}` : ""}`
			: d.step === "escalation"
				? "Orchestrator model"
				: "";
		const tag = `part ${d.split.index} of ${d.split.count}${how ? `, ${how}` : ""}`;
		const line = `→ ${d.agentName} (${tag})${mode}: ${quote(d.text, 80)}${pics}`;
		return d.split.message ? `${d.split.message}\n${line}` : line;
	}
	if (d.rerouted) {
		const moved = d.reroutedFrom ? `, moved from ${d.reroutedFrom}` : "";
		return `→ ${d.agentName} (/reroute${moved})${mode}: ${quote(d.text)}${pics}`;
	}
	if (d.step === "escalation") {
		return `→ ${d.agentName} (Orchestrator model)${mode}${d.reworded ? `: sent ${quote(d.text, 400)}` : ""}${pics}`;
	}
	const how =
		d.step === "classifier" && d.confidence !== undefined
			? ` (${d.classifier ?? "classifier"} ${d.confidence.toFixed(2)})`
			: d.step === "command"
				? " (/to)"
				: "";
	const moved = d.reroutedFrom ? ` (moved from ${d.reroutedFrom})` : "";
	return `→ ${d.agentName}${how}${mode}${moved}: ${d.text}${pics}`;
}

export function replyContent(d: HelmReplyDetails): string {
	const tags = [
		d.split ? `part ${d.split.index} of ${d.split.count}; ${d.split.replied} of ${d.split.count} replied` : "",
		d.question?.status === "answered" ? `answers ${quote(d.question.text, 80)}` : "",
		d.catchUp ? "while you were away" : "",
		d.stopped ? "stopped before it answered" : d.error ? `run failed: ${d.error}; may be incomplete` : "",
	];
	const label = `${d.agentName}${tags.some(Boolean) ? ` (${tags.filter(Boolean).join("; ")})` : ""}`;
	return `${label}: ${cap(d.text, REPLY_CONTEXT_MAX, `(truncated; /thread ${d.threadId} shows all)`)}`;
}

export function needsYouContent(d: HelmNeedsYouDetails): string {
	const added = new Set(d.added);
	const changed = new Set(d.changed ?? []);
	const mark = (id: string): string => (added.has(id) ? " (new)" : changed.has(id) ? " (updated)" : "");
	const lines = d.items.map((item) => `- ${item.text}${mark(item.id)}`);
	return `${d.agentName} needs you:\n${lines.join("\n")}`;
}

export function noticeContent(d: HelmNoticeDetails): string {
	return `${d.level === "error" ? "Helm error: " : "Helm: "}${d.text}`;
}

export function handoffContent(d: HelmHandoffDetails): string {
	return `${d.fromName} → ${d.toName} (handoff): ${d.title} (${d.path})`;
}

export class ThreadEmitter {
	private readonly sink: ThreadSink;
	private ctx: EmitterContext | undefined;
	/**
	 * The host shows the thread's entries itself (helmd's Orchestrator host reads the session file for
	 * the app), so an entry needs no `ui.notify` copy: that copy would be a second line.
	 */
	private readonly hostShowsEntries: boolean;

	constructor(sink: ThreadSink, options: { hostShowsEntries?: boolean } = {}) {
		this.sink = sink;
		this.hostShowsEntries = options.hostShowsEntries ?? false;
	}

	/** The current context (set on every session_start / handler). */
	bind(ctx: EmitterContext | undefined): void {
		this.ctx = ctx;
	}

	/** Whether the Orchestrator model is mid-run (Pi would hold a `triggerTurn: false` message until the turn ends). */
	busy(): boolean {
		try {
			return this.ctx ? !this.ctx.isIdle() : false;
		} catch {
			return false; // a stale context after a session replacement
		}
	}

	/** Whether Pi's TUI draws the thread (it runs the ui module's renderers; `ui.notify` adds its own chat line). */
	private tui(): boolean {
		return this.ctx?.mode === "tui";
	}

	notify(message: string, type: "info" | "warning" | "error" = "info"): void {
		try {
			if (this.ctx?.hasUI) this.ctx.ui.notify(message, type);
		} catch {
			// a stale context after a session replacement; nothing to show it on
		}
	}

	private message<K extends keyof HelmMessageDetails>(customType: K, content: string, details: HelmMessageDetails[K]) {
		if (this.busy()) {
			// Shown now as an entry; the model's copy goes in hidden and Pi appends it after the turn.
			this.sink.appendEntry(customType, details);
			this.sink.sendMessage({ customType, content, display: false, details }, { triggerTurn: false });
			// RPC hosts run no renderers for entries: give them the text too (unless the host shows entries).
			if (!this.tui() && !this.hostShowsEntries) this.notify(content, "info");
			return;
		}
		this.sink.sendMessage({ customType, content, display: true, details }, { triggerTurn: false });
	}

	routed(details: HelmRoutedDetails): void {
		this.message(HELM_MESSAGE.routed, routedContent(details), details);
	}

	reply(details: HelmReplyDetails): void {
		this.message(HELM_MESSAGE.reply, replyContent(details), details);
	}

	needsYou(details: HelmNeedsYouDetails): void {
		if (details.added.length > 0 || (details.changed?.length ?? 0) > 0)
			this.message(HELM_MESSAGE.needsYou, needsYouContent(details), details);
		else this.sink.appendEntry(HELM_MESSAGE.needsYou, details);
	}

	/**
	 * The user answered a needs-you item: an entry (the agent's reply follows as a reply). The
	 * answer itself shows inside the needs-you card, which follows its items; renderers draw this
	 * as a one-line marker of when it was given.
	 */
	answer(details: HelmAnswerDetails): void {
		this.sink.appendEntry(HELM_MESSAGE.answer, details);
	}

	/**
	 * A notice kept out of the model's context: an entry. Outside the TUI (RPC hosts run no entry
	 * renderers) warnings and errors also go to `ui.notify`; in the TUI the entry is the one
	 * display (Pi's notify would add a second "Warning: …" line).
	 */
	notice(details: HelmNoticeDetails): void {
		this.sink.appendEntry(HELM_MESSAGE.notice, details);
		if (details.level !== "info" && !this.tui()) this.notify(noticeContent(details), details.level);
	}

	/** One agent handed information to another: a short message (the file holds the write-up). */
	handoff(details: HelmHandoffDetails): void {
		this.message(HELM_MESSAGE.handoff, handoffContent(details), details);
	}

	/** A notice the Orchestrator model should see later (catch-up summaries). */
	noticeMessage(details: HelmNoticeDetails): void {
		this.message(HELM_MESSAGE.notice, noticeContent(details), details);
	}
}
