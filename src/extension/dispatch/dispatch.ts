/**
 * Orchestrator runtime: the routing actions the input handler, the tools, and the commands share
 * (read agents, classify, send to an agent, log, escalate), plus the event stream with
 * catch-up. One instance per Pi extension runtime (a session replacement or `/reload` builds a
 * new one).
 */

import { randomUUID } from "node:crypto";
import type {
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	InputEventResult,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { splitMessageIdMarker } from "../../protocol/message-id.ts";
import { type ReplyMarker, splitReplyMarker } from "../../protocol/reply-to.ts";
import { type BrowserContextParts, joinBrowserContext, splitBrowserContext } from "../../browser/context-block.ts";
import type { HelmClient, Subscription } from "../../client/index.ts";
import { cachedCloudflareToken } from "../../daemon/settings/cloudflare-oauth.ts";
import { piAuthPath } from "../../daemon/settings/pi-auth.ts";
import type { ImageInput, ImageRef } from "../../protocol/attachments.ts";
import { autoAgentName, autoAgentParams, autoAgentPurpose } from "../../protocol/auto-agent.ts";
import { DEFAULT_CONFIG, type HelmConfig } from "../../protocol/config.ts";
import { isHostedDispatch } from "../../protocol/env.ts";
import { ErrorCode, isHelmError } from "../../protocol/errors.ts";
import type { HelmEvent } from "../../protocol/events.ts";
import { sameString, upgradeV1 } from "../../protocol/legacy.ts";
import type { AgentCreateResult, AgentInfo, AgentSendResult } from "../../protocol/methods.ts";
import {
	type Agent,
	type DeliveryMode,
	ROUTE_HELM,
	ROUTE_UNCLEAR,
	type RoutingDecisionRecord,
	type RoutingStep,
	type RoutingSuggestionRecord,
} from "../../protocol/model.ts";
import { frameSplitPart } from "../../protocol/split.ts";
import { agentThreadId } from "../../store/store.ts";
import type { HelmExtension } from "../context.ts";
import {
	HELM_MESSAGE,
	type HelmNeedsYouDetails,
	type HelmHandoffDetails,
	type HelmNoticeDetails,
	type HelmReplyDetails,
	type HelmRoutedDetails,
	UI_KEYS,
} from "../shared/messages.ts";
import {
	type ClassifierAgent,
	type CorrectionExample,
	NoClassifier,
	PiRegistryClassifier,
	type RouteClassifier,
	type RouteInput,
} from "./classifier.ts";
import { ThreadEmitter } from "./emit.ts";
import { type Display, interpretEvent, summarizeCatchUp } from "./events.ts";
import { type AttachedImage, collectImages, toPiImages } from "./images.ts";
import { DispatchOffline, HELD_MESSAGE_TYPE, NETWORK_RETRY_NOTE, NETWORK_RETRY_TYPE } from "./offline.ts";
import { chooseProfile, type NewAgentSketch, type ProfilePick } from "./profile-choice.ts";
import { ROUTE_HINT, type RouteHintDetails, routeHintContent, routeHintDetails } from "./prompt.ts";
import { DispatchReloader } from "./reload.ts";
import { RestartStatus } from "./restart.ts";
import {
	decideRoute,
	type EscalationReason,
	matchAgents,
	needsClassifier,
	parseAddress,
	type RouteAgent,
	type RouteDecision,
	type RouteScores,
} from "./router.ts";
import { type MentionSplit, partText } from "./split.ts";
import { DispatchState, type UserMessagePart, type UserMessageRecord } from "./state.ts";

/** Custom entry holding the last event seq Orchestrator has handled. */
export const CURSOR_ENTRY = "helm-dispatch-cursor";
/** The cursor entry's type before Orchestrator was renamed; sessions written then still hold it. */
export const LEGACY_CURSOR_ENTRY = "helm-bridge-cursor";

export interface DispatchOptions {
	/** Build the classifier for a session. Default: `PiRegistryClassifier` over `ctx.modelRegistry`. */
	createClassifier?: (ctx: ExtensionContext, config: HelmConfig) => RouteClassifier;
	/** Clock (epoch ms). */
	now?: () => number;
	/** How long a routed message waits for helmd before it escalates instead. Default 5 s. */
	connectTimeoutMs?: number;
	/** How long the catch-up waits for replayed events. Default 3 s. */
	catchUpTimeoutMs?: number;
	/** Minimum interval between cursor entries for events that showed nothing. Default 15 s. */
	cursorSaveIntervalMs?: number;
}

export interface SendRequest {
	agentId: string;
	text: string;
	mode: DeliveryMode;
	messageId: string;
	step: RoutingStep;
	scores?: RouteScores;
	probability?: number;
	reroutedFrom?: string;
	note?: string;
	/** Step "escalation": the Orchestrator model sends other text than the user typed. */
	reworded?: boolean;
	/** `/reroute` moves a message already in the thread (shown as a routing line with a quote). */
	rerouted?: boolean;
	/** Images that go with the text (DESIGN.md "Images"). */
	images?: AttachedImage[];
	/** One part of a split message: `text` is then the framed part (src/protocol/split.ts). */
	split?: SplitSend;
	/** Step "router": the sticky fallback chose the agent, not the model. */
	guessed?: boolean;
	/** A reply to a feed card: the reference block the agent reads before `text`, and the card. */
	reply?: ReplyMarker;
}

/** What a send of one part of a split message carries besides the framed text. */
export interface SplitSend {
	index: number;
	count: number;
	/** The part's own words (preamble and segment): the routing record's text. */
	part: string;
	/** The segment alone: the routing line's excerpt. */
	segment: string;
	/** The whole message. */
	message: string;
}

/** One part to send with `sendSplit`: to an agent, or to an agent created by that name. */
export interface SplitPartRequest {
	target: { agentId: string } | { ref: string };
	/** Preamble and segment: what this agent is asked to do. */
	part: string;
	/** The segment alone (for the routing line). */
	segment: string;
	mode: DeliveryMode;
}

export interface SplitOutcome {
	sent: Array<{ index: number; agentId: string; name: string; outcome?: SendOutcome }>;
	failed: Array<{ index: number; name: string; error: string }>;
}

/** What `sendToAgent` reports: helmd's result, plus how a repeat or a refused delivery went. */
export interface SendOutcome extends AgentSendResult {
	/**
	 * helmd already had this message id and did not deliver it again (`AgentSendResult.duplicate`,
	 * from the WP7 protocol additions). A success: the message reached the agent once.
	 */
	duplicate?: boolean;
	/** helmd kept the message after Pi refused it (`PiError`); it goes with the agent's next run. */
	kept?: string;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function toRouteAgent(info: AgentInfo): RouteAgent {
	const c: RouteAgent = {
		id: info.agent.id,
		name: info.agent.name,
		purpose: info.agent.purpose,
		needsYou: info.digest.needsYou.map((i) => i.text),
	};
	if (info.agent.alias) c.alias = info.agent.alias;
	if (info.agent.formerAliases?.length) c.formerAliases = info.agent.formerAliases;
	if (info.digest.headline) c.headline = info.digest.headline;
	return c;
}

/** What the session's own entries say about where Orchestrator left off. */
export interface RestoredSession {
	/** Highest event seq the session recorded (cursor entries and shown items), if any. */
	cursor: number | undefined;
	/** User messages Orchestrator routed or escalated, oldest first (`routedTo` once routed). */
	userMessages: Array<{
		messageId: string;
		text: string;
		at: number;
		routedTo?: string;
		agentName?: string;
		mode?: DeliveryMode;
		/** Split messages: where each part is now (the newest item per part). */
		parts?: Array<{ index: number; count: number; agentId: string; agentName: string; segment: string }>;
	}>;
	/** Agent replies shown in the thread, with the time they were shown. */
	replies: Array<HelmReplyDetails & { at: number }>;
	/**
	 * Escalated messages the Orchestrator model never answered: no assistant message follows the hint
	 * (Orchestrator quit or was killed before its turn ended) and nothing routed them. They reached
	 * no agent, although the user's message is in the thread; Orchestrator says so on start.
	 */
	unhandled: Array<{ messageId: string; text: string }>;
}

/** Read Orchestrator's own items from the current branch. Pure. */
export function restoreFromEntries(entries: readonly SessionEntry[]): RestoredSession {
	const restored: RestoredSession = { cursor: undefined, userMessages: [], replies: [], unhandled: [] };
	/** Escalations whose model turn has not been seen yet (an assistant message or a notice settles them). */
	const openHints = new Map<string, string>();
	const byId = new Map<string, RestoredSession["userMessages"][number]>();
	const userMessage = (messageId: string, text: string, at: number): RestoredSession["userMessages"][number] => {
		let record = byId.get(messageId);
		if (!record) {
			record = { messageId, text, at };
			byId.set(messageId, record);
			restored.userMessages.push(record);
		}
		return record;
	};
	const seen = (seq: unknown): void => {
		if (typeof seq === "number" && Number.isFinite(seq)) restored.cursor = Math.max(restored.cursor ?? 0, seq);
	};
	const replySeqs = new Set<number>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") openHints.clear();
		if (entry.type !== "custom" && entry.type !== "custom_message") continue;
		// Orchestrator is the only writer of these custom types, and it always writes them with the
		// matching details shape from ../shared/messages.ts or prompt.ts (`data`/`details` are
		// `unknown`). Items shown while the Orchestrator model streamed are entries (`data`), with a hidden
		// message copy (`details`) for the model's context: both are read, once.
		// Entries written before the agents rename carry the old keys (`captainId`…).
		const raw: unknown = upgradeV1(entry.type === "custom" ? entry.data : entry.details, sameString);
		if (entry.type === "custom" && (entry.customType === CURSOR_ENTRY || entry.customType === LEGACY_CURSOR_ENTRY)) {
			seen((raw as { seq?: unknown } | undefined)?.seq);
			continue;
		}
		if (!raw || typeof raw !== "object") continue;
		const parsed = Date.parse(entry.timestamp);
		const at = Number.isFinite(parsed) ? parsed : 0;
		if (entry.customType === HELM_MESSAGE.routed) {
			const routed = raw as HelmRoutedDetails;
			const record = userMessage(routed.messageId, routed.split?.message ?? routed.text, at);
			record.routedTo = routed.agentId;
			record.agentName = routed.agentName;
			if (routed.delivery) record.mode = routed.delivery;
			if (routed.split) {
				record.parts ??= [];
				const part = {
					index: routed.split.index,
					count: routed.split.count,
					agentId: routed.agentId,
					agentName: routed.agentName,
					segment: routed.text,
				};
				const i = record.parts.findIndex((p) => p.index === part.index);
				if (i >= 0) record.parts[i] = part;
				else record.parts.push(part);
			}
		} else if (entry.customType === HELM_MESSAGE.reply) {
			const reply = raw as HelmReplyDetails;
			seen(reply.seq);
			if (replySeqs.has(reply.seq)) continue;
			replySeqs.add(reply.seq);
			restored.replies.push({ ...reply, at });
		} else if (entry.customType === HELM_MESSAGE.needsYou) {
			seen((raw as HelmNeedsYouDetails).seq);
		} else if (entry.customType === HELM_MESSAGE.handoff) {
			seen((raw as HelmHandoffDetails).seq);
		} else if (entry.customType === HELM_MESSAGE.notice) {
			const notice = raw as HelmNoticeDetails;
			seen(notice.seq);
			if (notice.unhandledMessageId) openHints.delete(notice.unhandledMessageId);
		} else if (entry.type === "custom_message" && entry.customType === ROUTE_HINT) {
			const hint = raw as RouteHintDetails;
			userMessage(hint.messageId, hint.text, at);
			openHints.set(hint.messageId, hint.text);
		}
	}
	for (const [messageId, text] of openHints) {
		if (!byId.get(messageId)?.routedTo) restored.unhandled.push({ messageId, text });
	}
	return restored;
}

export class Dispatch {
	readonly pi: ExtensionAPI;
	readonly helm: HelmExtension;
	readonly state = new DispatchState();
	readonly emitter: ThreadEmitter;
	private readonly options: DispatchOptions;
	private config: HelmConfig = DEFAULT_CONFIG;
	private classifierInstance: RouteClassifier | undefined;
	/** The Cloudflare OAuth login (`helm cloudflare login`) for Workers AI; kept across classifier rebuilds. */
	private readonly cloudflareOAuth = cachedCloudflareToken(piAuthPath(process.env));
	private ctx: ExtensionContext | undefined;
	private queue: Promise<unknown> = Promise.resolve();
	/** Orchestrator's own last reply ended with a question; the next unaddressed message answers it. */
	private pendingQuestion: { text: string; at: number } | undefined;
	private subscription: Subscription | undefined;
	private readonly aborter = new AbortController();
	private savedCursor = 0;
	/** A cursor save waits for the Orchestrator model's run to settle (see `saveCursor`). */
	private cursorDeferred = false;
	private cursorTimer: NodeJS.Timeout | undefined;
	private lastCursorSave = 0;
	private stopped = false;
	/** Live reload: `/reload` when helmd says the extension code changed (reload.ts). */
	readonly reloader: DispatchReloader;
	/** The footer line on a pending helmd restart (restart.ts). */
	readonly restartStatus: RestartStatus;
	/** Waiting for the network after the Orchestrator model's run failed on it (offline.ts). */
	readonly offline: DispatchOffline;
	/** The Orchestrator that helmd hosts for the Helm app (the app shows live-reload notices itself). */
	readonly hosted: boolean;
	/** Resolves when the event stream is running (or failed to start). For tests. */
	eventsReady: Promise<void> = Promise.resolve();

	constructor(pi: ExtensionAPI, helm: HelmExtension, options: DispatchOptions = {}) {
		this.pi = pi;
		this.helm = helm;
		this.options = options;
		this.hosted = isHostedDispatch();
		this.emitter = new ThreadEmitter(pi, { hostShowsEntries: this.hosted });
		this.reloader = new DispatchReloader(pi, { ctx: () => this.ctx, hosted: this.hosted });
		this.restartStatus = new RestartStatus({ ctx: () => this.ctx, now: () => this.now() });
		this.offline = new DispatchOffline({
			report: async (error) => {
				try {
					const client = await this.client();
					return (await client.request("network.report", { error })).network;
				} catch {
					return undefined; // helmd not answering (or an older one): the monitor-less backoff
				}
			},
			resume: () =>
				this.pi.sendMessage(
					{ customType: NETWORK_RETRY_TYPE, content: NETWORK_RETRY_NOTE, display: false },
					{ triggerTurn: true },
				),
			store: (m) =>
				this.pi.sendMessage(
					{
						customType: HELD_MESSAGE_TYPE,
						content: m.images?.length ? [{ type: "text", text: m.text }, ...m.images] : m.text,
						display: true,
					},
					{ triggerTurn: false },
				),
			status: (text) => this.setStatus(text),
			idle: () => this.ctx?.isIdle() ?? true,
			now: () => this.now(),
		});
	}

	now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** Remember the newest context (its UI is where notices go; `isIdle` says whether the model streams). */
	bind(ctx: ExtensionContext): void {
		this.ctx = ctx;
		this.emitter.bind(ctx);
	}

	/** The Orchestrator model's run settled: Pi has appended every message it held; save a deferred cursor. */
	/** `agent_end`: remember whether the Orchestrator model's last words were a question to the user. */
	onAgentEnd(messages: readonly unknown[]): void {
		this.offline.onRunEnd(messages);
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i] as { role?: unknown; content?: unknown } | undefined;
			if (m?.role !== "assistant") continue;
			const text = assistantText(m.content);
			if (!text) continue;
			this.pendingQuestion = endsWithQuestion(text) ? { text: text.slice(-300), at: this.now() } : undefined;
			return;
		}
	}

	/** An explicitly addressed message (`/to`) ends any open question. */
	clearPendingQuestion(): void {
		this.pendingQuestion = undefined;
	}

	onSettled(ctx: ExtensionContext): void {
		this.bind(ctx);
		this.offline.onSettled();
		this.reloader.tryReload();
		if (!this.cursorDeferred || this.stopped) return;
		this.cursorDeferred = false;
		this.saveCursor(true);
	}

	setStatus(text: string | undefined): void {
		try {
			if (this.ctx?.hasUI) this.ctx.ui.setStatus(UI_KEYS.routerStatus, text);
		} catch {
			// stale context
		}
	}

	helmConfig(): HelmConfig {
		return this.config;
	}

	// ------------------------------------------------------------------ helmd access

	client(): Promise<HelmClient> {
		return withTimeout(this.helm.client(), this.options.connectTimeoutMs ?? 5000, "connecting to helmd");
	}

	async refreshConfig(): Promise<HelmConfig> {
		try {
			const client = await this.client();
			this.config = (await client.request("config.get", {})).config;
		} catch {
			// keep the defaults (or the last config read)
		}
		return this.config;
	}

	classifier(ctx?: ExtensionContext): RouteClassifier {
		if (this.classifierInstance) return this.classifierInstance;
		const context = ctx ?? this.ctx;
		if (this.options.createClassifier && context) {
			this.classifierInstance = this.options.createClassifier(context, this.config);
		} else if (context) {
			this.classifierInstance = new PiRegistryClassifier({
				registry: context.modelRegistry,
				candidates: this.config.router.classifiers,
				timeoutMs: this.config.router.timeoutMs,
				cloudflareOAuth: this.cloudflareOAuth,
			});
		} else {
			return new NoClassifier();
		}
		return this.classifierInstance;
	}

	/**
	 * The profile fields of a new agent's `agent.create` (`profile-choice.ts`): `explicit` if
	 * given, else the classifier's pick among described profiles, else the default.
	 */
	async chooseProfile(agent: NewAgentSketch, explicit?: string): Promise<ProfilePick> {
		const client = await this.client();
		return chooseProfile(client, this.classifier(), agent, explicit, this.config.router.timeoutMs + 2000);
	}

	/** Drop the classifier so the next message builds it again from the current config. */
	resetClassifier(): void {
		this.classifierInstance = undefined;
	}

	/** Active agents, also refreshing the state's names and needs-you lists. */
	async listAgents(includeArchived = false): Promise<AgentInfo[]> {
		const client = await this.client();
		const { agents } = await client.request("agent.list", { includeArchived });
		for (const info of agents) {
			const known = {
				id: info.agent.id,
				name: info.agent.name,
				needsYou: info.digest.needsYou,
				archived: info.agent.state === "archived",
			};
			this.state.upsertAgent(info.agent.alias ? { ...known, alias: info.agent.alias } : known);
		}
		return agents;
	}

	/** Resolve an agent reference (alias, id, start or word of the name) for tools and commands. */
	async resolveAgent(
		ref: string,
		options: { includeArchived?: boolean } = {},
	): Promise<{ ok: true; agent: AgentInfo } | { ok: false; error: string; ambiguous: boolean }> {
		const infos = await this.listAgents(options.includeArchived === true);
		const clean = ref.trim().replace(/^@/u, "");
		const matches = matchAgents(
			clean,
			infos.map((i) => toRouteAgent(i)),
		);
		if (matches.length === 1) {
			const agent = infos.find((i) => i.agent.id === matches[0]!.id)!;
			return { ok: true, agent };
		}
		if (matches.length > 1)
			return { ok: false, ambiguous: true, error: `"${ref}" matches ${matches.map((m) => m.id).join(", ")}` };
		const names = infos.map((i) => i.agent.id).join(", ");
		return {
			ok: false,
			ambiguous: false,
			error: `no agent "${ref}"${names ? ` (agents: ${names})` : " (there are no agents yet)"}`,
		};
	}

	/**
	 * The user sent a message to an agent that does not exist: create it (`agent.create`, named
	 * after the reference, placeholder purpose, see `src/protocol/auto-agent.ts`) with the message
	 * as its first message, shown and logged like any routed message. Without `message`, only the
	 * setup note goes (`/reroute` sends the message itself). Throws, creating nothing, when the
	 * reference matches any agent, archived ones included (unarchive it instead), or holds no name;
	 * helmd's own checks (a taken alias, an invalid name) also throw.
	 */
	async createAgentFor(
		ref: string,
		message?: Omit<SendRequest, "agentId">,
		/** The user chose "Create agent" over the partial matches: only an exact id, alias or name still refuses. */
		chosen = false,
	): Promise<Agent> {
		const name = autoAgentName(ref);
		if (!name) throw new Error(`"${ref}" is not an agent name`);
		const all = await this.listAgents(true);
		const existing = matchAgents(
			name,
			all.map((i) => toRouteAgent(i)),
		);
		const exact = existing.filter((m) => [m.id, m.alias, m.name].some((n) => n?.toLowerCase() === name.toLowerCase()));
		if (chosen ? exact.length > 0 : existing.length > 0) {
			const archived = existing.every((m) => all.find((i) => i.agent.id === m.id)?.agent.state === "archived");
			const ids = existing.map((m) => m.id).join(", ");
			throw new Error(
				archived
					? `"${name}" is archived (${ids}); unarchive it with /agent unarchive ${existing[0]!.id}`
					: `"${name}" matches ${ids}`,
			);
		}
		const params = autoAgentParams(
			name,
			message
				? {
						text: message.text,
						messageId: message.messageId,
						...(message.images?.length ? { images: message.images.map((i) => i.input) } : {}),
					}
				: undefined,
		);
		// A part of a split message: the purpose quotes the part, not the framing around it.
		if (message?.split) params.purpose = autoAgentPurpose(name, message.split.part);
		const client = await this.client();
		Object.assign(
			params,
			await this.chooseProfile({
				name,
				purpose: params.purpose,
				firstMessage: message?.split?.part ?? params.firstMessage,
			}),
		);
		// helmd publishes the first message's agent.message before it answers: it must count as ours.
		if (params.firstMessage) this.state.markOwn(message!.messageId);
		const created: AgentCreateResult = await client.request("agent.create", params);
		const { agent } = created;
		this.state.upsertAgent({
			id: agent.id,
			name: agent.name,
			needsYou: [],
			...(agent.alias ? { alias: agent.alias } : {}),
		});
		if (message && params.firstMessage) {
			const req: SendRequest = { ...message, agentId: agent.id };
			req.note = `${message.note ? `${message.note}; ` : ""}created agent ${agent.id} for it`;
			const routed: { agentId: string; messageId: string; images?: ImageRef[] } = {
				agentId: agent.id,
				messageId: created.messageId ?? message.messageId,
			};
			if (created.images?.length) routed.images = created.images;
			this.recordRouted(req, routed);
			this.setStatus(`→ ${agent.name} · created`);
		}
		this.emitter.notice({
			level: "info",
			text: `There was no agent "${name}", so Helm created ${agent.name} (id ${agent.id}). Say what it owns and Orchestrator sets its purpose; until then the router knows it by name and your first message.${agent.profile ? ` It uses the ${agent.profile} profile (${agent.profileChoice?.reason ?? "chosen"}); /agent set ${agent.id} --profile <id> changes it.` : ""}`,
			agentId: agent.id,
		});
		return agent;
	}

	logDecision(record: Omit<RoutingDecisionRecord, "kind" | "time">): void {
		void this.client()
			.then((client) => client.request("routing.log", { record }))
			.catch(() => undefined);
	}

	/**
	 * Send a user message to an agent, then show it in the thread (once per message and agent),
	 * record it, and log the decision. Throws when `agent.send` fails (nothing is shown or logged
	 * as routed then), except for `PiError`: helmd kept the message and delivers it with the
	 * agent's next run, so it counts as sent (shown, plus a warning notice).
	 *
	 * The id is reused on every attempt for the same user message, and helmd delivers a repeated
	 * (agentId, messageId) only once (`duplicate`), so resending after a timeout is safe.
	 */
	async sendToAgent(req: SendRequest): Promise<SendOutcome> {
		const client = await this.client();
		const params: {
			agentId: string;
			text: string;
			mode: DeliveryMode;
			fromUser: boolean;
			messageId: string;
			route: { step: RoutingStep; classifier?: string; probability?: number };
			images?: ImageInput[];
		} = {
			agentId: req.agentId,
			text: req.reply ? `${req.reply.context}\n\n${req.text}` : req.text,
			mode: req.mode,
			fromUser: true,
			messageId: req.messageId,
			route: { step: req.step },
		};
		if (req.scores) params.route.classifier = req.scores.label;
		if (req.probability !== undefined) params.route.probability = req.probability;
		if (req.images?.length) params.images = req.images.map((i) => i.input);
		// helmd publishes agent.message before it answers: the echo must already count as ours.
		this.state.markOwn(req.messageId);
		let result: SendOutcome;
		try {
			const sent: AgentSendResult & { duplicate?: boolean } = await client.request("agent.send", params);
			result = {
				agentId: sent.agentId,
				threadId: sent.threadId,
				messageId: sent.messageId,
				delivery: sent.delivery,
			};
			if (sent.duplicate === true) result.duplicate = true;
			if (sent.images?.length) result.images = sent.images;
		} catch (error) {
			if (!isHelmError(error, ErrorCode.PiError)) throw error;
			result = {
				agentId: req.agentId,
				threadId: agentThreadId(req.agentId),
				messageId: req.messageId,
				delivery: "waiting",
				kept: errorText(error),
			};
		}

		this.recordRouted(req, result);
		if (result.kept) {
			const name = this.state.agentName(result.agentId);
			this.emitter.notice({
				level: "warning",
				text: `${name} did not take your message right away (${result.kept}). helmd keeps it and delivers it with ${name}'s next run.`,
				agentId: result.agentId,
			});
		}

		const name = this.state.agentName(result.agentId);
		const conf =
			req.probability !== undefined ? ` (${req.scores?.label ?? "classifier"} ${req.probability.toFixed(2)})` : "";
		const how = result.kept ? "kept for its next run" : result.duplicate ? "already delivered" : result.delivery;
		this.setStatus(`→ ${name}${conf} · ${how}`);
		return result;
	}

	/**
	 * A user message reached an agent (by `agent.send`, or as a new agent's first message):
	 * show the routed item once per message and agent, remember where it went, and log the
	 * decision.
	 */
	recordRouted(req: SendRequest, result: { agentId: string; messageId: string; images?: ImageRef[] }): void {
		// helmd's references when it answered with them; the same ids computed here otherwise.
		const images = result.images?.length ? result.images : (req.images ?? []).map((i) => i.ref);
		const split = req.split;
		const details: HelmRoutedDetails = {
			messageId: result.messageId,
			text: split ? split.segment : req.text,
			agentId: result.agentId,
			agentName: this.state.agentName(result.agentId),
			step: req.step,
			delivery: req.mode,
		};
		if (req.step === "classifier" && req.scores) details.classifier = req.scores.label;
		if (req.step === "classifier" && req.probability !== undefined) details.confidence = req.probability;
		if (req.step === "escalation" && req.reworded) details.reworded = true;
		if (req.guessed) details.guessed = true;
		if (req.reply) {
			const { context: _context, ...card } = req.reply;
			details.replyTo = card;
		}
		if (req.rerouted) details.rerouted = true;
		if (req.reroutedFrom) details.reroutedFrom = this.state.agentName(req.reroutedFrom);
		if (images.length > 0) details.images = images;
		// The parts of a split message share the id; each part is its own item (and record).
		const shownKey = split ? `${result.agentId}#${split.index}` : result.agentId;
		const firstTime = this.state.noteRoutedShown(result.messageId, shownKey);
		if (split) {
			details.split = { index: split.index, count: split.count };
			// The first item of a message the router split shows the message (an escalated one is
			// already in the thread, and a reroute moves a part that was shown).
			if (firstTime && req.step !== "escalation" && !req.rerouted && this.state.noteSplitMessageShown(req.messageId))
				details.split.message = split.message;
		}
		if (firstTime) this.emitter.routed(details);

		if (this.state.lastUserMessage?.messageId === req.messageId || this.state.escalations.has(req.messageId)) {
			this.state.markRouted(req.messageId, result.agentId, req.mode);
		} else {
			this.state.recordUserMessage({
				messageId: req.messageId,
				text: split ? split.message : req.text,
				at: this.now(),
				routedTo: result.agentId,
				step: req.step,
				mode: req.mode,
				...(req.images?.length ? { images: req.images } : {}),
			});
		}
		if (split) {
			this.state.setPart(req.messageId, {
				index: split.index,
				count: split.count,
				agentId: result.agentId,
				text: split.part,
				segment: split.segment,
				message: split.message,
			});
		}

		if (!firstTime) return; // a repeat (helmd's `duplicate`): logged the first time
		const record: Omit<RoutingDecisionRecord, "kind" | "time"> = {
			messageId: req.messageId,
			text: split ? split.part : req.text,
			step: req.step,
			target: result.agentId,
			mode: req.mode,
		};
		if (split) {
			record.part = split.index;
			record.parts = split.count;
			record.message = split.message;
		}
		if (req.scores) {
			record.scores = req.scores.probabilities;
			record.classifier = { label: req.scores.label };
			if (req.scores.model) record.classifier.model = req.scores.model;
			if (req.scores.latencyMs !== undefined) record.classifier.latencyMs = req.scores.latencyMs;
		}
		if (req.note) record.note = req.note;
		if (req.guessed) record.guessed = true;
		if (images.length > 0) record.images = images;
		this.logDecision(record);
	}

	/**
	 * Send each part of a split message to its agent (creating the agents named by `ref`), framed
	 * with the whole message and the other agents' names (src/protocol/split.ts). All parts share
	 * `messageId`; each is shown as its own routing line and logged as its own record. A part that
	 * fails does not stop the others: the outcome lists what went and what did not.
	 */
	async sendSplit(
		parts: readonly SplitPartRequest[],
		common: { messageId: string; step: RoutingStep; message: string; note?: string; images?: AttachedImage[] },
	): Promise<SplitOutcome> {
		const names = parts.map((p) =>
			"agentId" in p.target ? this.state.agentName(p.target.agentId) : (autoAgentName(p.target.ref) ?? p.target.ref),
		);
		const outcome: SplitOutcome = { sent: [], failed: [] };
		for (const [i, p] of parts.entries()) {
			const index = i + 1;
			const others = names.filter((n, j) => j !== i && n !== names[i]);
			const split: SplitSend = {
				index,
				count: parts.length,
				part: p.part,
				segment: p.segment,
				message: common.message,
			};
			const req: Omit<SendRequest, "agentId"> = {
				text: frameSplitPart({ part: p.part, message: common.message, others }),
				mode: p.mode,
				messageId: common.messageId,
				step: common.step,
				split,
			};
			if (common.note) req.note = common.note;
			if (common.images?.length) req.images = common.images;
			try {
				if ("agentId" in p.target) {
					const sent = await this.sendToAgent({ ...req, agentId: p.target.agentId });
					outcome.sent.push({
						index,
						agentId: sent.agentId,
						name: this.state.agentName(sent.agentId),
						outcome: sent,
					});
				} else {
					const agent = await this.createAgentFor(p.target.ref, req);
					outcome.sent.push({ index, agentId: agent.id, name: agent.name });
				}
			} catch (error) {
				outcome.failed.push({ index, name: names[i]!, error: errorText(error) });
			}
		}
		if (outcome.sent.length > 0) this.setStatus(`→ ${outcome.sent.map((s) => s.name).join(", ")} · split`);
		return outcome;
	}

	/**
	 * Send a message the user wrote outside the editor (the `/helm` dashboard) the way `/to` does:
	 * one routed item in the thread, a `routing.log` decision (step "command"), and it becomes the
	 * message `/reroute` moves. The ui module reaches this through `../shared/router-link.ts`.
	 */
	sendUserMessage(
		ctx: ExtensionContext,
		req: { agentId: string; text: string; mode?: DeliveryMode; note?: string },
	): Promise<SendOutcome> {
		this.bind(ctx);
		const send: SendRequest = {
			agentId: req.agentId,
			text: req.text,
			mode: req.mode ?? "queue",
			messageId: `m-${randomUUID()}`,
			step: "command",
		};
		if (req.note) send.note = req.note;
		return this.sendToAgent(send);
	}

	// ------------------------------------------------------------------ the input handler

	/** Handle one typed message. Serialized: messages are routed in the order they were typed. */
	handleInput(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
		const run = this.queue.then(() =>
			this.route(event, ctx).catch((error: unknown): InputEventResult => {
				// Fail toward asking: an unexpected error must not lose the message.
				this.emitter.notify(`Helm router error: ${errorText(error)}; asking the Orchestrator model.`, "warning");
				return { action: "continue" };
			}),
		);
		this.queue = run;
		return run;
	}

	private async route(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
		this.bind(ctx);
		// An id the client chose (`dispatch.send`'s `messageId`), else a fresh one.
		const own = splitMessageIdMarker(event.text);
		const messageId = own?.messageId ?? `m-${randomUUID()}`;
		// Images as content (RPC, the Helm app) and image files named in the text (pasted or dragged
		// in the terminal): they go wherever the message goes. A typed path stays in the text.
		const attached = collectImages(own?.body ?? event.text, event.images, {
			cwd: ctx.cwd,
			limits: this.config.attachments,
			attachmentsDir: this.helm.paths.attachments,
		});
		const images = attached.images;
		const hasImages = images.length > 0;
		// A message that is only images (and maybe an address) has no words to route by.
		const wordless = attached.fromPaths.length > 0 && !parseAddress(attached.words, []).body;
		let text = attached.text;
		// Pasted images alone leave no text, not just their markers.
		if (wordless && text.replace(/\[image: [^\]\n]*\]/gu, "").trim() === attached.words) text = attached.words;
		// A message from the browser extension: the router reads what the user typed, the classifier
		// gets the page and its matched agent as a hint, and the block goes along wherever it is sent.
		// A reply to a feed card (the app's Reply): helmd put the card in a marker line.
		const replied = splitReplyMarker(text);
		if (replied) text = replied.body;
		const browser = splitBrowserContext(text);
		if (browser) text = browser.body;
		const input: RouteInputMessage = { text, images, fromPaths: attached.fromPaths, wordless };
		if (browser) input.browser = browser;
		// Any message uses up the open question: it answers it, or it is addressed elsewhere.
		const asked = this.pendingQuestion;
		this.pendingQuestion = undefined;
		let agents: RouteAgent[];
		try {
			agents = (await this.listAgents()).map((i) => toRouteAgent(i));
		} catch (error) {
			return this.escalate(
				{
					action: "escalate",
					reason: "helm-unavailable",
					text: input.text.trim(),
					note: `helmd unavailable: ${errorText(error)}`,
				},
				messageId,
				[],
				event,
				input,
			);
		}

		if (replied) {
			const done = await this.routeReply(replied.marker, messageId, agents, input, hasImages);
			if (done) return done;
		}

		let scores: RouteScores | "unavailable" | undefined;
		let classifierError: string | undefined;
		let classifierLabel: string | undefined;
		const routerMode = this.config.router.mode;
		const nameless = !input.wordless && needsClassifier(input.text, agents);
		const openQuestion = asked !== undefined && this.now() - asked.at <= PENDING_QUESTION_MS;
		// `router.mode` "direct": helmd's one-call router decides what the rules leave (a reply to
		// Orchestrator's own open question still goes to the Orchestrator model). It falls back to the
		// classifier path below when helmd cannot answer at all.
		if (nameless && routerMode === "direct" && !openQuestion) {
			const done = await this.routeDirect(ctx, messageId, agents, event, input, "direct");
			if (done) return done;
		}
		// "hybrid": the one-call router sends what it is sure of; the rest goes to the Orchestrator
		// agent, as does a reply to Orchestrator's open question (below, with no classifier call).
		if (nameless && routerMode === "hybrid" && !openQuestion) {
			const done = await this.routeDirect(ctx, messageId, agents, event, input, "hybrid");
			if (done) return done;
		}
		// "shadow": ask it too, without waiting; helmd logs its answer for `helm routing report`.
		if (nameless && routerMode === "shadow") this.shadowSuggest(messageId, input.text, hasImages);
		if (nameless && routerMode !== "hybrid") {
			this.setStatus("routing…");
			const classifier = this.classifier(ctx);
			const routeInput = await this.buildRouteInput(input.text, agents, browser);
			const signal = AbortSignal.any([this.aborter.signal]);
			const result = await classifier.classify(routeInput, signal).catch((error: unknown) => {
				classifierError = errorText(error);
				return undefined;
			});
			classifierLabel = classifier.label;
			if (result) scores = result;
			else {
				scores = "unavailable";
				classifierError ??= classifier.lastError;
			}
		}

		let decision: RouteDecision = decideRoute({
			text: input.text,
			agents,
			scores,
			config: this.config.router,
			hasImages,
			wordless: input.wordless,
			pendingQuestion: openQuestion,
		});
		if (browser) decision = withBrowserContext(decision, browser, agents);

		let chosenCreate = false;
		// More than one agent fits the address: let the user pick, when someone can.
		if (decision.action === "escalate" && decision.reason === "ambiguous-address" && ctx.hasUI && decision.text) {
			const pick = await this.pickAgent(ctx, decision.candidates ?? [], {
				text: decision.text,
				...(decision.ref && autoAgentName(decision.ref) ? { createRef: autoAgentName(decision.ref) as string } : {}),
			});
			if (pick === "cancelled") {
				ctx.ui.setEditorText(event.text);
				this.setStatus("not sent");
				return { action: "handled" };
			}
			if (typeof pick === "object") {
				chosenCreate = true;
				// The user chose "Create agent": the same path an unknown address takes.
				decision = {
					action: "create",
					step: "address",
					ref: pick.create,
					text: decision.text,
					mode: decision.mode ?? "queue",
				};
			} else if (pick)
				decision = {
					action: "route",
					step: "address",
					agentId: pick,
					text: decision.text,
					mode: decision.mode ?? "queue",
				};
		}

		if (decision.action === "split") {
			return this.routeSplit(decision, messageId, agents, event, input);
		}

		if (decision.action === "reject") {
			// Give the text back so the user can finish it ("@board" alone sends nothing).
			if (ctx.hasUI) ctx.ui.setEditorText(event.text);
			this.emitter.notify(`Not sent: ${decision.note}.`, "warning");
			this.setStatus(`not sent: ${decision.note}`);
			return { action: "handled" };
		}

		if (decision.action === "create") {
			try {
				await this.createAgentFor(
					decision.ref,
					{
						text: decision.text,
						mode: decision.mode,
						messageId,
						step: decision.step,
						...(hasImages ? { images } : {}),
					},
					chosenCreate,
				);
				return { action: "handled" };
			} catch (error) {
				const failed: Extract<RouteDecision, { action: "escalate" }> = {
					action: "escalate",
					reason: "unknown-agent",
					text: decision.text,
					mode: decision.mode,
					note: `no agent named "${decision.ref}", and creating one failed: ${errorText(error)}`,
				};
				return this.escalate(failed, messageId, agents, event, input, classifierError);
			}
		}

		if (decision.action === "route") {
			try {
				const req: SendRequest = {
					agentId: decision.agentId,
					text: decision.text,
					mode: decision.mode,
					messageId,
					step: decision.step,
				};
				if (hasImages) req.images = images;
				if (decision.scores) req.scores = decision.scores;
				if (decision.probability !== undefined) req.probability = decision.probability;
				await this.sendToAgent(req);
				return { action: "handled" };
			} catch (error) {
				const failed: Extract<RouteDecision, { action: "escalate" }> = {
					action: "escalate",
					reason: "send-failed",
					text: decision.text,
					mode: decision.mode,
					candidates: [decision.agentId],
					note: `sending to ${decision.agentId} failed: ${errorText(error)}${isTimeout(error) ? " (delivery unknown; helm_route reuses the message id and helmd delivers a repeat only once, so routing it again is safe)" : ""}`,
				};
				if (decision.scores) failed.scores = decision.scores;
				this.emitter.notice({
					level: "warning",
					text: `Could not send to ${this.state.agentName(decision.agentId)} (${errorText(error)}); asking the Orchestrator model instead.`,
					agentId: decision.agentId,
				});
				return this.escalate(failed, messageId, agents, event, input, classifierError);
			}
		}

		const error = scores === "unavailable" && classifierError ? `${classifierLabel}: ${classifierError}` : undefined;
		return this.escalate(decision, messageId, agents, event, input, error);
	}

	/**
	 * A reply to a feed card goes straight to the card's agent, with no classifier call, unless the
	 * user addressed another agent (or the card's agent is gone): then it routes as usual.
	 */
	private async routeReply(
		marker: ReplyMarker,
		messageId: string,
		agents: RouteAgent[],
		input: RouteInputMessage,
		hasImages: boolean,
	): Promise<InputEventResult | undefined> {
		if (!agents.some((a) => a.id === marker.agentId)) return undefined;
		const address = parseAddress(input.text, agents);
		if (address.kind !== "none" && !(address.kind === "match" && address.agent.id === marker.agentId)) return undefined;
		const text = address.body || input.text.trim();
		if (!text && !hasImages) return undefined;
		const req: SendRequest = {
			agentId: marker.agentId,
			text,
			mode: address.mode ?? "queue",
			messageId,
			step: "address",
			reply: marker,
		};
		if (hasImages) req.images = input.images;
		try {
			await this.sendToAgent(req);
			return { action: "handled" };
		} catch {
			return undefined; // the usual path tells the user and asks the Orchestrator model
		}
	}

	/** Ask helmd's router about a message and forget about it (shadow mode: the answer is only logged). */
	private shadowSuggest(messageId: string, text: string, hasImages: boolean): void {
		void this.client()
			.then((client) =>
				client.request("routing.suggest", { messageId, text, mode: "shadow", ...(hasImages ? { hasImages } : {}) }),
			)
			.catch(() => undefined);
	}

	/**
	 * `router.mode` "direct": route by helmd's one model call. An agent (the model's, or the sticky
	 * one marked `guessed`) is sent to; `helm` (create an agent, or none exist) goes to the Orchestrator
	 * model; `unclear` with nobody to fall back on asks the user, else the Orchestrator model.
	 * Undefined: helmd could not answer at all, route as before.
	 *
	 * "hybrid": only an agent the model named is sent to (helmd never guesses in this mode).
	 * `unclear`, `helm` (a request for Orchestrator itself: managing agents, questions about Helm or
	 * all agents), a failed call or a timeout go to the Orchestrator agent; the user is never asked to
	 * pick, and the classifier is not called. Never undefined.
	 */
	private async routeDirect(
		ctx: ExtensionContext,
		messageId: string,
		agents: readonly RouteAgent[],
		event: InputEvent,
		input: RouteInputMessage,
		routerMode: "direct" | "hybrid",
	): Promise<InputEventResult | undefined> {
		const hybrid = routerMode === "hybrid";
		const parsed = parseAddress(input.text, agents);
		const text = input.browser ? joinBrowserContext(parsed.body, input.browser.block) : parsed.body;
		// helmd's router reads the typed text and the page's URL and matched agents, not the whole block.
		const suggestText = input.browser ? browserSummary(parsed.body, input.browser) : text;
		const mode = parsed.mode ?? "queue";
		const hasImages = input.images.length > 0;
		this.setStatus("routing…");
		let suggestion: RoutingSuggestionRecord;
		try {
			const client = await this.client();
			const timeoutMs = this.config.router.suggestTimeoutMs + 5000;
			suggestion = (
				await withTimeout(
					client.request("routing.suggest", {
						messageId,
						text: suggestText,
						mode: routerMode,
						...(hasImages ? { hasImages } : {}),
					}),
					timeoutMs,
					"routing.suggest",
				)
			).record;
		} catch (error) {
			if (!hybrid) return undefined;
			const note = `router unavailable: ${errorText(error)}`;
			return this.escalate(
				{ action: "escalate", reason: "router-unavailable", text, mode, note },
				messageId,
				agents,
				event,
				input,
			);
		}
		const why = suggestion.error ? `router failed: ${suggestion.error}` : suggestion.why;
		let note = `router ${suggestion.model} ${suggestion.latencyMs} ms${why ? `: ${why}` : ""}`;
		let target = suggestion.target;
		let guessed = suggestion.guessed === true;
		// helmd does not guess in "hybrid"; an old helmd might.
		if (hybrid && guessed) {
			target = ROUTE_UNCLEAR;
			guessed = false;
		}
		if (!hybrid && target === ROUTE_UNCLEAR && ctx.hasUI && agents.length > 0) {
			const pick = await this.pickAgent(
				ctx,
				agents.map((c) => c.id),
			);
			if (pick === "cancelled") {
				ctx.ui.setEditorText(event.text);
				this.setStatus("not sent");
				return { action: "handled" };
			}
			if (typeof pick === "string") {
				target = pick;
				guessed = false;
				note += "; unclear, the user picked";
			}
		}
		// `helm` may be both the Orchestrator agent and an agent's id: `forDispatch` tells them apart.
		if (suggestion.forDispatch !== true && agents.some((c) => c.id === target)) {
			const req: SendRequest = { agentId: target, text, mode, messageId, step: "router", note };
			if (guessed) req.guessed = true;
			if (hasImages) req.images = input.images;
			try {
				await this.sendToAgent(req);
				return { action: "handled" };
			} catch (error) {
				this.emitter.notice({
					level: "warning",
					text: `Could not send to ${this.state.agentName(target)} (${errorText(error)}); asking the Orchestrator model instead.`,
					agentId: target,
				});
				return this.escalate(
					{
						action: "escalate",
						reason: "send-failed",
						text,
						mode,
						candidates: [target],
						note: `sending to ${target} failed: ${errorText(error)}`,
					},
					messageId,
					agents,
					event,
					input,
				);
			}
		}
		const reason = routerEscalation(
			routerMode,
			suggestion.forDispatch === true ? ROUTE_HELM : target,
			suggestion.error !== undefined,
		);
		return this.escalate({ action: "escalate", reason, text, mode, note }, messageId, agents, event, input);
	}

	/** A message split by its mentions: send every part; escalate only when none could be sent. */
	private async routeSplit(
		decision: Extract<RouteDecision, { action: "split" }>,
		messageId: string,
		agents: readonly RouteAgent[],
		event: InputEvent,
		input: RouteInputMessage,
	): Promise<InputEventResult> {
		const block = input.browser?.block;
		const parts = splitRequests(decision).map((p) => (block ? { ...p, part: joinBrowserContext(p.part, block) } : p));
		const result = await this.sendSplit(parts, {
			messageId,
			step: "address",
			message: block ? joinBrowserContext(decision.message, block) : decision.message,
			note: `split by mentions into ${parts.length} parts`,
			...(input.images.length > 0 ? { images: input.images } : {}),
		});
		if (result.sent.length === 0) {
			const failed: Extract<RouteDecision, { action: "escalate" }> = {
				action: "escalate",
				reason: "send-failed",
				text: decision.message,
				note: `split into ${parts.length} parts, and no part could be sent: ${result.failed.map((f) => `${f.name}: ${f.error}`).join("; ")}`,
			};
			const candidates = parts.flatMap((p) => ("agentId" in p.target ? [p.target.agentId] : []));
			if (candidates.length) failed.candidates = candidates;
			this.emitter.notice({
				level: "warning",
				text: `Could not send your message to any of its agents; asking the Orchestrator model instead.`,
			});
			return this.escalate(failed, messageId, agents, event, input);
		}
		for (const f of result.failed) {
			const part = parts[f.index - 1]!;
			this.emitter.notice({
				level: "warning",
				text: `Part ${f.index} of ${parts.length} did not reach ${f.name} (${f.error}). The other parts went. To send it: /to ${f.name} ${part.part}`,
			});
		}
		return { action: "handled" };
	}

	/**
	 * Ask which agent a message is for. In the Helm app the `select` is an inline card in the
	 * Orchestrator feed (not a popup); in the terminal it is Pi's select list. With `createRef`
	 * the last choice is `Create agent “ref”`, returned as `{ create }`.
	 */
	private async pickAgent(
		ctx: ExtensionContext,
		ids: string[],
		ask: { text?: string; createRef?: string } = {},
	): Promise<string | undefined | "cancelled" | { create: string }> {
		if (ids.length === 0) return undefined;
		const labels = ids.map((id) => `${this.state.agentName(id)} (${id})`);
		const createLabel = ask.createRef ? `Create agent “${ask.createRef}”` : undefined;
		const excerpt = ask.text?.replace(/\s+/gu, " ").trim() ?? "";
		const short = excerpt.length > 120 ? `${excerpt.slice(0, 119)}…` : excerpt;
		const title = short ? `Which agent is this for?\n“${short}”` : "Which agent?";
		try {
			const choice = await ctx.ui.select(title, createLabel ? [...labels, createLabel] : labels);
			if (choice === undefined) return "cancelled";
			if (createLabel && choice === createLabel && ask.createRef) return { create: ask.createRef };
			return ids[labels.indexOf(choice)];
		} catch {
			return undefined;
		}
	}

	/** Let the Orchestrator model take the turn, with a hidden hint saying why. Never drops the message. */
	private escalate(
		decision: Extract<RouteDecision, { action: "escalate" }>,
		messageId: string,
		agents: readonly RouteAgent[],
		event: InputEvent,
		input: RouteInputMessage,
		classifierError?: string,
	): InputEventResult {
		const details = routeHintDetails(decision, messageId, agents, classifierError);
		const userRecord: UserMessageRecord = {
			messageId,
			text: decision.text || input.text,
			at: this.now(),
			step: "escalation",
		};
		if (decision.mode) userRecord.mode = decision.mode;
		if (input.images.length > 0) userRecord.images = input.images;
		this.state.recordUserMessage(userRecord);
		try {
			const deliverAs =
				event.streamingBehavior === "followUp"
					? "followUp"
					: event.streamingBehavior === "steer"
						? "steer"
						: "nextTurn";
			this.pi.sendMessage(
				{ customType: ROUTE_HINT, content: routeHintContent(details, agents), display: false, details },
				{ deliverAs },
			);
		} catch {
			// the hint is a nicety; the user's message still reaches the model
		}
		const record: Omit<RoutingDecisionRecord, "kind" | "time"> = {
			messageId,
			text: decision.text || input.text,
			step: "escalation",
			note: details.note,
		};
		if (decision.mode) record.mode = decision.mode;
		if (input.images.length > 0) record.images = input.images.map((i) => i.ref);
		if (decision.scores) {
			record.scores = decision.scores.probabilities;
			record.classifier = { label: decision.scores.label };
			if (decision.scores.model) record.classifier.model = decision.scores.model;
			if (decision.scores.latencyMs !== undefined) record.classifier.latencyMs = decision.scores.latencyMs;
		} else if (classifierError) {
			record.classifier = { label: this.classifierInstance?.label ?? "classifier", error: classifierError };
		}
		if (decision.reason !== "helm-unavailable") this.logDecision(record);
		const images = input.fromPaths.length > 0 ? [...(event.images ?? []), ...toPiImages(input.fromPaths)] : undefined;
		// The Orchestrator model is offline: the message waits in the thread and is answered when the
		// network is back (offline.ts), instead of failing once more.
		const held: { text: string; images?: typeof images } = { text: event.text };
		if (images ?? event.images?.length) held.images = images ?? event.images;
		if (this.offline.hold(held)) return { action: "handled" };
		this.setStatus(`→ Orchestrator model (${shortReason(decision.reason)})`);
		// Image files named in the text: attach them, so the Orchestrator model sees them without reading.
		if (images) return { action: "transform", text: event.text, images };
		return { action: "continue" };
	}

	async buildRouteInput(
		text: string,
		agents: readonly RouteAgent[],
		browser?: BrowserContextParts,
	): Promise<RouteInput> {
		let corrections: CorrectionExample[] = [];
		try {
			const client = await this.client();
			const { records } = await client.request("routing.recent", {
				kind: "correction",
				limit: this.config.router.maxCorrections,
			});
			corrections = records.flatMap((r) => {
				if (r.kind !== "correction") return [];
				const c: CorrectionExample = { text: r.text, toAgentId: r.toAgentId };
				if (r.fromAgentId) c.fromAgentId = r.fromAgentId;
				return [c];
			});
		} catch {
			// no corrections; still classify
		}
		const lastSpokeAt = new Map<string, number>();
		for (const turn of this.state.recent) if (turn.from !== "user") lastSpokeAt.set(turn.from, turn.at);
		const classifierAgents: ClassifierAgent[] = agents.map((c) => {
			const at = lastSpokeAt.get(c.id);
			return at === undefined ? { ...c } : { ...c, lastSpokeAt: at };
		});
		const input: RouteInput = {
			message: text,
			now: this.now(),
			agents: classifierAgents,
			recent: [...this.state.recent],
			corrections,
		};
		if (this.state.lastSpeaker) input.lastSpeaker = { ...this.state.lastSpeaker };
		if (browser) {
			const known = new Set(agents.map((c) => c.id));
			input.browserPage = { matched: browser.hints.filter((h) => known.has(h.agentId)) };
			if (browser.url) input.browserPage.url = browser.url;
		}
		return input;
	}

	// ------------------------------------------------------------------ session start: restore + events

	/** Rebuild memory from the session's entries. */
	restore(ctx: ExtensionContext): RestoredSession {
		const restored = restoreFromEntries(ctx.sessionManager.getBranch());
		// Replay user messages and replies oldest first, with the times they were shown, so the
		// classifier sees how long ago things happened and /reroute moves the newest user message.
		type Item = {
			at: number;
			user?: RestoredSession["userMessages"][number];
			reply?: RestoredSession["replies"][number];
		};
		const items: Item[] = [
			...restored.userMessages.slice(-12).map((user) => ({ at: user.at, user })),
			...restored.replies.slice(-6).map((reply) => ({ at: reply.at, reply })),
		].sort((a, b) => a.at - b.at);
		for (const { user, reply } of items) {
			if (reply) {
				this.state.addTurn({ from: reply.agentId, text: reply.text, at: reply.at });
				this.state.lastSpeaker = { agentId: reply.agentId, at: reply.at, text: reply.text };
			} else if (user?.routedTo) {
				this.state.recordUserMessage({
					messageId: user.messageId,
					text: user.text,
					at: user.at,
					routedTo: user.routedTo,
					step: "command",
					...(user.mode ? { mode: user.mode } : {}),
				});
				this.state.upsertAgent({
					id: user.routedTo,
					name: user.agentName ?? user.routedTo,
					needsYou: this.state.agents.get(user.routedTo)?.needsYou ?? [],
				});
				for (const p of user.parts ?? []) {
					const part: UserMessagePart = { ...p, text: p.segment, message: user.text };
					this.state.setPart(user.messageId, part);
					this.state.noteRoutedShown(user.messageId, `${p.agentId}#${p.index}`);
					this.state.noteSplitMessageShown(user.messageId);
					if (!this.state.agents.has(p.agentId))
						this.state.upsertAgent({ id: p.agentId, name: p.agentName, needsYou: [] });
				}
			} else if (user) {
				this.state.recordUserMessage({ messageId: user.messageId, text: user.text, at: user.at, step: "escalation" });
			}
		}
		if (restored.cursor !== undefined) {
			this.state.cursor = restored.cursor;
			this.savedCursor = restored.cursor;
		}
		// Orchestrator stopped while its model was deciding where these go: they reached no agent.
		for (const { messageId, text } of restored.unhandled) {
			this.emitter.notice({
				level: "warning",
				text: `Not sent to any agent (Orchestrator closed before it was routed): "${text.length > 200 ? `${text.slice(0, 199)}…` : text}". Send it again, or use /to <agent>.`,
				unhandledMessageId: messageId,
			});
		}
		return restored;
	}

	/** Connect, catch up from the persisted cursor, then stream live events. */
	startEvents(hadCursor: boolean): Promise<void> {
		this.eventsReady = this.runEvents(hadCursor).catch((error: unknown) => {
			if (this.stopped) return;
			this.emitter.notice({ level: "warning", text: `Helm is not connected: ${errorText(error)}` });
		});
		return this.eventsReady;
	}

	private async runEvents(hadCursor: boolean): Promise<void> {
		const client = await this.helm.client();
		if (this.stopped) return;
		await this.refreshConfig();
		const infos = await this.listAgents(true).catch(() => [] as AgentInfo[]);
		const { headSeq, oldestSeq } = await client.request("status", {});
		if (this.stopped) return;
		// helmd compacted events.jsonl past the cursor (Orchestrator was closed for a long time): the
		// events in between are gone, so start at the head like a new session and say what is open.
		const missed = hadCursor && oldestSeq !== undefined && oldestSeq > this.state.cursor + 1;
		if (missed) hadCursor = false;
		// Without a catch-up, events are compared with the lists as they are now. With one, the
		// baseline is unknown (the lists as of the cursor), so replayed changes start from empty.
		const catchingUpFrom = hadCursor && headSeq > this.state.cursor;
		if (!catchingUpFrom) {
			for (const info of infos)
				this.state.needsYouSeen.set(info.agent.id, new Map(info.digest.needsYou.map((i) => [i.id, i.text])));
		}
		// Answers already on the items when Orchestrator starts are not news. Replayed digests carry
		// every answer given so far, so even a catch-up cannot tell which are new: it shows none (the
		// agents' replies to them still show).
		for (const info of infos)
			for (const item of info.digest.needsYou) if (item.answer) this.state.answersSeen.add(item.answer.messageId);

		if (!hadCursor) {
			// A new Orchestrator session: start at the head instead of replaying all history, and say what is open.
			this.state.cursor = headSeq;
			this.saveCursor(true);
			const open = [...this.state.agents.values()].filter((c) => !c.archived && c.needsYou.length > 0);
			const lead = missed
				? "Orchestrator was closed so long that Helm's event log no longer holds what happened meanwhile; /digest shows where every agent stands."
				: undefined;
			const items = open.length
				? `Open items:\n${open.map((c) => `- ${c.name} needs you: ${c.needsYou.map((i) => i.text).join("; ")}`).join("\n")}`
				: undefined;
			const text = [lead, items].filter(Boolean).join("\n");
			if (text) this.emitter.noticeMessage({ level: "info", text });
		}

		const catchUpHead = hadCursor && headSeq > this.state.cursor ? headSeq : 0;
		const pending: Display[] = [];
		let catchingUp = catchUpHead > 0;
		let flushTimer: NodeJS.Timeout | undefined;
		const flush = (): void => {
			if (!catchingUp) return;
			catchingUp = false;
			if (flushTimer) clearTimeout(flushTimer);
			this.show(summarizeCatchUp(pending.splice(0), this.state));
			this.saveCursor(true);
		};
		if (catchingUp) {
			flushTimer = setTimeout(flush, this.options.catchUpTimeoutMs ?? 3000);
			flushTimer.unref?.();
		}

		const onEvent = (event: HelmEvent): void => {
			if (this.stopped) return;
			// Stored classifier credentials changed (the Helm app's Settings): Pi re-reads auth.json
			// itself; drop the cached classifier choice so the next message looks again.
			if (event.type === "settings.changed") this.resetClassifier();
			this.reloader.onEvent(event);
			this.restartStatus.onEvent(event);
			this.offline.onEvent(event);
			const isCatchUp = catchingUp && event.seq <= catchUpHead;
			let displays = interpretEvent(event, this.state, isCatchUp);
			if (this.hosted && ["dev.reload", "dev.update", "usage.notice", "merge.changed"].includes(event.type))
				displays = [];
			if (isCatchUp) {
				pending.push(...displays);
				if (event.seq >= catchUpHead) flush();
				return;
			}
			if (catchingUp) flush(); // a live event arrived first: the replay is done
			this.show(displays);
			this.saveCursor(displays.length > 0);
		};
		this.subscription = await client.subscribe({ sinceSeq: this.state.cursor }, onEvent);
		if (this.stopped) await this.subscription.close();
	}

	/** Put displays into the thread. */
	show(displays: Display[]): void {
		for (const d of displays) {
			try {
				if (d.type === "reply") this.emitter.reply(d.details);
				else if (d.type === "needsYou") this.emitter.needsYou(d.details);
				else if (d.type === "answer") this.emitter.answer(d.details);
				else if (d.type === "notice") this.emitter.notice(d.details);
				else if (d.type === "handoff") this.emitter.handoff(d.details);
				else this.emitter.noticeMessage(d.details);
			} catch {
				// a stale session after replacement; the next session catches up from the cursor
			}
		}
	}

	/**
	 * Persist the cursor as a custom entry: at once after something was shown (so a restart never
	 * shows it twice), otherwise at most every `cursorSaveIntervalMs`.
	 *
	 * Never while the Orchestrator model streams: Pi holds `triggerTurn: false` messages until the turn
	 * ends and loses them if Orchestrator quits first, so a cursor written then could pass an item
	 * that never reached the session. The save waits for `agent_settled` (`onSettled`). Items shown
	 * meanwhile are entries that carry their seq, so a restart does not show them twice either.
	 */
	saveCursor(now = false): void {
		if (this.state.cursor <= this.savedCursor && !now) return;
		if (this.emitter.busy()) {
			this.cursorDeferred = true;
			return;
		}
		const interval = this.options.cursorSaveIntervalMs ?? 15_000;
		const due = now || Date.now() - this.lastCursorSave >= interval;
		if (!due) {
			if (!this.cursorTimer) {
				this.cursorTimer = setTimeout(() => {
					this.cursorTimer = undefined;
					this.saveCursor(true);
				}, interval);
				this.cursorTimer.unref?.();
			}
			return;
		}
		if (this.state.cursor === this.savedCursor && this.lastCursorSave > 0) return;
		try {
			this.pi.appendEntry(CURSOR_ENTRY, { seq: this.state.cursor });
			this.savedCursor = this.state.cursor;
			this.lastCursorSave = Date.now();
		} catch {
			// session gone
		}
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		if (this.state.cursor > this.savedCursor) this.saveCursor(true);
		this.stopped = true;
		this.reloader.stop();
		this.restartStatus.stop();
		this.offline.stop();
		this.aborter.abort();
		if (this.cursorTimer) clearTimeout(this.cursorTimer);
		await this.subscription?.close().catch(() => undefined);
		this.subscription = undefined;
	}
}

