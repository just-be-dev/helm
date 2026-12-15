/**
 * Messages for agents another machine runs (portable agents: "Forwarded messages" in DESIGN.md).
 *
 * A viewer does not refuse a message for an agent another machine holds: it forwards it into the
 * agent's inbox branch (`refs.ts`), and the holder's helmd takes it from there and delivers it the
 * normal way. The holder relays the agent's replies to those messages into the sending machine's
 * replies branch, and the sender publishes them as its own `agent.reply` events, so Orchestrator
 * there shows the message answered.
 *
 * Transport: polling. While this machine holds agents, waits on replies, or has removals to finish,
 * it asks the state remote for the mailbox tips (`git ls-remote`, one round trip) every `pollMs`, and
 * fetches only a box whose tip moved. No listener, port or credentials beyond the state remote's.
 *
 * Exactly once: the ledger (`run/mail.json`, never synced) records each mail id delivered here before
 * the file is removed from the inbox; a delivered id still in the inbox (removal failed, helmd
 * restarted) is only removed. On a handover the ledger entries of the agent travel in
 * `handover.json`, so the next holder skips what this one delivered. Processing is serialized.
 */

import { randomBytes } from "node:crypto";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { AgentReplyEvent, HelmEventInput } from "../../protocol/events.ts";
import type { ImageInput } from "../../protocol/attachments.ts";
import type { StateContext } from "../../state/git.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { Clock, ClockTimer } from "../clock.ts";
import type { Logger } from "../log.ts";
import type { LeaseService } from "../lease/service.ts";
import { type Box, changeBox, fetchBox, type MailFile, readBox, remoteRef, remoteTips, validBoxName } from "./refs.ts";

/** Default poll interval: a forwarded message reaches its holder within a few seconds. */
export const DEFAULT_MAIL_POLL_MS = 4_000;
/** How long this machine keeps polling for replies after it forwarded a message. */
const AWAIT_REPLY_MS = 24 * 60 * 60_000;
/** How long ledger entries of delivered and removed mail are kept. */
const KEEP_MS = 7 * 24 * 60 * 60_000;

/** An inbox file: what a local `sendToAgent` would deliver, plus where it came from. */
export interface ForwardedMessage {
	version: 1;
	/** The mail id (file name): a ULID and the sending machine, so names sort by time. */
	id: string;
	agentId: string;
	/** The sending machine. */
	from: string;
	at: string;
	text: string;
	mode: "queue" | "steer" | "interrupt";
	fromUser: boolean;
	messageId: string;
	shownText?: string;
	hold?: boolean;
	/** Images inline (the receiving machine may not have the sender's attachments). */
	images?: ImageInput[];
}

/** A replies file: an event of the holder for the machine that sent the message. */
export interface RelayedEvent {
	version: 1;
	id: string;
	from: string;
	at: string;
	event: Omit<AgentReplyEvent, "seq">;
}

/** A mail id this machine delivered, and where it came from (for the replies). */
export interface DeliveredEntry {
	messageId: string;
	from: string;
	at: string;
	/** The inbox file is gone (removed by this machine or found gone). */
	removed?: boolean;
}

interface Ledger {
	/** By agent id, then mail id. */
	delivered: Record<string, Record<string, DeliveredEntry>>;
	/** Replies files published here, by mail id (the time). */
	relayed: Record<string, string>;
	/** Messages forwarded from here, by message id: keeps the replies poll on. */
	forwarded: Record<string, { agentId: string; to: string; at: string }>;
	/** Relayed events not pushed yet (offline): retried on each tick. */
	outbox: Array<{ to: string; file: MailFile }>;
}

export interface MailServiceOptions {
	state: StateContext;
	/** `run/mail.json`. */
	ledgerPath: string;
	clock: Clock;
	log: Logger;
	pollMs?: number;
	leases: () => LeaseService | undefined;
	/** May this machine deliver to `agentId` now (holds it, not handing it over)? */
	runsHere: (agentId: string) => boolean;
	/** Deliver a forwarded message here, as a local send would (the supervisor's `sendToAgent`). */
	deliver: () => ((message: ForwardedMessage) => Promise<void>) | undefined;
	publish: (event: HelmEventInput) => void;
}

