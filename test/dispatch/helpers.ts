/**
 * Test doubles for Dispatch: a helmd plugin that fakes WP2's captain handlers in memory, a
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
	CaptainCreateParams,
	CaptainInfo,
	CaptainSendParams,
	CaptainUpdateParams,
	RoutingCorrectParams,
} from "../../src/protocol/methods.ts";
import type { Captain, DigestItem, Thread } from "../../src/protocol/model.ts";
import { emptyUsage, helmPaths } from "../../src/store/index.ts";

const T0 = "2026-01-01T00:00:00.000Z";

export function makeCaptain(id: string, name: string, purpose: string, alias?: string): Captain {
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	const c: Captain = {
		id,
		name,
		purpose,
		model,
		crewModels: { coding: model, simple: model, trivial: model },
		threadId: `${id}-captain`,
		state: "active",
		createdAt: T0,
		updatedAt: T0,
	};
	if (alias) c.alias = alias;
	return c;
}

export function makeThread(captain: Captain): Thread {
	return {
		id: captain.threadId,
		captainId: captain.id,
		role: "captain",
		name: captain.name,
		cwd: "/tmp",
		model: captain.model,
		thinking: "medium",
		sessionFile: `/tmp/${captain.threadId}.jsonl`,
		state: "idle",
		usage: emptyUsage(),
		createdAt: T0,
		updatedAt: T0,
	};
}

/** In-memory captains behind helmd's captain/routing methods (what WP2 will implement for real). */
export class FakeCaptains {
	readonly captains = new Map<string, { captain: Captain; needsYou: DigestItem[]; headline: string }>();
	readonly sends: CaptainSendParams[] = [];
	readonly corrections: RoutingCorrectParams[] = [];
	readonly creates: Array<CaptainCreateParams & { messageId?: string }> = [];
	readonly updates: CaptainUpdateParams[] = [];
	/** Make captain.send fail with this error. */
	sendError: HelmError | undefined;
	/** Make captain.send to these captains fail with the error. */
	readonly sendErrorFor = new Map<string, HelmError>();
	/** Deliver the next captain.send, then fail it with this error (a reply lost on the way back). */
	deliverThenFail: HelmError | undefined;
	/**
	 * Like helmd after the WP7 protocol additions: a repeated (captainId, messageId) is not delivered
	 * again and answers with the original result plus `duplicate: true`.
	 */
	dedupe = true;
	/** Delivery mode routing.correct reports it used (helmd ≥ the WP7 protocol additions). */
	correctMode: "queue" | "steer" | "interrupt" | undefined;
	/** Delay captain.send by this many ms. */
	sendDelayMs = 0;
	/** Implement routing.correct (false: leave helmd's NotImplemented stub). */
	implementCorrect = true;
	ctx: DaemonContext | undefined;

	add(id: string, name: string, purpose: string, alias?: string, needsYou: string[] = []): Captain {
		const captain = makeCaptain(id, name, purpose, alias);
		this.captains.set(id, {
			captain,
			needsYou: needsYou.map((text, i) => ({ id: `${id}-n${i + 1}`, text })),
			headline: "",
		});
		return captain;
	}

	info(id: string): CaptainInfo {
		const entry = this.captains.get(id);
		if (!entry) throw new HelmError(ErrorCode.NotFound, `captain ${id} not found`);
		return {
			captain: entry.captain,
			thread: makeThread(entry.captain),
			digest: { headline: entry.headline, needsYou: entry.needsYou, inProgress: [], done: [], updatedAt: T0 },
			crew: { total: 0, running: 0, needsInput: 0 },
		};
	}

