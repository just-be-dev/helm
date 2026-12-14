/**
 * Test doubles for Dispatch: a helmd plugin that fakes WP2's agent handlers in memory, a
 * minimal ExtensionAPI that records what Dispatch does, and an ExtensionContext.
 */

import type {
	AutocompleteProviderFactory,
	ExtensionAPI,
	ExtensionContext,
	InputEvent,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { HelmClient } from "../../src/client/index.ts";
import type { DaemonContext, DaemonPlugin } from "../../src/daemon/index.ts";
import type { HelmExtension } from "../../src/extension/context.ts";
import { readHelmEnv } from "../../src/protocol/env.ts";
import { ErrorCode, HelmError } from "../../src/protocol/errors.ts";
import type {
	AgentCreateParams,
	AgentInfo,
	AgentSendParams,
	AgentUpdateParams,
	RoutingCorrectParams,
} from "../../src/protocol/methods.ts";
import type { Agent, DigestItem, Thread } from "../../src/protocol/model.ts";
import { emptyUsage, helmPaths } from "../../src/store/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

export function makeAgent(id: string, name: string, purpose: string, alias?: string): Agent {
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	const c: Agent = {
		id,
		name,
		purpose,
		model,
		threadModels: { coding: model, simple: model, trivial: model },
		threadId: `${id}-agent`,
		state: "active",
		createdAt: T0,
		updatedAt: T0,
	};
	if (alias) c.alias = alias;
	return c;
}

export function makeThread(agent: Agent): Thread {
	return {
		id: agent.threadId,
		agentId: agent.id,
		role: "agent",
		name: agent.name,
		cwd: "/tmp",
		model: agent.model,
		thinking: "medium",
		sessionFile: `/tmp/${agent.threadId}.jsonl`,
		state: "idle",
		usage: emptyUsage(),
		createdAt: T0,
		updatedAt: T0,
	};
}

/** In-memory agents behind helmd's agent/routing methods (what WP2 will implement for real). */
export class FakeAgents {
	readonly agents = new Map<string, { agent: Agent; needsYou: DigestItem[]; headline: string }>();
	readonly sends: AgentSendParams[] = [];
	readonly corrections: RoutingCorrectParams[] = [];
	readonly creates: Array<AgentCreateParams & { messageId?: string }> = [];
	readonly updates: AgentUpdateParams[] = [];
	readonly handoffRequests: Array<{ from: string; to: string; about: string; title?: string; messageId?: string }> = [];
	/** Make agent.send fail with this error. */
	sendError: HelmError | undefined;
	/** Make agent.send to these agents fail with the error. */
	readonly sendErrorFor = new Map<string, HelmError>();
	/** Deliver the next agent.send, then fail it with this error (a reply lost on the way back). */
	deliverThenFail: HelmError | undefined;
	/**
	 * Like helmd after the WP7 protocol additions: a repeated (agentId, messageId) is not delivered
	 * again and answers with the original result plus `duplicate: true`.
	 */
	dedupe = true;
	/** Delivery mode routing.correct reports it used (helmd ≥ the WP7 protocol additions). */
	correctMode: "queue" | "steer" | "interrupt" | undefined;
	/** Delay agent.send by this many ms. */
	sendDelayMs = 0;
	/** Implement routing.correct (false: leave helmd's NotImplemented stub). */
	implementCorrect = true;
	ctx: DaemonContext | undefined;

	add(id: string, name: string, purpose: string, alias?: string, needsYou: string[] = []): Agent {
		const agent = makeAgent(id, name, purpose, alias);
		this.agents.set(id, {
			agent,
			needsYou: needsYou.map((text, i) => ({ id: `${id}-n${i + 1}`, text })),
			headline: "",
		});
		return agent;
	}

	info(id: string): AgentInfo {
		const entry = this.agents.get(id);
		if (!entry) throw new HelmError(ErrorCode.NotFound, `agent ${id} not found`);
		return {
			agent: entry.agent,
			thread: makeThread(entry.agent),
			digest: { headline: entry.headline, needsYou: entry.needsYou, inProgress: [], done: [], updatedAt: T0 },
			threadCounts: { total: 0, running: 0, needsInput: 0 },
		};
	}

	readonly plugin: DaemonPlugin = (ctx) => {
		this.ctx = ctx;
		const h = ctx.handlers;
		h.register("agent.list", (params) => ({
			agents: [...this.agents.values()]
				.filter((e) => params.includeArchived || e.agent.state === "active")
				.map((e) => this.info(e.agent.id)),
		}));
		h.register("agent.get", (params) => ({
			...this.info(params.agentId ?? ""),
			workThreads: [],
			drivePath: "/tmp/drive",
		}));
		h.register("agent.create", (params) => {
			this.creates.push(params);
			const id = params.id ?? params.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
			const agent = this.add(id, params.name, params.purpose, params.alias);
			ctx.publish({ type: "agent.changed", agentId: id, change: "created", agent });
			return { agent, thread: makeThread(agent) };
		});
		h.register("agent.update", (params) => {
			const entry = this.agents.get(params.agentId);
			if (!entry) throw new HelmError(ErrorCode.NotFound, "no such agent");
			this.updates.push(params);
			const p = params.patch;
			if (p.name) entry.agent.name = p.name;
			if (p.purpose) entry.agent.purpose = p.purpose;
			if (p.model) entry.agent.model = p.model;
			if (p.thinking) entry.agent.thinking = p.thinking;
			if (p.threadModels) entry.agent.threadModels = { ...entry.agent.threadModels, ...p.threadModels };
			if (p.limits === null) delete entry.agent.limits;
			else if (p.limits) entry.agent.limits = p.limits;
			return { agent: entry.agent };
		});
		h.register("agent.archive", (params) => {
			const entry = this.agents.get(params.agentId);
			if (!entry) throw new HelmError(ErrorCode.NotFound, "no such agent");
			entry.agent.state = "archived";
			return { agent: entry.agent };
		});
		h.register("agent.handoffRequest", (params) => {
			this.handoffRequests.push(params);
			const from = this.info(params.from).agent;
			const messageId = params.messageId ?? `gen-h${this.handoffRequests.length}`;
			ctx.publish({
				type: "agent.message",
				agentId: from.id,
				threadId: from.threadId,
				messageId,
				text: `[helm] The user asks you to hand off to ${params.to}`,
				source: "user",
				mode: "queue",
				delivery: "started",
			});
			return {
				agentId: from.id,
				threadId: from.threadId,
				messageId,
				delivery: "started" as const,
				toAgentId: params.to,
			};
		});
		h.register("agent.send", async (params) => {
			if (this.sendDelayMs) await new Promise((r) => setTimeout(r, this.sendDelayMs));
			if (this.sendError) throw this.sendError;
			const failFor = this.sendErrorFor.get(params.agentId);
			if (failFor) throw failFor;
			const entry = this.agents.get(params.agentId);
			if (!entry) throw new HelmError(ErrorCode.NotFound, `agent ${params.agentId} not found`);
			if (entry.agent.state !== "active") throw new HelmError(ErrorCode.InvalidState, "agent is archived");
			const messageId = params.messageId ?? `gen-${this.sends.length + 1}`;
			const result = {
				agentId: params.agentId,
				threadId: entry.agent.threadId,
				messageId,
				delivery: "started" as const,
			};
			if (
				this.dedupe &&
				params.messageId &&
				this.sends.some((s) => s.agentId === params.agentId && s.messageId === params.messageId)
			) {
				return { ...result, duplicate: true };
			}
			this.sends.push(params);
			ctx.publish({
				type: "agent.message",
				agentId: params.agentId,
				threadId: entry.agent.threadId,
				messageId,
				text: params.text,
				source: "user",
				mode: params.mode ?? "queue",
				delivery: "started",
			});
			if (this.deliverThenFail) {
				const error = this.deliverThenFail;
				this.deliverThenFail = undefined;
				throw error;
			}
			return result;
		});
		if (this.implementCorrect) {
			h.register("routing.correct", (params) => {
				this.corrections.push(params);
				const last = ctx.routing
					.recent(50, "decision")
					.findLast(
						(r) =>
							r.messageId === params.messageId &&
							(params.part === undefined || (r.kind === "decision" && r.part === params.part)),
					);
				const text = last?.text ?? "";
				const record = ctx.routing.append({
					kind: "correction" as const,
					time: new Date().toISOString(),
					...(params.messageId ? { messageId: params.messageId } : {}),
					text,
					...(last?.kind === "decision" && last.target ? { fromAgentId: last.target } : {}),
					toAgentId: params.toAgentId,
					...(params.part !== undefined ? { part: params.part } : {}),
				});
				const entry = this.agents.get(params.toAgentId)!;
				const send = {
					agentId: params.toAgentId,
					threadId: entry.agent.threadId,
					messageId: params.messageId ?? "x",
					delivery: "started" as const,
				};
				this.sends.push({ agentId: params.toAgentId, text, messageId: send.messageId });
				const fromNotified = record.fromAgentId !== undefined && record.fromAgentId !== params.toAgentId;
				return this.correctMode
					? { record, send, mode: this.correctMode, fromNotified }
					: { record, send, fromNotified };
			});
		}
		return undefined;
	};

	/** Publish an agent reply event. */
	reply(
		agentId: string,
		text: string,
		options: { inReplyTo?: string; needsYouChanged?: boolean; error?: string } = {},
	) {
		const event = {
			type: "agent.reply" as const,
			agentId,
			threadId: `${agentId}-agent`,
			text,
			inReplyToUser: options.inReplyTo !== undefined,
			needsYouChanged: options.needsYouChanged === true,
			...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
			...(options.error ? { error: options.error } : {}),
		};
		return this.ctx!.publish(event);
	}

	setNeedsYou(agentId: string, items: string[]) {
		const entry = this.agents.get(agentId)!;
		entry.needsYou = items.map((text, i) => ({ id: `${agentId}-n${i + 1}`, text }));
		return this.ctx!.publish({
			type: "digest.changed",
			agentId,
			digest: { headline: entry.headline, needsYou: entry.needsYou, inProgress: [], done: [], updatedAt: T0 },
			needsYouChanged: true,
		});
	}
}

export interface Recorded {
	messages: Array<{ customType: string; content: unknown; display: boolean; details: unknown; options: unknown }>;
	entries: Array<{ customType: string; data: unknown }>;
	notifications: Array<{ message: string; type?: string }>;
	status: Map<string, string | undefined>;
	editorText: string[];
	/** Factories passed to `ctx.ui.addAutocompleteProvider`, in order. */
	autocomplete: AutocompleteProviderFactory[];
}

type Handler = (event: unknown, ctx: unknown) => unknown;

/** A minimal ExtensionAPI: keeps handlers, tools and commands; records messages and entries. */
export class FakePi {
	readonly handlers = new Map<string, Handler[]>();
	readonly tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
	readonly commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	readonly rec: Recorded = {
		messages: [],
		entries: [],
		notifications: [],
		status: new Map(),
		editorText: [],
		autocomplete: [],
	};
	activeTools = ["read", "bash", "edit", "write"];
	/** Every registered tool: Pi's built-ins, then extension tools in registration order. */
	readonly allTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "codemode", "tool_search"];
	/** True while the Orchestrator model "streams" (`ctx.isIdle()` is false). */
	streaming = false;
	/** Session entries (what `sessionManager.getBranch()` returns); messages and entries are appended. */
	readonly entries: SessionEntry[] = [];
	selectAnswer: string | undefined;
	/** The `ui.select` calls (title and options). `selectAnswer` may be a function of them. */
	readonly selects: { title: string; options: string[] }[] = [];

	readonly api: ExtensionAPI;

	constructor() {
		const self = this;
		const api = {
			on(event: string, handler: Handler) {
				const list = self.handlers.get(event) ?? [];
				list.push(handler);
				self.handlers.set(event, list);
				return () => undefined;
			},
			registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
				self.tools.set(tool.name, tool);
				if (!self.allTools.includes(tool.name)) self.allTools.push(tool.name);
				self.activeTools.push(tool.name);
			},
			registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
				self.commands.set(name, options);
			},
			sendMessage(
				message: { customType: string; content: unknown; display: boolean; details?: unknown },
				options?: unknown,
			) {
				self.rec.messages.push({ ...message, details: message.details, options });
				self.entries.push({
					type: "custom_message",
					id: `e${self.entries.length}`,
					parentId: null,
					timestamp: new Date().toISOString(),
					customType: message.customType,
					content: message.content as string,
					display: message.display,
					details: message.details,
				} as SessionEntry);
			},
			appendEntry(customType: string, data?: unknown) {
				self.rec.entries.push({ customType, data });
				self.entries.push({
					type: "custom",
					id: `e${self.entries.length}`,
					parentId: null,
					timestamp: new Date().toISOString(),
					customType,
					data,
				} as SessionEntry);
			},
			getActiveTools: () => [...self.activeTools],
			getAllTools: () => self.allTools.map((name) => ({ name })),
			setActiveTools: (names: string[]) => {
				self.activeTools = names.filter((n) => self.allTools.includes(n));
			},
		};
		// SAFETY: Dispatch only calls the members implemented above (checked by the tests running).
		this.api = api as unknown as ExtensionAPI;
	}

	ctx(options: { hasUI?: boolean; mode?: "tui" | "rpc" } = {}): ExtensionContext {
		const rec = this.rec;
		const ctx = {
			hasUI: options.hasUI ?? true,
			mode: options.mode ?? "tui",
			cwd: "/tmp",
			ui: {
				notify: (message: string, type?: string) => rec.notifications.push({ message, ...(type ? { type } : {}) }),
				setStatus: (key: string, text: string | undefined) => rec.status.set(key, text),
				select: async (title: string, options: string[]) => {
					this.selects.push({ title, options });
					return this.selectAnswer;
				},
				confirm: async () => true,
				input: async () => undefined,
				setEditorText: (text: string) => rec.editorText.push(text),
				addAutocompleteProvider: (factory: AutocompleteProviderFactory) => rec.autocomplete.push(factory),
			},
			sessionManager: { getBranch: () => [...this.entries], getEntries: () => [...this.entries] },
			modelRegistry: {},
			isIdle: () => !this.streaming,
		};
		// SAFETY: Dispatch reads only the members above from its context.
		return ctx as unknown as ExtensionContext;
	}

	/** Another extension (an MCP server, a subagent manager) registers a tool late; Pi activates it. */
	registerOtherTool(name: string): void {
		this.allTools.push(name);
		this.activeTools.push(name);
	}

	async emit(event: string, payload: unknown, ctx: unknown = this.ctx()): Promise<unknown[]> {
		const results: unknown[] = [];
		for (const handler of this.handlers.get(event) ?? []) results.push(await handler(payload, ctx));
		return results;
	}

	/** Fire `input` like Pi does and return the first non-continue result (or continue). */
	async input(text: string, extra: Partial<InputEvent> = {}): Promise<{ action: string }> {
		const event: InputEvent = { type: "input", text, source: "interactive", ...extra };
		for (const handler of this.handlers.get("input") ?? []) {
			const result = (await handler(event, this.ctx())) as { action: string } | undefined;
			if (result?.action === "handled" || result?.action === "transform") return result;
		}
		return { action: "continue" };
	}

	messagesOf(customType: string) {
		return this.rec.messages.filter((m) => m.customType === customType);
	}
}

/** A HelmExtension whose client connects straight to the test daemon's socket (no ensureDaemon). */
export function testHelm(home: string): HelmExtension & { dispose(): Promise<void>; connects: number } {
	const paths = helmPaths(home, { HELM_HOME: home });
	let clientPromise: Promise<HelmClient> | undefined;
	const cleanups: Array<() => void | Promise<void>> = [];
	const helm = {
		role: "dispatch" as const,
		env: readHelmEnv({ HELM_ROLE: "dispatch", HELM_HOME: home }),
		paths,
		connects: 0,
		client() {
			helm.connects++;
			clientPromise ??= HelmClient.connect({
				socketPath: paths.socket,
				hello: { role: "dispatch" },
				reconnect: false,
				requestTimeoutMs: 5000,
			}).catch((error: unknown) => {
				clientPromise = undefined;
				throw error;
			});
			return clientPromise;
		},
		onShutdown(fn: () => void | Promise<void>) {
			cleanups.push(fn);
		},
		async dispose() {
			for (const fn of cleanups.splice(0).reverse()) await fn();
			const pending = clientPromise;
			clientPromise = undefined;
			if (pending) await pending.then((c) => c.close()).catch(() => undefined);
		},
	};
	return helm;
}