export class MailService {
	readonly pollMs: number;
	private readonly state: StateContext;
	private readonly options: MailServiceOptions;
	private readonly log: Logger;
	private ledger: Ledger;
	private timer: ClockTimer | undefined;
	private chain: Promise<unknown> = Promise.resolve();
	private ticking = false;
	private again = false;
	/** Box tips as of the last complete processing, by remote ref. */
	private readonly seen = new Map<string, string>();
	private stopped = false;

	constructor(options: MailServiceOptions) {
		this.options = options;
		this.state = options.state;
		this.log = options.log;
		this.pollMs = options.pollMs ?? DEFAULT_MAIL_POLL_MS;
		this.ledger = this.load();
	}

	private get me(): string {
		return this.state.machine.id;
	}

	// ---- sending side --------------------------------------------------------------------

	/**
	 * Where a message for `agentId` goes when this machine does not run it: the holder, or the
	 * machine it was handed over to. Undefined when it cannot be forwarded (no state remote, or a
	 * free agent nobody was handed it): the caller then refuses as before.
	 */
	forwardTarget(agentId: string, handingOver: boolean): string | undefined {
		const leases = this.options.leases();
		if (!leases || leases.getMode() !== "shared" || !validBoxName(agentId)) return undefined;
		const view = leases.view(agentId);
		if (handingOver) return "its next machine";
		if (view.role === "viewer" && view.lease) return view.lease.holder;
		if (view.lease?.released && view.lease.handoverTo) return view.lease.handoverTo;
		return undefined;
	}

	/** Put a message into the agent's inbox on the state remote. Throws `Unavailable` when the remote cannot be reached. */
	async forward(message: Omit<ForwardedMessage, "version" | "id" | "from" | "at">, to: string): Promise<string> {
		const id = `${ulid(this.options.clock.now())}-${this.me}`;
		const at = this.iso();
		const body: ForwardedMessage = { version: 1, id, from: this.me, at, ...message };
		try {
			await changeBox(
				this.state,
				{ kind: "inbox", owner: message.agentId },
				{ add: [{ id, body: `${JSON.stringify(body, null, "\t")}\n` }] },
				`mail ${message.agentId}: message ${message.messageId} from ${this.me}`,
			);
		} catch (error) {
			throw new HelmError(
				ErrorCode.Unavailable,
				`agent ${message.agentId} runs on machine ${to}, and the message could not be forwarded there: ${(error as Error).message}`,
				{ reason: "forward", agentId: message.agentId, holder: to },
			);
		}
		this.ledger.forwarded[message.messageId] = { agentId: message.agentId, to, at };
		this.save();
		this.log.info(`forwarded ${message.messageId} for ${message.agentId} to ${to} (${id})`);
		this.poke();
		return id;
	}

	// ---- holder side ---------------------------------------------------------------------

	/** An event of this helmd: relay an agent's reply to forwarded messages to the machines that sent them. */
	onEvent(event: { type: string }): void {
		if (event.type !== "agent.reply") return;
		const reply = event as AgentReplyEvent;
		const delivered = this.ledger.delivered[reply.agentId];
		if (!delivered) return;
		const ids = new Set<string>([...(reply.inReplyToAll ?? [])]);
		if (reply.inReplyTo) ids.add(reply.inReplyTo);
		if (reply.question) ids.add(reply.question.messageId);
		const origins = new Set<string>();
		for (const entry of Object.values(delivered)) {
			if (ids.has(entry.messageId) && entry.from !== this.me) origins.add(entry.from);
		}
		if (origins.size === 0) return;
		const { seq: _seq, ...rest } = reply;
		for (const to of origins) {
			const id = `${ulid(this.options.clock.now())}-${this.me}`;
			const body: RelayedEvent = { version: 1, id, from: this.me, at: this.iso(), event: rest };
			this.ledger.outbox.push({ to, file: { id, body: `${JSON.stringify(body, null, "\t")}\n` } });
		}
		this.save();
		this.poke();
	}