	readonly plugin: DaemonPlugin = (ctx) => {
		this.ctx = ctx;
		const h = ctx.handlers;
		h.register("captain.list", (params) => ({
			captains: [...this.captains.values()]
				.filter((e) => params.includeArchived || e.captain.state === "active")
				.map((e) => this.info(e.captain.id)),
		}));
		h.register("captain.get", (params) => ({
			...this.info(params.captainId ?? ""),
			crewThreads: [],
			drivePath: "/tmp/drive",
		}));
		h.register("captain.create", (params) => {
			this.creates.push(params);
			const id = params.id ?? params.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
			const captain = this.add(id, params.name, params.purpose, params.alias);
			ctx.publish({ type: "captain.changed", captainId: id, change: "created", captain });
			return { captain, thread: makeThread(captain) };
		});
		h.register("captain.update", (params) => {
			const entry = this.captains.get(params.captainId);
			if (!entry) throw new HelmError(ErrorCode.NotFound, "no such captain");
			this.updates.push(params);
			const p = params.patch;
			if (p.name) entry.captain.name = p.name;
			if (p.purpose) entry.captain.purpose = p.purpose;
			if (p.model) entry.captain.model = p.model;
			if (p.thinking) entry.captain.thinking = p.thinking;
			if (p.crewModels) entry.captain.crewModels = { ...entry.captain.crewModels, ...p.crewModels };
			if (p.limits === null) delete entry.captain.limits;
			else if (p.limits) entry.captain.limits = p.limits;
			return { captain: entry.captain };
		});
		h.register("captain.archive", (params) => {
			const entry = this.captains.get(params.captainId);
			if (!entry) throw new HelmError(ErrorCode.NotFound, "no such captain");
			entry.captain.state = "archived";
			return { captain: entry.captain };
		});
		h.register("captain.send", async (params) => {
			if (this.sendDelayMs) await new Promise((r) => setTimeout(r, this.sendDelayMs));
			if (this.sendError) throw this.sendError;
			const failFor = this.sendErrorFor.get(params.captainId);
			if (failFor) throw failFor;
			const entry = this.captains.get(params.captainId);
			if (!entry) throw new HelmError(ErrorCode.NotFound, `captain ${params.captainId} not found`);
			if (entry.captain.state !== "active") throw new HelmError(ErrorCode.InvalidState, "captain is archived");
			const messageId = params.messageId ?? `gen-${this.sends.length + 1}`;
			const result = {
				captainId: params.captainId,
				threadId: entry.captain.threadId,
				messageId,
				delivery: "started" as const,
			};
			if (
				this.dedupe &&
				params.messageId &&
				this.sends.some((s) => s.captainId === params.captainId && s.messageId === params.messageId)
			) {
				return { ...result, duplicate: true };
			}
			this.sends.push(params);
			ctx.publish({
				type: "captain.message",
				captainId: params.captainId,
				threadId: entry.captain.threadId,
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
					...(last?.kind === "decision" && last.target ? { fromCaptainId: last.target } : {}),
					toCaptainId: params.toCaptainId,
					...(params.part !== undefined ? { part: params.part } : {}),
				});
				const entry = this.captains.get(params.toCaptainId)!;
				const send = {
					captainId: params.toCaptainId,
					threadId: entry.captain.threadId,
					messageId: params.messageId ?? "x",
					delivery: "started" as const,
				};
				this.sends.push({ captainId: params.toCaptainId, text, messageId: send.messageId });
				const fromNotified = record.fromCaptainId !== undefined && record.fromCaptainId !== params.toCaptainId;
				return this.correctMode
					? { record, send, mode: this.correctMode, fromNotified }
					: { record, send, fromNotified };
			});
		}
		return undefined;
	};

	/** Publish a captain reply event. */
	reply(
		captainId: string,
		text: string,
		options: { inReplyTo?: string; needsYouChanged?: boolean; error?: string } = {},
	) {
		const event = {
			type: "captain.reply" as const,
			captainId,
			threadId: `${captainId}-captain`,
			text,
			inReplyToUser: options.inReplyTo !== undefined,
			needsYouChanged: options.needsYouChanged === true,
			...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
			...(options.error ? { error: options.error } : {}),
		};
		return this.ctx!.publish(event);
	}

	setNeedsYou(captainId: string, items: string[]) {
		const entry = this.captains.get(captainId)!;
		entry.needsYou = items.map((text, i) => ({ id: `${captainId}-n${i + 1}`, text }));
		return this.ctx!.publish({
			type: "digest.changed",
			captainId,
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
	/** True while the Dispatch model "streams" (`ctx.isIdle()` is false). */
	streaming = false;
	/** Session entries (what `sessionManager.getBranch()` returns); messages and entries are appended. */
	readonly entries: SessionEntry[] = [];
	selectAnswer: string | undefined;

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
				select: async () => this.selectAnswer,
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
