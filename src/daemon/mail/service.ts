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
 *
 * Handover requests ("Switch here" on a viewer): the viewer puts a `handover-request` file into the
 * agent's inbox; the holder answers with a `handover-ack` in the viewer's replies box, hands the
 * agent over to it (`handover.release`) as soon as the agent is idle, or answers `handover-refused`
 * when the release fails. The viewer looks at the lease on each poll while its request is open and
 * acquires (`handover.acquire`) once the release lands, or, asked to, takes the lease over once it
 * expires. A live lease is never taken.
 */

import { randomBytes } from "node:crypto";
import { ErrorCode, HelmError } from "../../protocol/errors.ts";
import type { AgentReplyEvent, HelmEventInput } from "../../protocol/events.ts";
import type { ImageInput } from "../../protocol/attachments.ts";
import type { HandoverAcquireResult } from "../../protocol/handover.ts";
import type { StateContext } from "../../state/git.ts";
import { readJson, writeJsonAtomic } from "../../store/fs.ts";
import type { Clock, ClockTimer } from "../clock.ts";
import type { Logger } from "../log.ts";
import type { LeaseService } from "../lease/service.ts";
import type { DriveServed } from "../transfer/gate.ts";
import { type Box, changeBox, fetchBox, type MailFile, readBox, remoteRef, remoteTips, validBoxName } from "./refs.ts";

/** Default poll interval: a forwarded message reaches its holder within a few seconds. */
export const DEFAULT_MAIL_POLL_MS = 4_000;
/** How long this machine keeps polling for replies after it forwarded a message. */
const AWAIT_REPLY_MS = 24 * 60 * 60_000;
/** How long ledger entries of delivered and removed mail are kept. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** The poll interval while this machine waits for a handover it asked for (the user is watching). */
const ASKING_POLL_MS = 1_000;
/** How long a handover request stays open (the holder honours it once the agent is idle). */
export const HANDOVER_REQUEST_TTL_MS = 15 * 60_000;
/** How long a Drive file request waits for the holder's answer. */
export const DRIVE_WAIT_MS = 60_000;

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

/** An inbox file asking the holder to hand the agent over to the machine that sent it. */
export interface HandoverRequest {
	version: 1;
	kind: "handover-request";
	id: string;
	agentId: string;
	from: string;
	at: string;
}

/** A replies file: the holder's answer to a handover request (`request`: its id). */
export interface HandoverNotice {
	version: 1;
	kind: "handover-ack" | "handover-refused";
	id: string;
	agentId: string;
	request: string;
	from: string;
	at: string;
	/** `handover-refused`: why, in plain words. */
	error?: string;
}

/**
 * An inbox file asking the holder for a file of the agent's Drive (`transfer.fetch`): the holder
 * imports it into its sidecar and answers with a `drive-file` in the asking machine's replies box.
 */
export interface DriveRequest {
	version: 1;
	kind: "drive-request";
	id: string;
	agentId: string;
	/** Relative to the agent's Drive. */
	path: string;
	/** The asking machine's sidecar node id: the holder serves it. */
	node?: string;
	from: string;
	at: string;
}

/** A replies file: the holder's answer to a Drive file request (`request`: its id). */
export interface DriveAnswer {
	version: 1;
	kind: "drive-file";
	id: string;
	agentId: string;
	request: string;
	from: string;
	at: string;
	served?: DriveServed;
	/** Why it could not be served, in plain words. */
	error?: string;
	/** `NotFound` and the like, so the asking side can say the same. */
	code?: number;
}

interface DriveWait {
	resolve: (answer: DriveAnswer) => void;
	reject: (error: Error) => void;
	timer: ClockTimer;
}

/** What the mail service needs of the handover plugin and the supervisor to serve requests. */
export interface HandoverActions {
	/** No turn of the agent's threads runs here. */
	idle(agentId: string): boolean;
	/** `handover.release` to `to`. */
	release(agentId: string, to: string): Promise<void>;
	/** `handover.acquire` here (`force`: take over an expired lease). */
	acquire(agentId: string, force: boolean): Promise<HandoverAcquireResult>;
}