/** A message as the router reads it, and its images. */
interface RouteInputMessage {
	text: string;
	images: AttachedImage[];
	/** The images that came as file paths in the text (Pi's terminal paste or a dragged file). */
	fromPaths: AttachedImage[];
	/** Only images and their paths (and maybe an address): no words to route by. */
	wordless?: boolean;
	/** Sent from the browser extension: `text` is what the user typed, without the `[browser]` block. */
	browser?: BrowserContextParts;
}

/**
 * A browser message's decision: the `[browser]` block goes back on the text it sends (the agent
 * needs the page), and an escalation names the matched agents as candidates when it has none.
 */
export function withBrowserContext(
	decision: RouteDecision,
	browser: BrowserContextParts,
	agents: readonly RouteAgent[],
): RouteDecision {
	if (decision.action === "split" || decision.action === "reject") return decision;
	const out = { ...decision, text: joinBrowserContext(decision.text, browser.block) };
	if (out.action === "escalate" && !out.candidates?.length) {
		const known = new Set(agents.map((c) => c.id));
		const matched = browser.hints.map((h) => h.agentId).filter((id) => known.has(id));
		if (matched.length) out.candidates = matched;
	}
	return out;
}

/** What helmd's one-call router reads of a browser message: the typed text, the page and its match. */
export function browserSummary(body: string, browser: BrowserContextParts): string {
	const lines = [body, "", "[browser] Sent from the Helm browser extension."];
	if (browser.url) lines.push(`Page: ${browser.url}`);
	for (const h of browser.hints) lines.push(`Helm matched this page to agent ${h.agentId} (${h.name}), by ${h.why}.`);
	return lines.join("\n").trim();
}