	/** The ledger entries of an agent, for `handover.json` (after the delivery in flight, if any). */
	async handoverEntries(agentId: string): Promise<Record<string, DeliveredEntry>> {
		await this.chain;
		return { ...(this.ledger.delivered[agentId] ?? {}) };
	}

	/** Take the entries the previous holder handed over: what it delivered is not delivered again here. */
	adoptEntries(agentId: string, entries: Record<string, DeliveredEntry> | undefined): void {
		if (!entries || Object.keys(entries).length === 0) return;
		const mine = this.mineOf(agentId);
		for (const [id, entry] of Object.entries(entries)) mine[id] ??= { ...entry };
		this.save();
		this.seen.delete(remoteRef({ kind: "inbox", owner: agentId }));
	}

	// ---- the poll ------------------------------------------------------------------------

	start(): void {
		if (this.timer || this.stopped) return;
		this.timer = this.options.clock.setInterval(() => void this.tick(), this.pollMs);
	}

	/** Look now (a forward, a relay, an acquire), without waiting for the timer. */
	poke(): void {
		if (this.stopped) return;
		void this.tick();
	}

	/** One poll; a second call while one runs makes it run once more after. */
	async tick(): Promise<void> {
		if (this.ticking) {
			this.again = true;
			return this.chain.then(() => undefined);
		}
		this.ticking = true;
		const run = (async () => {
			try {
				do {
					this.again = false;
					await this.pollOnce();
				} while (this.again && !this.stopped);
			} catch (error) {
				this.log.warn(`mail poll failed: ${(error as Error).message}`);
			} finally {
				this.ticking = false;
			}
		})();
		this.chain = run;
		return run;
	}

	private async pollOnce(): Promise<void> {
		const leases = this.options.leases();
		if (!leases || leases.getMode() !== "shared") return;
		this.prune();
		await this.flushOutbox();
		const held = leases.heldAgents().filter(validBoxName);
		const unfinished = Object.entries(this.ledger.delivered)
			.filter(([, entries]) => Object.values(entries).some((e) => !e.removed))
			.map(([agentId]) => agentId);
		const awaiting = Object.keys(this.ledger.forwarded).length > 0;
		if (held.length === 0 && unfinished.length === 0 && !awaiting) return;
		const repliesRef = remoteRef({ kind: "replies", owner: this.me });
		const patterns = [repliesRef];
		if (held.length > 0 || unfinished.length > 0) patterns.push("refs/heads/inbox/*");
		const tips = await remoteTips(this.state, patterns);
		for (const agentId of new Set([...held, ...unfinished])) {
			const ref = remoteRef({ kind: "inbox", owner: agentId });
			const tip = tips.get(ref);
			const pending = unfinished.includes(agentId);
			if (!tip) {
				if (pending) this.markAllRemoved(agentId);
				continue;
			}
			if (tip === this.seen.get(ref) && !pending) continue;
			await this.processInbox(agentId);
		}
		const replyTip = tips.get(repliesRef);
		if (replyTip && replyTip !== this.seen.get(repliesRef)) await this.processReplies();
	}

