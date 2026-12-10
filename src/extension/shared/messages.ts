/**
 * The contract between the Orchestrator module (WP3), which puts Helm items into the Orchestrator thread,
 * and the ui module (WP4), which draws them. Both import from here; neither edits it without
 * saying so in its final report.
 *
 * The Orchestrator module emits each item either with `pi.sendMessage({ customType, content, display:
 * true, details })` (when the Orchestrator model should see it on a later escalation) or with
 * `pi.appendEntry(customType, details)` (when it should stay out of the model's context). The ui
 * module registers a message renderer and an entry renderer for every type, so either works.
 * `content`, when present, is a plain-text fallback that reads well without a renderer.
 */

import type { ImageRef } from "../../protocol/attachments.ts";
import type { ReplyQuestion } from "../../protocol/events.ts";
import type { DigestItem, RoutingStep, ThreadState } from "../../protocol/model.ts";

export const HELM_MESSAGE = {
	/** A user message that the router sent to an agent without a Orchestrator model turn. */
	routed: "helm-routed",
	/** An agent's reply shown in Orchestrator. */
	reply: "helm-reply",
	/** A change to an agent's needs-you list shown in Orchestrator. */
	needsYou: "helm-needs-you",
	/** The user answered a needs-you item (from any client: /needs, the Helm app, `helm answer`). */
	answer: "helm-answer",
	/** Anything else Helm tells the user: errors, catch-up summaries, confirmations. */
	notice: "helm-notice",
	/** One agent handed information to another (`agent_handoff`); a line that opens the handoff file. */
	handoff: "helm-handoff",
} as const;

export type HelmMessageType = (typeof HELM_MESSAGE)[keyof typeof HELM_MESSAGE];

export interface HelmRoutedDetails {
	/** Id of the user message, as passed to `agent.send` and written to the routing log. */
	messageId: string;
	text: string;
	agentId: string;
	agentName: string;
	step: RoutingStep;
	/** Label of the classifier that decided, e.g. "clef". Set when `step` is "classifier". */
	classifier?: string;
	/** Probability of the chosen agent. Set when `step` is "classifier". */
	confidence?: number;
	delivery: "queue" | "steer" | "interrupt";
	/** Set when `/reroute` moved the message here from another agent. */
	reroutedFrom?: string;
	/**
	 * The message replies to an earlier feed card (the app's Reply, src/protocol/reply-to.ts): the
	 * card's user message and/or the agent's reply entry, and a short quote for "↩ reply to …".
	 */
	replyTo?: { agentId: string; messageId?: string; replyId?: string; quote: string };
	/**
	 * Set by `/reroute`: the message is already in the thread, so the item shows only the routing
	 * line with a short quote, not the text again as a user message.
	 */
	rerouted?: boolean;
	/**
	 * Step "escalation" only: the Orchestrator model sent other text than the user typed. The item then
	 * quotes what was sent. (An escalated message is already in the thread as the user's own
	 * message, so the item never shows it again as a user message.)
	 */
	reworded?: boolean;
	/**
	 * Step "router" only: the router did not know and sent it to the agent the user last wrote
	 * to. The feed marks it "guessed"; `/reroute` (or the app's Move) moves it.
	 */
	guessed?: boolean;
	/**
	 * Images that went with the message (references into `<HELM_HOME>/attachments/`; name and pixel
	 * size for the transcript line "🖼 1 image · screenshot.png 1280×720").
	 */
	images?: ImageRef[];
	/**
	 * Set when this is one part of a split message (DESIGN.md "Split messages"): one item per part,
	 * all with the same `messageId`. `text` is then the part's own segment (the routing line shows
	 * it as an excerpt, "→ Helm: fix the modal wrap"), not what the agent received (the framed
	 * part, see src/protocol/split.ts).
	 */
	split?: HelmSplitPart;
}

export interface HelmSplitPart {
	/** 1-based. */
	index: number;
	count: number;
	/**
	 * The whole message, on the first item of a message the router split (step "address"): that
	 * item shows it as the user's message, the others only their routing lines. Omitted when the
	 * message is already in the thread (the Orchestrator model split it) and on later parts.
	 */
	message?: string;
}

