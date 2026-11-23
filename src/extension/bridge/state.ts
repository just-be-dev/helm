/**
 * What the bridge remembers between messages: the captains it has seen (names, needs-you lists),
 * the recent conversation, which captain spoke last, the last user message (for `/reroute`), and
 * escalated messages the bridge model may still route. In memory; rebuilt from the session's own
 * entries and from helmd on start.
 */

import type { DigestItem } from "../../protocol/model.ts";
import type { ConversationTurn } from "./classifier.ts";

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
}

/** Keep this many conversation turns for the classifier. */
const MAX_RECENT = 12;

export class BridgeState {
	readonly captains = new Map<string, KnownCaptain>();
	/**
	 * Needs-you item ids per captain as of the last event the bridge handled. Only events update
	 * it (not `captain.list`, which can already include a change whose event is still on its way),
	 * so a `digest.changed` is always compared with what the bridge last showed.
	 */
	readonly needsYouSeen = new Map<string, Set<string>>();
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
		this.ownMessageIds.add(record.messageId);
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
	markRouted(messageId: string, captainId: string): void {
		this.ownMessageIds.add(messageId);
		const escalation = this.escalations.get(messageId);
		if (escalation) escalation.routedTo = captainId;
		if (this.lastUserMessage?.messageId === messageId) this.lastUserMessage.routedTo = captainId;
		const turn = this.turnsById.get(messageId);
		if (turn) turn.to = captainId;
	}

	isOwnMessage(messageId: string): boolean {
		return this.ownMessageIds.has(messageId);
	}

	/** The newest escalated message the bridge model has not routed yet. */
	latestOpenEscalation(): UserMessageRecord | undefined {
		let latest: UserMessageRecord | undefined;
		for (const record of this.escalations.values()) if (record.routedTo === undefined) latest = record;
		return latest;
	}

	/** The newest escalated message, routed or not. */
	latestEscalation(): UserMessageRecord | undefined {
		let latest: UserMessageRecord | undefined;
		for (const record of this.escalations.values()) latest = record;
		return latest;
	}
}
