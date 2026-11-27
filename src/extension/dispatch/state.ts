/**
 * What Dispatch remembers between messages: the captains it has seen (names, needs-you lists),
 * the recent conversation, which captain spoke last, the last user message (for `/reroute`), and
 * escalated messages the Dispatch model may still route. In memory; rebuilt from the session's own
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
	/** Split messages: where each part went (by `index`, 1-based), for `/reroute <n>`. */
	parts?: UserMessagePart[];
}

/** One part of a split user message (src/protocol/split.ts). */
export interface UserMessagePart {
	index: number;
	count: number;
	captainId: string;
	/** The part's own words (preamble and segment). */
	text: string;
	/** The segment alone (the routing line's excerpt). */
	segment: string;
	/** The whole message. */
	message: string;
}

/** Which captains of a split message have replied, for "1 of 2 replied". */
interface SplitProgress {
	count: number;
	/** Captain id → part index. */
	parts: Map<string, number>;
	replied: Set<string>;
}

/** Keep this many conversation turns for the classifier. */
const MAX_RECENT = 12;

/** What Dispatch knows about a crew thread, for its lifecycle notices. */
export interface KnownCrew {
	name?: string;
	/** When its current run started (ms), from the `thread.state` event that set it running. */
	runningSince?: number;
	/** Cost and reply of its last settled run (`thread.reply`, which comes before the state change). */
	lastCostUsd?: number;
	lastReply?: string;
}

export class DispatchState {
	readonly captains = new Map<string, KnownCaptain>();
	/** Crew threads seen in events since Dispatch started (names, run start, last run). */
	readonly crew = new Map<string, KnownCrew>();
	/**
	 * Needs-you items per captain (id → text) as of the last event Dispatch handled. Only events
	 * update it (not `captain.list`, which can already include a change whose event is still on its
	 * way), so a `digest.changed` is always compared with what Dispatch last showed.
	 */
	readonly needsYouSeen = new Map<string, Map<string, string>>();
	/**
	 * `messageId`s of needs-you answers Dispatch knows about (shown, or already there when it
	 * started), so an answer appears once however many digest changes carry it.
	 */
	readonly answersSeen = new Set<string>();
	/** Captains that added (or reworded) a needs-you item since their last reply: that reply asked something. */
	readonly askedSinceReply = new Set<string>();
	readonly recent: ConversationTurn[] = [];
	lastSpeaker: { captainId: string; at: number; text: string; asked?: boolean } | undefined;
	lastUserMessage: UserMessageRecord | undefined;
	/** Phase of the pending helmd restart as of the last `daemon.restart` event (one notice per phase). */
	restartPhase: string | undefined;
	/** Escalated messages by id, newest last. `routedTo` is set once the Dispatch model routed it. */
	readonly escalations = new Map<string, UserMessageRecord>();
	/** Seq of the newest event Dispatch has handled. */
	cursor = 0;
	/** User message ids this Dispatch sent itself (so `captain.message` echoes are not counted twice). */
	private readonly ownMessageIds = new Set<string>();
	/** The conversation turn of each recent user message, to fill in `to` once it is routed. */
	private readonly turnsById = new Map<string, ConversationTurn>();
	/** `messageId→captainId` pairs whose routed item is in the thread, so a resend never shows it twice. */
	private readonly routedShown = new Set<string>();
	/** Split messages by id: their parts' captains and who replied. */
	private readonly splits = new Map<string, SplitProgress>();
	/** Split messages whose text is already in the thread (the first part's item shows it). */
	private readonly splitMessageShown = new Set<string>();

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

	/** Record a user message Dispatch routed or escalated. */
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
		for (const [captainId, index] of progress.parts) if (index === part.index) progress.parts.delete(captainId);
		progress.parts.set(part.captainId, part.index);
	}

	/**
	 * A captain replied to a message: when it was a split message, which part that captain had and
	 * how many of its captains have replied so far.
	 */
	noteSplitReply(messageId: string, captainId: string): { index: number; count: number; replied: number } | undefined {
		const progress = this.splits.get(messageId);
		const index = progress?.parts.get(captainId);
		if (!progress || index === undefined) return undefined;
		progress.replied.add(captainId);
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
	 * Mark a message id as Dispatch's own before it is sent: helmd publishes `captain.message`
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

	/** Escalated messages the Dispatch model has not routed yet, oldest first. */
	openEscalations(): UserMessageRecord[] {
		return [...this.escalations.values()].filter((r) => r.routedTo === undefined);
	}

	/** The newest escalated message the Dispatch model has not routed yet. */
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