export interface HelmReplyDetails {
	agentId: string;
	agentName: string;
	threadId: string;
	text: string;
	/** Id of the user message this answers, if it answers one. */
	inReplyTo?: string;
	/** Event seq of the `agent.reply` event. */
	seq: number;
	/** True when shown during catch-up after Orchestrator was closed. */
	catchUp?: boolean;
	/** Set when the agent's run ended in an error: `text` is what it wrote before that (may be partial). */
	error?: string;
	/** Set when the agent's run was stopped before it answered (`agent.reply.stopped`). */
	stopped?: boolean;
	/**
	 * The reply answers part `index` of a split message (`inReplyTo`); `replied` of its `count`
	 * agents have replied so far, this one included ("1 of 2 replied").
	 */
	split?: { index: number; count: number; replied: number };
	/**
	 * An open question (DESIGN.md "Open questions"), from `agent.reply.question`: `open` when this
	 * reply deferred the answer to thread work (the app shows the question as pending), `answered` when
	 * this reply, from a later turn, is the answer to the user's message `messageId`.
	 */
	question?: ReplyQuestion;
}

export interface HelmNeedsYouDetails {
	agentId: string;
	agentName: string;
	/** The agent's whole needs-you list after the change (with options and answers, from helmd). */
	items: DigestItem[];
	/** Ids that are new in this change. */
	added: string[];
	/** Ids that were already open but whose text changed. */
	changed?: string[];
	seq: number;
}

export interface HelmAnswerDetails {
	agentId: string;
	agentName: string;
	itemId: string;
	/** The item's text (the question). */
	itemText: string;
	/** The option the user picked. */
	option?: string;
	/** What the user wrote. */
	text?: string;
	answeredAt: string;
	/** `messageId` the answer was delivered with. */
	messageId: string;
	/** Client that answered ("helm-dispatch", "helm-app", "helm-cli"). */
	by?: string;
	seq: number;
}

export interface HelmNoticeDetails {
	level: "info" | "warning" | "error";
	text: string;
	agentId?: string;
	threadId?: string;
	threadState?: ThreadState;
	/** Event seq, when the notice reports a helmd event (so a restart does not show it again). */
	seq?: number;
	/** The escalated message this notice says was never handled (so a restart does not say it again). */
	unhandledMessageId?: string;
	/** Set on a thread's lifecycle notice (started, finished, failed, asking its agent). */
	lifecycle?: ThreadLifecycle;
}

/** A handoff between two agents (event `agent.handoff`, DESIGN.md "Handoffs"). */
export interface HelmHandoffDetails {
	fromAgentId: string;
	fromName: string;
	toAgentId: string;
	toName: string;
	title: string;
	/** The handoff file in the receiver's Drive (`handoffs/<id>.md`). */
	path: string;
	/** How the receiver gets it: "delivered" (it reads it now), "queued" or "waiting". */
	delivery?: string;
	seq: number;
}

/** What happened to a thread, for its lifecycle notice in Orchestrator. */
export type ThreadLifecycle = "started" | "finished" | "failed" | "asking";

export interface HelmMessageDetails {
	"helm-routed": HelmRoutedDetails;
	"helm-reply": HelmReplyDetails;
	"helm-needs-you": HelmNeedsYouDetails;
	"helm-answer": HelmAnswerDetails;
	"helm-notice": HelmNoticeDetails;
	"helm-handoff": HelmHandoffDetails;
}

/**
 * Slash commands of the Orchestrator role, split so two modules never register the same name.
 * The Orchestrator module owns the first list, the ui module the second.
 */
export const DISPATCH_COMMANDS = ["agent", "to", "reroute", "helm-doctor", "costs", "recent"] as const;
export const UI_COMMANDS = ["digest", "helm", "thread", "activity", "needs"] as const;

/** Keys for `ctx.ui.setStatus` and `ctx.ui.setWidget`, so modules do not collide. */
export const UI_KEYS = {
	/** Footer: the router's last decision or state (Orchestrator module). */
	routerStatus: "helm-router",
	/** Footer: counts across agents (ui module). */
	digestStatus: "helm-digest",
	/** Widget above the editor: the roll-up (ui module). */
	digestWidget: "helm-digest",
	/** Widget above the editor, below the roll-up: what running threads do now (ui module). */
	activityWidget: "helm-activity",
} as const;