/** The sends of a message split by its mentions. */
export function splitRequests(split: Pick<MentionSplit, "preamble" | "parts">): SplitPartRequest[] {
	return split.parts.map((p) => ({
		target: p.target.kind === "agent" ? { agentId: p.target.agent.id } : { ref: p.target.ref },
		part: partText(split.preamble, p.segment),
		segment: p.segment,
		mode: p.mode ?? "queue",
	}));
}

/** How long Orchestrator's open question keeps the next unaddressed message for itself. */
const PENDING_QUESTION_MS = 30 * 60_000;

function assistantText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.map((c: { type?: unknown; text?: unknown }) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
		.join("\n")
		.trim();
}

/** The text ends with "?" (ignoring closing quotes, brackets and markdown emphasis). */
export function endsWithQuestion(text: string): boolean {
	return /\?[\s"'”’)\]*_`]*$/u.test(text);
}

function isTimeout(error: unknown): boolean {
	return isHelmError(error, ErrorCode.Unavailable) || /timed out/iu.test(errorText(error));
}

/** Why a message the one-call router did not send to an agent goes to the Orchestrator model. */
function routerEscalation(routerMode: "direct" | "hybrid", target: string, failed: boolean): EscalationReason {
	if (routerMode === "direct") return target === ROUTE_UNCLEAR ? "unclear" : "helm";
	if (failed) return "router-unavailable";
	return target === ROUTE_UNCLEAR ? "router-unclear" : "router-dispatch";
}

function shortReason(reason: EscalationReason): string {
	return reason.replace(/-/gu, " ");
}
