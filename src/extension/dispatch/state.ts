/**
 * What Orchestrator remembers between messages: the agents it has seen (names, needs-you lists),
 * the recent conversation, which agent spoke last, the last user message (for `/reroute`), and
 * escalated messages the Orchestrator model may still route. In memory; rebuilt from the session's own
 * entries and from helmd on start.
 */

import type { DeliveryMode, DigestItem, RoutingStep } from "../../protocol/model.ts";
import type { ConversationTurn } from "./classifier.ts";
import type { AttachedImage } from "./images.ts";

export interface KnownAgent {
	id: string;
	name: string;
	alias?: string;
	needsYou: DigestItem[];
	archived?: boolean;
}

export interface UserMessageRecord {
	messageId: string;
	text: string;
	at: number;
	/** Agent it went to, if routed. */
	routedTo?: string;
	step: RoutingStep;
	/** Delivery mode it was sent (or asked to be sent) with. */
	mode?: DeliveryMode;
	/** Images that came with it (kept in memory, so helm_route can forward them with an escalation). */
	images?: AttachedImage[];
	/** Split messages: where each part went (by `index`, 1-based), for `/reroute <n>`. */
	parts?: UserMessagePart[];
}

/** One part of a split user message (src/protocol/split.ts). */
export interface UserMessagePart {
	index: number;
	count: number;
	agentId: string;
	/** The part's own words (preamble and segment). */
	text: string;
	/** The segment alone (the routing line's excerpt). */
	segment: string;
	/** The whole message. */
	message: string;
}

/** Which agents of a split message have replied, for "1 of 2 replied". */
interface SplitProgress {
	count: number;
	/** Agent id → part index. */
	parts: Map<string, number>;
	replied: Set<string>;
}

/** Keep this many conversation turns for the classifier. */
const MAX_RECENT = 12;

/** What Orchestrator knows about a thread, for its lifecycle notices. */
export interface KnownThread {
	name?: string;
	/** When its current run started (ms), from the `thread.state` event that set it running. */
	runningSince?: number;
	/** Cost and reply of its last settled run (`thread.reply`, which comes before the state change). */
	lastCostUsd?: number;
	lastReply?: string;
}

export class DispatchState {
	readonly agents = new Map<string, KnownAgent>();
	/** Threads seen in events since Orchestrator started (names, run start, last run). */
	readonly workThreads = new Map<string, KnownThread>();
	/**
	 * Needs-you items per agent (id → text) as of the last event Orchestrator handled. Only events
	 * update it (not `agent.list`, which can already include a change whose event is still on its
	 * way), so a `digest.changed` is always compared with what Orchestrator last showed.
	 */
	readonly needsYouSeen = new Map<string, Map<string, string>>();
	/**
	 * `messageId`s of needs-you answers Orchestrator knows about (shown, or already there when it
	 * started), so an answer appears once however many digest changes carry it.
	 */
	readonly answersSeen = new Set<string>();
	/** Agents that added (or reworded) a needs-you item since their last reply: that reply asked something. */
	readonly askedSinceReply = new Set<string>();
	readonly recent: ConversationTurn[] = [];
	lastSpeaker: { agentId: string; at: number; text: string; asked?: boolean } | undefined;
	lastUserMessage: UserMessageRecord | undefined;
	/** Phase of the pending helmd restart as of the last `daemon.restart` event (one notice per phase). */
	restartPhase: string | undefined;
	/** Escalated messages by id, newest last. `routedTo` is set once the Orchestrator model routed it. */
	readonly escalations = new Map<string, UserMessageRecord>();
	/** Seq of the newest event Orchestrator has handled. */
	cursor = 0;
	/** User message ids this Orchestrator sent itself (so `agent.message` echoes are not counted twice). */
	private readonly ownMessageIds = new Set<string>();
	/** The conversation turn of each recent user message, to fill in `to` once it is routed. */
	private readonly turnsById = new Map<string, ConversationTurn>();
	/** `messageId→agentId` pairs whose routed item is in the thread, so a resend never shows it twice. */
	private readonly routedShown = new Set<string>();
	/** Split messages by id: their parts' agents and who replied. */
	private readonly splits = new Map<string, SplitProgress>();
	/** Split messages whose text is already in the thread (the first part's item shows it). */
	private readonly splitMessageShown = new Set<string>();

	agentName(id: string): string {
		return this.agents.get(id)?.name ?? id;
	}

	upsertAgent(c: KnownAgent): void {
		const prev = this.agents.get(c.id);
		this.agents.set(c.id, { ...prev, ...c });
	}

	addTurn(turn: ConversationTurn): void {
		this.recent.push(turn);
		if (this.recent.length > MAX_RECENT) this.recent.splice(0, this.recent.length - MAX_RECENT);
	}

