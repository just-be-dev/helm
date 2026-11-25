/**
 * What the bridge remembers between messages: the captains it has seen (names, needs-you lists),
 * the recent conversation, which captain spoke last, the last user message (for `/reroute`), and
 * escalated messages the bridge model may still route. In memory; rebuilt from the session's own
 * entries and from helmd on start.
 */

import type { DeliveryMode, DigestItem } from "../../protocol/model.ts";
import type { ConversationTurn } from "./classifier.ts";
import type { AttachedImage } from "./images.ts";

export interface KnownCaptain {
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
	/** Captain it went to, if routed. */
	routedTo?: string;
	step: "address" | "classifier" | "escalation" | "command";
	/** Delivery mode it was sent (or asked to be sent) with. */
	mode?: DeliveryMode;
	/** Images that came with it (kept in memory, so helm_route can forward them with an escalation). */
	images?: AttachedImage[];
}

/** Keep this many conversation turns for the classifier. */
const MAX_RECENT = 12;

/** What the bridge knows about a crew thread, for its lifecycle notices. */
export interface KnownCrew {
	name?: string;
	/** When its current run started (ms), from the `thread.state` event that set it running. */
	runningSince?: number;
	/** Cost and reply of its last settled run (`thread.reply`, which comes before the state change). */
	lastCostUsd?: number;
	lastReply?: string;
}

export class BridgeState {
	readonly captains = new Map<string, KnownCaptain>();
	/** Crew threads seen in events since the bridge started (names, run start, last run). */
	readonly crew = new Map<string, KnownCrew>();
	/**
	 * Needs-you items per captain (id → text) as of the last event the bridge handled. Only events
	 * update it (not `captain.list`, which can already include a change whose event is still on its
	 * way), so a `digest.changed` is always compared with what the bridge last showed.
	 */
	readonly needsYouSeen = new Map<string, Map<string, string>>();
	/**
	 * `messageId`s of needs-you answers the bridge knows about (shown, or already there when it
	 * started), so an answer appears once however many digest changes carry it.
	 */
	readonly answersSeen = new Set<string>();
	/** Captains that added (or reworded) a needs-you item since their last reply: that reply asked something. */
	readonly askedSinceReply = new Set<string>();
	readonly recent: ConversationTurn[] = [];
	lastSpeaker: { captainId: string; at: number; text: string; asked?: boolean } | undefined;
	lastUserMessage: UserMessageRecord | undefined;
	/** Escalated messages by id, newest last. `routedTo` is set once the bridge model routed it. */
	readonly escalations = new Map<string, UserMessageRecord>();
	/** Seq of the newest event the bridge has handled. */
	cursor = 0;
	/** User message ids this bridge sent itself (so `captain.message` echoes are not counted twice). */
	private readonly ownMessageIds = new Set<string>();
	/** The conversation turn of each recent user message, to fill in `to` once it is routed. */
	private readonly turnsById = new Map<string, ConversationTurn>();
	/** `messageId→captainId` pairs whose routed item is in the thread, so a resend never shows it twice. */
	private readonly routedShown = new Set<string>();

	captainName(id: string): string {
		return this.captains.get(id)?.name ?? id;
	}

	upsertCaptain(c: KnownCaptain): void {
		const prev = this.captains.get(c.id);
		this.captains.set(c.id, { ...prev, ...c });
	}

	addTurn(turn: ConversationTurn): void {
		this.recent.push(turn);
		if (this.recent.length > MAX_RECENT) this.recent.splice(0, this.recent.length - MAX_RECENT);
	}

	/** Record a user message the bridge routed or escalated. */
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

	/** Mark a message as sent to a captain (address, classifier, tool, /to, or /reroute). */
	markRouted(messageId: string, captainId: string, mode?: DeliveryMode): void {
		this.markOwn(messageId);
		const escalation = this.escalations.get(messageId);
		if (escalation) {
			escalation.routedTo = captainId;
			if (mode) escalation.mode = mode;
		}
		if (this.lastUserMessage?.messageId === messageId) {
			this.lastUserMessage.routedTo = captainId;
			if (mode) this.lastUserMessage.mode = mode;
		}
		const turn = this.turnsById.get(messageId);
		if (turn) turn.to = captainId;
	}

	isOwnMessage(messageId: string): boolean {
		return this.ownMessageIds.has(messageId);
	}

	/**
	 * Mark a message id as the bridge's own before it is sent: helmd publishes `captain.message`
	 * before `captain.send` answers, and that echo must not count as a second user turn.
	 */
	markOwn(messageId: string): void {
		this.ownMessageIds.add(messageId);
		if (this.ownMessageIds.size > 500) {
			const oldest = this.ownMessageIds.values().next().value;
			if (oldest !== undefined) this.ownMessageIds.delete(oldest);
		}
	}

	/** Record that the routed item for `messageId` → `captainId` is shown. False when it already was. */
	noteRoutedShown(messageId: string, captainId: string): boolean {
		const key = `${messageId}\u0000${captainId}`;
		if (this.routedShown.has(key)) return false;
		this.routedShown.add(key);
		if (this.routedShown.size > 200) {
			const oldest = this.routedShown.values().next().value;
			if (oldest !== undefined) this.routedShown.delete(oldest);
		}
		return true;
	}

	/** Escalated messages the bridge model has not routed yet, oldest first. */
	openEscalations(): UserMessageRecord[] {
		return [...this.escalations.values()].filter((r) => r.routedTo === undefined);
	}

	/** The newest escalated message the bridge model has not routed yet. */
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