	private async processInbox(agentId: string): Promise<void> {
		const box: Box = { kind: "inbox", owner: agentId };
		const tip = await fetchBox(this.state, box);
		const files = await readBox(this.state, box, tip);
		const mine = this.mineOf(agentId);
		const present = new Set(files.map((f) => f.id));
		for (const [id, entry] of Object.entries(mine)) if (!present.has(id)) entry.removed = true;
		const done: string[] = [];
		const deliver = this.options.deliver();
		let blocked = false;
		for (const file of files) {
			if (mine[file.id]) {
				done.push(file.id);
				continue;
			}
			// Checked before each message: a handover may start between two.
			if (blocked || !deliver || !this.options.runsHere(agentId)) {
				blocked = true;
				continue;
			}
			const message = parseForwarded(file, agentId);
			if (!message) {
				this.log.warn(`inbox of ${agentId}: dropping ${file.id}, not a forwarded message`);
				mine[file.id] = { messageId: "", from: "", at: this.iso() };
				done.push(file.id);
				continue;
			}
			try {
				await deliver(message);
			} catch (error) {
				if (!(error instanceof HelmError) || !DROP_ON.has(error.code)) {
					// helmd stopping, a transient failure: try again on the next poll, in order.
					this.log.warn(`inbox of ${agentId}: could not deliver ${file.id} yet: ${(error as Error).message}`);
					blocked = true;
					continue;
				}
				this.log.warn(`inbox of ${agentId}: dropping ${file.id} (${message.messageId}): ${error.message}`);
			}
			mine[file.id] = { messageId: message.messageId, from: message.from, at: this.iso() };
			this.save();
			done.push(file.id);
			this.log.info(`delivered ${message.messageId} from ${message.from} to ${agentId} (${file.id})`);
		}
		this.save();
		let newTip = tip;
		if (done.length > 0) {
			newTip = await changeBox(this.state, box, { remove: done }, `mail ${agentId}: taken on ${this.me}`);
			for (const id of done) {
				const entry = mine[id];
				if (entry) entry.removed = true;
			}
			this.save();
		}
		// The removal may have landed on a newer tip (a message pushed meanwhile): look again then.
		const arrived =
			newTip && newTip !== tip ? (await readBox(this.state, box, newTip)).some((f) => !mine[f.id]) : false;
		if (newTip && !blocked && !arrived) this.seen.set(remoteRef(box), newTip);
		else this.seen.delete(remoteRef(box));
		if (arrived && !blocked) this.again = true;
	}

	private async processReplies(): Promise<void> {
		const box: Box = { kind: "replies", owner: this.me };
		const tip = await fetchBox(this.state, box);
		const files = await readBox(this.state, box, tip);
		const done: string[] = [];
		for (const file of files) {
			done.push(file.id);
			if (this.ledger.relayed[file.id]) continue;
			this.ledger.relayed[file.id] = this.iso();
			const relayed = parseRelayed(file);
			if (!relayed) {
				this.log.warn(`replies: dropping ${file.id}, not a relayed event`);
				continue;
			}
			const event = relayed.event;
			const answered = [...(event.inReplyToAll ?? []), ...(event.inReplyTo ? [event.inReplyTo] : [])];
			if (event.question?.status !== "open") for (const id of answered) delete this.ledger.forwarded[id];
			this.save();
			this.options.publish(event as HelmEventInput);
			this.log.info(`reply of ${event.agentId} from ${relayed.from} (${file.id})`);
		}
		this.save();
		let newTip = tip;
		if (done.length > 0) newTip = await changeBox(this.state, box, { remove: done }, `mail ${this.me}: replies read`);
		const arrived =
			newTip && newTip !== tip
				? (await readBox(this.state, box, newTip)).some((f) => !this.ledger.relayed[f.id])
				: false;
		if (newTip && !arrived) this.seen.set(remoteRef(box), newTip);
		else this.seen.delete(remoteRef(box));
		if (arrived) this.again = true;
	}

	private async flushOutbox(): Promise<void> {
		while (this.ledger.outbox.length > 0) {
			const next = this.ledger.outbox[0] as { to: string; file: MailFile };
			if (!validBoxName(next.to)) {
				this.ledger.outbox.shift();
				continue;
			}
			await changeBox(
				this.state,
				{ kind: "replies", owner: next.to },
				{ add: [next.file] },
				`mail ${next.to}: reply from ${this.me}`,
			);
			this.ledger.outbox.shift();
			this.save();
		}
	}

	private markAllRemoved(agentId: string): void {
		for (const entry of Object.values(this.mineOf(agentId))) entry.removed = true;
		this.save();
	}