type AskOutcome = { result: HandoverAcquireResult } | { error: Error };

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
	/** Handover requests this machine got for agents it holds, by agent id (the latest wins). */
	requests: Record<string, { from: string; at: string; id: string }>;
	/** Handover requests sent from here, by agent id: open until this machine acquires or it fails. */
	asked: Record<string, { to: string; at: string; id: string; answered?: string; takeOver?: boolean }>;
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
	/** Release and acquire for handover requests; undefined while the handover plugin is not loaded. */
	handover?: () => HandoverActions | undefined;
	/** Serve a Drive file another machine asked for; undefined without the transfer plugin. */
	serveDrive?: () => ((agentId: string, path: string, node: string | undefined) => Promise<DriveServed>) | undefined;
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
	/** Calls waiting on an open request of this machine, by agent id. */
	private readonly waiters = new Map<string, Array<(outcome: AskOutcome) => void>>();
	/** Agents being released (holder) or acquired (requester) for a request right now. */
	private readonly moving = new Set<string>();
	/** The faster poll while a request of this machine is open. */
	private askTimer: ClockTimer | undefined;
	/** Drive file requests of this machine waiting on the holder, by request id. */
	private readonly driveWaits = new Map<string, DriveWait>();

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

	// ---- handover requests: the requesting side ------------------------------------------

	/**
	 * Ask `holder` to hand `agentId` over to this machine and wait, at most `waitMs`, until this machine
	 * acquired it. An open request of this machine is reused (no second mail). After the wait the
	 * request stays open: the poll still acquires when the release lands. The timeout error says in
	 * plain words whether the holder answered (busy) or not (offline).
	 */
	async askHandover(
		agentId: string,
		holder: string,
		options: { waitMs: number; takeOver?: boolean },
	): Promise<HandoverAcquireResult> {
		if (!validBoxName(agentId) || !validBoxName(holder)) {
			throw new HelmError(ErrorCode.InvalidParams, `cannot ask ${holder} for ${agentId}: not a valid id`);
		}
		let waiter: ((outcome: AskOutcome) => void) | undefined;
		let timer: NodeJS.Timeout | undefined;
		const done = new Promise<HandoverAcquireResult>((resolve, reject) => {
			waiter = (outcome) => {
				clearTimeout(timer);
				if ("result" in outcome) resolve(outcome.result);
				else reject(outcome.error);
			};
		});
		const list = this.waiters.get(agentId) ?? [];
		list.push(waiter as (outcome: AskOutcome) => void);
		this.waiters.set(agentId, list);
		const drop = () => {
			const rest = (this.waiters.get(agentId) ?? []).filter((w) => w !== waiter);
			if (rest.length > 0) this.waiters.set(agentId, rest);
			else this.waiters.delete(agentId);
		};
		try {
			await this.sendRequest(agentId, holder, options.takeOver === true);
		} catch (error) {
			drop();
			throw error;
		}
		timer = setTimeout(() => {
			drop();
			waiter?.({ error: this.waitError(agentId, holder) });
		}, options.waitMs);
		this.poke();
		return done;
	}

	/** The open request of this machine for `agentId`, if any (for status and tests). */
	askedOf(agentId: string): { to: string; at: string; answered?: string; takeOver?: boolean } | undefined {
		const ask = this.ledger.asked[agentId];
		return ask ? { ...ask } : undefined;
	}

	private async sendRequest(agentId: string, holder: string, takeOver: boolean): Promise<void> {
		const open = this.ledger.asked[agentId];
		const now = this.options.clock.now();
		if (open && open.to === holder && now - Date.parse(open.at) < HANDOVER_REQUEST_TTL_MS) {
			if (takeOver && !open.takeOver) {
				open.takeOver = true;
				this.save();
			}
			return;
		}
		const id = `${ulid(now)}-${this.me}`;
		const at = this.iso();
		const body: HandoverRequest = { version: 1, kind: "handover-request", id, agentId, from: this.me, at };
		try {
			await changeBox(
				this.state,
				{ kind: "inbox", owner: agentId },
				{ add: [{ id, body: `${JSON.stringify(body, null, "\t")}\n` }] },
				`mail ${agentId}: handover request from ${this.me}`,
			);
		} catch (error) {
			throw new HelmError(
				ErrorCode.Unavailable,
				`could not ask ${holder} to hand ${agentId} over: the state remote is not reachable (${(error as Error).message})`,
				{ reason: "handover-request", agentId, holder },
			);
		}
		this.ledger.asked[agentId] = { to: holder, at, id, ...(takeOver ? { takeOver: true } : {}) };
		this.save();
		this.armAskTimer();
		this.log.info(`asked ${holder} to hand ${agentId} over (${id})`);
	}

	private waitError(agentId: string, holder: string): HelmError {
		const ask = this.ledger.asked[agentId];
		const answered = ask?.answered !== undefined;
		return new HelmError(
			ErrorCode.Unavailable,
			answered
				? `${holder} is busy with this agent and hands it over once the agent is idle`
				: `${holder} has not answered, so it may be offline`,
			{
				reason: "handover-wait",
				agentId,
				holder,
				answered,
				open: ask !== undefined,
				...(ask?.takeOver ? { takeOver: true } : {}),
			},
		);
	}

	/** End this machine's request for `agentId` and tell whoever waits on it. */
	private endAsk(agentId: string, outcome: AskOutcome): void {
		if (this.ledger.asked[agentId]) {
			delete this.ledger.asked[agentId];
			this.save();
		}
		this.disarmAskTimer();
		if ("error" in outcome) this.log.warn(`handover request for ${agentId} ended: ${outcome.error.message}`);
		const list = this.waiters.get(agentId) ?? [];
		this.waiters.delete(agentId);
		for (const w of list) w(outcome);
	}

	/** On each poll while a request is open: acquire once the holder released (or the lease expired, if asked to). */
	private async checkAsked(): Promise<void> {
		const ids = Object.keys(this.ledger.asked).filter((id) => !this.moving.has(id));
		const leases = this.options.leases();
		if (ids.length === 0 || !leases) return;
		const refreshed = await leases.refresh();
		if (refreshed.fetchError) return;
		const refuse = (agentId: string, message: string) =>
			this.endAsk(agentId, {
				error: new HelmError(ErrorCode.InvalidState, message, { reason: "handover-request", agentId }),
			});
		for (const agentId of ids) {
			const ask = this.ledger.asked[agentId];
			if (!ask) continue;
			const view = leases.view(agentId);
			const lease = view.lease;
			if (view.role === "holder") refuse(agentId, `${agentId} already runs on this machine`);
			else if (!lease || lease.released) {
				if (lease?.handoverTo && lease.handoverTo !== this.me)
					refuse(agentId, `${lease.holder} handed ${agentId} to ${lease.handoverTo} instead`);
				else this.acquireAsked(agentId, false);
			} else if (view.expired && ask.takeOver) this.acquireAsked(agentId, true);
			else if (lease.holder !== ask.to) refuse(agentId, `${agentId} moved to ${lease.holder} meanwhile`);
			else if (!ask.takeOver && this.options.clock.now() - Date.parse(ask.at) > HANDOVER_REQUEST_TTL_MS)
				refuse(agentId, `${ask.to} did not hand ${agentId} over in time`);
		}
	}

	/** Acquire outside the poll (the acquire syncs the state repo and may take a while). */
	private acquireAsked(agentId: string, force: boolean): void {
		const actions = this.options.handover?.();
		if (!actions) return;
		this.moving.add(agentId);
		this.log.info(
			`${agentId}: ${force ? "its lease expired, taking it over" : "released for this machine, acquiring"}`,
		);
		void actions
			.acquire(agentId, force)
			.then(
				(result) => this.endAsk(agentId, { result }),
				(error: Error) => this.endAsk(agentId, { error }),
			)
			.finally(() => {
				this.moving.delete(agentId);
				this.poke();
			});
	}

	// ---- Drive file requests (`transfer.fetch`) --------------------------------------------

	/**
	 * Ask `holder` for a file of `agentId`'s Drive: a `drive-request` in the agent's inbox, answered
	 * in this machine's replies box. Resolves with the answer (served or refused); rejects when the
	 * request cannot be written or nobody answers within `DRIVE_WAIT_MS`.
	 */
	async askDrive(agentId: string, holder: string, path: string, node: string | undefined): Promise<DriveAnswer> {
		if (!validBoxName(agentId)) throw new HelmError(ErrorCode.InvalidParams, `not an agent id: ${agentId}`);
		const id = `${ulid(this.options.clock.now())}-${this.me}`;
		const body: DriveRequest = {
			version: 1,
			kind: "drive-request",
			id,
			agentId,
			path,
			...(node ? { node } : {}),
			from: this.me,
			at: this.iso(),
		};
		const answer = new Promise<DriveAnswer>((resolve, reject) => {
			const timer = this.options.clock.setTimeout(() => {
				this.driveWaits.delete(id);
				this.disarmAskTimer();
				reject(
					new HelmError(ErrorCode.Unavailable, `${holder} did not answer, so it may be offline`, {
						reason: "drive-request",
						agentId,
						holder,
					}),
				);
			}, DRIVE_WAIT_MS);
			this.driveWaits.set(id, { resolve, reject, timer });
		});
		try {
			await changeBox(
				this.state,
				{ kind: "inbox", owner: agentId },
				{ add: [{ id, body: `${JSON.stringify(body, null, "\t")}\n` }] },
				`mail ${agentId}: drive request from ${this.me}`,
			);
		} catch (error) {
			this.endDriveWait(id);
			throw new HelmError(
				ErrorCode.Unavailable,
				`could not ask ${holder} for ${path}: the state remote is not reachable (${(error as Error).message})`,
				{ reason: "drive-request", agentId, holder },
			);
		}
		this.armAskTimer();
		this.poke();
		return answer;
	}

	private endDriveWait(id: string): DriveWait | undefined {
		const wait = this.driveWaits.get(id);
		if (!wait) return undefined;
		this.driveWaits.delete(id);
		wait.timer.clear();
		this.disarmAskTimer();
		return wait;
	}

	/** The holder's side: serve the file off the poll, then answer into the asking machine's replies box. */
	private serveDriveRequest(request: DriveRequest): void {
		const serve = this.options.serveDrive?.();
		const answer = (fields: Pick<DriveAnswer, "served" | "error" | "code">): void => {
			if (!validBoxName(request.from)) return;
			const id = `${ulid(this.options.clock.now())}-${this.me}`;
			const body: DriveAnswer = {
				version: 1,
				kind: "drive-file",
				id,
				agentId: request.agentId,
				request: request.id,
				from: this.me,
				at: this.iso(),
				...fields,
			};
			this.ledger.outbox.push({ to: request.from, file: { id, body: `${JSON.stringify(body, null, "\t")}\n` } });
			this.save();
			this.poke();
		};
		if (!serve) {
			answer({ error: `${this.me} cannot send files (no transfer plugin)`, code: ErrorCode.Unavailable });
			return;
		}
		void serve(request.agentId, request.path, request.node).then(
			(served) => {
				this.log.info(`serving ${request.agentId}:${request.path} to ${request.from} (${request.id})`);
				answer({ served });
			},
			(error: Error) => {
				this.log.info(`cannot serve ${request.agentId}:${request.path} to ${request.from}: ${error.message}`);
				answer({
					error: error.message,
					...(error instanceof HelmError ? { code: error.code } : { code: ErrorCode.Unavailable }),
				});
			},
		);
	}

	// ---- handover requests: the holder's side --------------------------------------------

	private notice(to: string, agentId: string, request: string, kind: HandoverNotice["kind"], error?: string): void {
		if (!validBoxName(to)) return;
		const id = `${ulid(this.options.clock.now())}-${this.me}`;
		const body: HandoverNotice = {
			version: 1,
			kind,
			id,
			agentId,
			request,
			from: this.me,
			at: this.iso(),
			...(error ? { error } : {}),
		};
		this.ledger.outbox.push({ to, file: { id, body: `${JSON.stringify(body, null, "\t")}\n` } });
		this.save();
	}

	/** On each poll: hand over the agents a machine asked for, each once it is idle. */
	private serveRequests(held: string[]): void {
		const now = this.options.clock.now();
		for (const [agentId, request] of Object.entries(this.ledger.requests)) {
			if (this.moving.has(agentId)) continue;
			if (!held.includes(agentId) || now - Date.parse(request.at) > HANDOVER_REQUEST_TTL_MS) {
				delete this.ledger.requests[agentId];
				this.save();
				continue;
			}
			const actions = this.options.handover?.();
			if (!actions || !this.options.runsHere(agentId) || !actions.idle(agentId)) continue;
			this.moving.add(agentId);
			this.log.info(`${agentId} is idle: handing it over to ${request.from}, who asked (${request.id})`);
			void actions
				.release(agentId, request.from)
				.catch((error: Error) => {
					this.log.warn(`handover of ${agentId} to ${request.from} failed: ${error.message}`);
					this.notice(request.from, agentId, request.id, "handover-refused", error.message);
				})
				.finally(() => {
					if (this.ledger.requests[agentId]?.id === request.id) delete this.ledger.requests[agentId];
					this.save();
					this.moving.delete(agentId);
					this.poke();
				});
		}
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
		if (Object.keys(this.ledger.asked).length > 0) this.armAskTimer();
	}

	private armAskTimer(): void {
		if (this.askTimer || this.stopped || this.pollMs <= ASKING_POLL_MS) return;
		this.askTimer = this.options.clock.setInterval(() => void this.tick(), ASKING_POLL_MS);
	}

	/** Back to the normal poll once no request of this machine is open. */
	private disarmAskTimer(): void {
		if (Object.keys(this.ledger.asked).length > 0 || this.driveWaits.size > 0) return;
		this.askTimer?.clear();
		this.askTimer = undefined;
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
		const asking = Object.keys(this.ledger.asked).length > 0;
		const awaiting = Object.keys(this.ledger.forwarded).length > 0 || asking || this.driveWaits.size > 0;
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
		this.serveRequests(held);
		if (asking) await this.checkAsked();
		// Answers to handover requests go out now, not on the next poll.
		await this.flushOutbox();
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
			// A Drive file request needs no delivery: served off the poll, whatever else waits.
			const drive = parseDriveRequest(file, agentId);
			if (drive) {
				mine[file.id] = { messageId: "", from: drive.from, at: this.iso() };
				done.push(file.id);
				this.save();
				if (drive.from !== this.me) this.serveDriveRequest(drive);
				continue;
			}
			// Checked before each message: a handover may start between two.
			if (blocked || !deliver || !this.options.runsHere(agentId)) {
				blocked = true;
				continue;
			}
			const request = parseRequest(file, agentId);
			if (request) {
				mine[file.id] = { messageId: "", from: request.from, at: this.iso() };
				done.push(file.id);
				if (request.from !== this.me) {
					this.ledger.requests[agentId] = { from: request.from, at: request.at, id: request.id };
					this.notice(request.from, agentId, request.id, "handover-ack");
					this.log.info(`${request.from} asks for ${agentId} (${file.id}): handing it over once it is idle`);
				}
				this.save();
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
			const driveAnswer = parseDriveAnswer(file);
			if (driveAnswer) {
				this.save();
				this.endDriveWait(driveAnswer.request)?.resolve(driveAnswer);
				continue;
			}
			const notice = parseNotice(file);
			if (notice) {
				this.save();
				const ask = this.ledger.asked[notice.agentId];
				if (!ask || ask.id !== notice.request) continue;
				if (notice.kind === "handover-ack") {
					ask.answered = notice.at;
					this.save();
					this.log.info(`${notice.from} took the request for ${notice.agentId}`);
				} else {
					const why = notice.error ?? "no reason given";
					this.endAsk(notice.agentId, {
						error: new HelmError(ErrorCode.InvalidState, `${notice.from} could not hand it over: ${why}`, {
							reason: "handover-request",
							agentId: notice.agentId,
							holder: notice.from,
						}),
					});
				}
				continue;
			}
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
		this.askTimer?.clear();
		this.askTimer = undefined;
		for (const [id, wait] of [...this.driveWaits]) {
			this.driveWaits.delete(id);
			wait.timer.clear();
			wait.reject(new HelmError(ErrorCode.Unavailable, "helmd is stopping"));
		}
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
			requests: raw?.requests ?? {},
			asked: raw?.asked ?? {},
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

function parseRequest(file: MailFile, agentId: string): HandoverRequest | undefined {
	try {
		const r = JSON.parse(file.body) as HandoverRequest;
		if (r.version !== 1 || r.kind !== "handover-request" || r.agentId !== agentId) return undefined;
		if (typeof r.from !== "string" || typeof r.at !== "string" || typeof r.id !== "string") return undefined;
		return r;
	} catch {
		return undefined;
	}
}

function parseNotice(file: MailFile): HandoverNotice | undefined {
	try {
		const n = JSON.parse(file.body) as HandoverNotice;
		if (n.version !== 1 || (n.kind !== "handover-ack" && n.kind !== "handover-refused")) return undefined;
		if (typeof n.agentId !== "string" || typeof n.request !== "string" || typeof n.from !== "string") return undefined;
		return n;
	} catch {
		return undefined;
	}
}

function parseDriveRequest(file: MailFile, agentId: string): DriveRequest | undefined {
	try {
		const r = JSON.parse(file.body) as DriveRequest;
		if (r.version !== 1 || r.kind !== "drive-request" || r.agentId !== agentId) return undefined;
		if (typeof r.from !== "string" || typeof r.id !== "string" || typeof r.path !== "string") return undefined;
		if (r.node !== undefined && typeof r.node !== "string") return undefined;
		return r;
	} catch {
		return undefined;
	}
}

function parseDriveAnswer(file: MailFile): DriveAnswer | undefined {
	try {
		const a = JSON.parse(file.body) as DriveAnswer;
		if (a.version !== 1 || a.kind !== "drive-file" || typeof a.request !== "string") return undefined;
		if (a.served !== undefined && (typeof a.served.hash !== "string" || typeof a.served.nodeId !== "string"))
			return undefined;
		return a;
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