	/** Record a user message Orchestrator routed or escalated. */
	recordUserMessage(record: UserMessageRecord): void {
		this.lastUserMessage = record;
		this.markOwn(record.messageId);
		if (record.step === "escalation" && record.routedTo === undefined) {
			this.escalations.set(record.messageId, record);
			// Keep the map small: the model only ever routes recent escalations.
			while (this.escalations.size > 20) {
				const oldest = this.escalations.keys().next().value;
				if (oldest === undefined) break;
				this.escalations.delete(oldest);
			}
		}
		const turn: ConversationTurn = { from: "user", text: record.text, at: record.at };
		if (record.routedTo) turn.to = record.routedTo;
		this.addTurn(turn);
		this.turnsById.set(record.messageId, turn);
		if (this.turnsById.size > MAX_RECENT) {
			const oldest = this.turnsById.keys().next().value;
			if (oldest !== undefined) this.turnsById.delete(oldest);
		}
	}

	/** Mark a message as sent to an agent (address, classifier, tool, /to, or /reroute). */
	markRouted(messageId: string, agentId: string, mode?: DeliveryMode): void {
		this.markOwn(messageId);
		const escalation = this.escalations.get(messageId);
		if (escalation) {
			escalation.routedTo = agentId;
			if (mode) escalation.mode = mode;
		}
		if (this.lastUserMessage?.messageId === messageId) {
			this.lastUserMessage.routedTo = agentId;
			if (mode) this.lastUserMessage.mode = mode;
		}
		const turn = this.turnsById.get(messageId);
		if (turn) turn.to = agentId;
	}

	/**
	 * Record where a part of a split message went (first send, or a `/reroute <n>`). The message
	 * must be recorded already (`recordUserMessage`); its record gets the part.
	 */
	setPart(messageId: string, part: UserMessagePart): void {
		const records = [this.lastUserMessage, this.escalations.get(messageId)];
		for (const record of new Set(records)) {
			if (record?.messageId !== messageId) continue;
			record.parts ??= [];
			const i = record.parts.findIndex((p) => p.index === part.index);
			if (i >= 0) record.parts[i] = part;
			else record.parts.push(part);
			record.parts.sort((a, b) => a.index - b.index);
		}
		let progress = this.splits.get(messageId);
		if (!progress) {
			progress = { count: part.count, parts: new Map(), replied: new Set() };
			this.splits.set(messageId, progress);
			while (this.splits.size > 50) {
				const oldest = this.splits.keys().next().value;
				if (oldest === undefined) break;
				this.splits.delete(oldest);
			}
		}
		for (const [agentId, index] of progress.parts) if (index === part.index) progress.parts.delete(agentId);
		progress.parts.set(part.agentId, part.index);
	}

	/**
	 * An agent replied to a message: when it was a split message, which part that agent had and
	 * how many of its agents have replied so far.
	 */
	noteSplitReply(messageId: string, agentId: string): { index: number; count: number; replied: number } | undefined {
		const progress = this.splits.get(messageId);
		const index = progress?.parts.get(agentId);
		if (!progress || index === undefined) return undefined;
		progress.replied.add(agentId);
		const replied = [...progress.replied].filter((id) => progress.parts.has(id)).length;
		return { index, count: progress.count, replied };
	}

	/** The first time for a message: its routed item shows the whole split message. */
	noteSplitMessageShown(messageId: string): boolean {
		if (this.splitMessageShown.has(messageId)) return false;
		this.splitMessageShown.add(messageId);
		if (this.splitMessageShown.size > 50) {
			const oldest = this.splitMessageShown.values().next().value;
			if (oldest !== undefined) this.splitMessageShown.delete(oldest);
		}
		return true;
	}

	isOwnMessage(messageId: string): boolean {
		return this.ownMessageIds.has(messageId);
	}

	/**
	 * Mark a message id as Orchestrator's own before it is sent: helmd publishes `agent.message`
	 * before `agent.send` answers, and that echo must not count as a second user turn.
	 */
	markOwn(messageId: string): void {
		this.ownMessageIds.add(messageId);
		if (this.ownMessageIds.size > 500) {
			const oldest = this.ownMessageIds.values().next().value;
			if (oldest !== undefined) this.ownMessageIds.delete(oldest);
		}
	}

	/** Record that the routed item for `messageId` → `agentId` is shown. False when it already was. */
	noteRoutedShown(messageId: string, agentId: string): boolean {
		const key = `${messageId}\u0000${agentId}`;
		if (this.routedShown.has(key)) return false;
		this.routedShown.add(key);
		if (this.routedShown.size > 200) {
			const oldest = this.routedShown.values().next().value;
			if (oldest !== undefined) this.routedShown.delete(oldest);
		}
		return true;
	}

	/** Escalated messages the Orchestrator model has not routed yet, oldest first. */
	openEscalations(): UserMessageRecord[] {
		return [...this.escalations.values()].filter((r) => r.routedTo === undefined);
	}

	/** The newest escalated message the Orchestrator model has not routed yet. */
	latestOpenEscalation(): UserMessageRecord | undefined {
		return this.openEscalations().at(-1);
	}

	/** The newest escalated message, routed or not. */
	latestEscalation(): UserMessageRecord | undefined {
		let latest: UserMessageRecord | undefined;
		for (const record of this.escalations.values()) latest = record;
		return latest;
	}
}