	stop(): Promise<void> {
		this.stopped = true;
		this.timer?.clear();
		this.timer = undefined;
		let timer: NodeJS.Timeout | undefined;
		const cap = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, 5_000);
			timer.unref();
		});
		return Promise.race([this.chain.then(() => undefined), cap]).finally(() => clearTimeout(timer));
	}

	// ---- the ledger ----------------------------------------------------------------------

	private mineOf(agentId: string): Record<string, DeliveredEntry> {
		this.ledger.delivered[agentId] ??= {};
		return this.ledger.delivered[agentId];
	}

	private prune(): void {
		const now = this.options.clock.now();
		const old = (at: string, ms: number): boolean => now - Date.parse(at) > ms;
		for (const [agentId, entries] of Object.entries(this.ledger.delivered)) {
			for (const [id, e] of Object.entries(entries)) if (e.removed && old(e.at, KEEP_MS)) delete entries[id];
			if (Object.keys(entries).length === 0) delete this.ledger.delivered[agentId];
		}
		for (const [id, at] of Object.entries(this.ledger.relayed)) if (old(at, KEEP_MS)) delete this.ledger.relayed[id];
		for (const [id, f] of Object.entries(this.ledger.forwarded))
			if (old(f.at, AWAIT_REPLY_MS)) delete this.ledger.forwarded[id];
	}

	private load(): Ledger {
		let raw: Partial<Ledger> | undefined;
		try {
			raw = readJson<Partial<Ledger>>(this.options.ledgerPath);
		} catch (error) {
			this.log.warn(`mail ledger unreadable, starting empty: ${(error as Error).message}`);
		}
		return {
			delivered: raw?.delivered ?? {},
			relayed: raw?.relayed ?? {},
			forwarded: raw?.forwarded ?? {},
			outbox: raw?.outbox ?? [],
		};
	}

	private save(): void {
		writeJsonAtomic(this.options.ledgerPath, this.ledger);
	}

	private iso(): string {
		return new Date(this.options.clock.now()).toISOString();
	}
}

/** Delivery errors that will not go away by retrying: the message is dropped (logged). */
const DROP_ON = new Set<number>([
	ErrorCode.InvalidState,
	ErrorCode.NotFound,
	ErrorCode.InvalidParams,
	ErrorCode.LimitReached,
]);

function parseForwarded(file: MailFile, agentId: string): ForwardedMessage | undefined {
	try {
		const m = JSON.parse(file.body) as ForwardedMessage;
		if (m.version !== 1 || m.agentId !== agentId || typeof m.text !== "string" || typeof m.messageId !== "string")
			return undefined;
		if (typeof m.from !== "string" || !["queue", "steer", "interrupt"].includes(m.mode)) return undefined;
		return m;
	} catch {
		return undefined;
	}
}

function parseRelayed(file: MailFile): RelayedEvent | undefined {
	try {
		const r = JSON.parse(file.body) as RelayedEvent;
		if (r.version !== 1 || r.event?.type !== "agent.reply" || typeof r.event.agentId !== "string") return undefined;
		return r;
	} catch {
		return undefined;
	}
}

// ---- ULIDs ---------------------------------------------------------------------------------

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = -1;
let counter = 0;

/** A ULID-like id: 10 characters of time, a per-millisecond counter, randomness; sorts by time, then order. */
export function ulid(now: number): string {
	if (now > lastTime) {
		lastTime = now;
		counter = 0;
	} else counter++;
	let time = "";
	let t = lastTime;
	for (let i = 0; i < 10; i++) {
		time = B32[t % 32] + time;
		t = Math.floor(t / 32);
	}
	let seq = "";
	let c = counter;
	for (let i = 0; i < 4; i++) {
		seq = B32[c % 32] + seq;
		c = Math.floor(c / 32);
	}
	const random = [...randomBytes(8)].map((b) => B32[b % 32]).join("");
	return `${time}${seq}${random}`;
}
