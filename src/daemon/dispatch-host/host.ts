/**
 * The Orchestrator host (WP10, DESIGN.md "The Helm app"): helmd runs Orchestrator as one Pi child for
 * clients without a terminal. The router, classifier, escalation and Orchestrator commands are the
 * Orchestrator extension's own code running in that child; the host only starts and stops it, forwards
 * what the user types, streams its turn, and relays its dialogs and notices to subscribers.
 */

import { randomUUID } from "node:crypto";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { basename } from "node:path";
import { extensionEntryPath } from "../../client/ensure-daemon.ts";
import type { PiChild, PiChildEvent, PiDialogRequest, PiChildOptions } from "../../pi-child/types.ts";
import type { ImageRef } from "../../protocol/attachments.ts";
import { cacheRetentionEnv, parseModelRef } from "../../protocol/config.ts";
import type {
	DispatchDialog,
	DispatchDialogAnswer,
	DispatchEvent,
	DispatchHostState,
	DispatchHostStatus,
	DispatchNotice,
	DispatchReadParams,
	DispatchReadResult,
} from "../../protocol/dispatch.ts";
import { ENV } from "../../protocol/env.ts";
import { noticeActions } from "./notice-actions.ts";
import { ErrorCode, HelmError, invalidParams } from "../../protocol/errors.ts";
import type { ModelRef, ThinkingLevel } from "../../protocol/model.ts";
import { imagePath, loadImages, storeImages } from "../../store/attachments.ts";
import {
	newDispatchSessionPath,
	newestDispatchSession,
	readDispatchLaunchState,
	writeDispatchLaunchState,
} from "../../store/dispatch-session.ts";
import { ensureDir } from "../../store/fs.ts";
import type { DaemonContext } from "../context.ts";
import { errorMessage, withTimeout } from "../supervisor/util.ts";
import { dispatchPiInput, leasePiDir, piChildEnv } from "../../store/pi-dirs.ts";
import { readDispatchTranscript } from "./transcript.ts";
import { checkReplyTo, resolveReplyTo } from "./reply-to.ts";
import { isMessageId, joinMessageIdMarker } from "../../protocol/message-id.ts";
import { joinReplyMarker } from "../../protocol/reply-to.ts";
import { mapModelString, neutralProvider } from "../../protocol/provider-map.ts";
import { loadProviderMap, readPiModelsCache } from "../../store/config.ts";
import { claudeProvider, profileProviderMap } from "../../store/profiles.ts";

export interface DispatchHostOptions {
	/** Stop Orchestrator this long after it settled with no subscriber. Default `limits.idleStopSeconds`. */
	idleStopMs?: number;
	/** Cancel a dialog nobody answered after this long. Default 10 minutes. */
	dialogTimeoutMs?: number;
	/** How long a start may take. Default 60 s. */
	startTimeoutMs?: number;
	/** Minimum interval between `stream` events. Default 50 ms. */
	streamIntervalMs?: number;
	/** Extension loaded with `-e`. Default the Helm extension; null loads none (tests). */
	extensionPath?: string | null;
}

interface Subscriber {
	connId: string;
	push: (event: DispatchEvent) => void;
}

interface PendingDialog {
	dialog: DispatchDialog;
	resolve: (answer: DispatchDialogAnswer) => void;
	timer: NodeJS.Timeout;
}

const MAX_NOTICES = 50;

export class DispatchHost {
	private readonly ctx: DaemonContext;
	private readonly options: Required<Omit<DispatchHostOptions, "extensionPath" | "idleStopMs">> & {
		extensionPath: string | null;
		idleStopMs: number | undefined;
	};
	private status: DispatchHostStatus = "stopped";
	private child: PiChild | undefined;
	private childOff: (() => void) | undefined;
	private starting: Promise<PiChild> | undefined;
	private sessionFile: string | undefined;
	private model: ModelRef | undefined;
	private thinkingLevel: string | undefined;
	private error: string | undefined;
	private busy = false;
	private readonly dialogs = new Map<string, PendingDialog>();
	private readonly notices: DispatchNotice[] = [];
	private readonly statusLines: Record<string, string> = {};
	private readonly subscribers = new Map<string, Subscriber>();
	private idleTimer: NodeJS.Timeout | undefined;
	private watcher: FSWatcher | undefined;
	private changedTimer: NodeJS.Timeout | undefined;
	private stream: { blocks: Map<number, { kind: "text" | "thinking"; text: string }>; timer?: NodeJS.Timeout } = {
		blocks: new Map(),
	};
	private lastStreamAt = 0;
	private disposed = false;
	/** New extension code is on disk: stop Orchestrator when it next goes idle (`recycle`). */
	/** `claudeNow` when the child started. */
	private childClaude: string | undefined;
	private recycleWhenIdle = false;

	constructor(ctx: DaemonContext, options: DispatchHostOptions = {}) {
		this.ctx = ctx;
		this.options = {
			idleStopMs: options.idleStopMs,
			dialogTimeoutMs: options.dialogTimeoutMs ?? 10 * 60_000,
			startTimeoutMs: options.startTimeoutMs ?? 60_000,
			streamIntervalMs: options.streamIntervalMs ?? 50,
			extensionPath: options.extensionPath === undefined ? extensionEntryPath() : options.extensionPath,
		};
		this.sessionFile = newestDispatchSession(ctx.paths);
	}

	// ------------------------------------------------------------------ state

	state(): DispatchHostState {
		const state: DispatchHostState = {
			status: this.status,
			busy: this.busy,
			dialogs: [...this.dialogs.values()].map((d) => d.dialog),
			notices: [...this.notices],
			statusLines: { ...this.statusLines },
			subscribers: this.subscribers.size,
		};
		const sessionFile = this.sessionFile ?? newestDispatchSession(this.ctx.paths);
		if (sessionFile) state.sessionFile = sessionFile;
		if (this.model) state.model = { ...this.model, provider: neutralProvider(this.model.provider) };
		if (this.thinkingLevel) state.thinkingLevel = this.thinkingLevel;
		if (this.child?.pid !== undefined && this.status === "ready") state.pid = this.child.pid;
		if (this.error) state.error = this.error;
		return state;
	}

	private setStatus(status: DispatchHostStatus, error?: string): void {
		this.status = status;
		this.error = error;
		this.publishState();
	}

	private publishState(): void {
		this.broadcast({ type: "state", state: this.state() });
	}

	private broadcast(event: DispatchEvent): void {
		for (const sub of [...this.subscribers.values()]) {
			try {
				sub.push(event);
			} catch (error) {
				this.ctx.log.warn("Orchestrator host: pushing an event failed", errorMessage(error));
			}
		}
	}

	// ------------------------------------------------------------------ subscribers

	subscribe(connId: string, push: (event: DispatchEvent) => void): { subscriptionId: string; cancel: () => void } {
		const subscriptionId = randomUUID();
		this.subscribers.set(subscriptionId, { connId, push });
		this.clearIdle();
		const cancel = (): void => {
			if (!this.subscribers.delete(subscriptionId)) return;
			if (this.subscribers.size === 0) {
				// Nobody can answer the open dialogs any more.
				for (const id of [...this.dialogs.keys()]) this.closeDialog(id, { cancelled: true });
			}
			this.publishState();
			this.scheduleIdle();
		};
		return { subscriptionId, cancel };
	}

	unsubscribe(subscriptionId: string, connId: string): boolean {
		const sub = this.subscribers.get(subscriptionId);
		if (!sub || sub.connId !== connId) return false;
		this.subscribers.delete(subscriptionId);
		if (this.subscribers.size === 0)
			for (const id of [...this.dialogs.keys()]) this.closeDialog(id, { cancelled: true });
		this.publishState();
		this.scheduleIdle();
		return true;
	}

	// ------------------------------------------------------------------ the child

	/** Start Orchestrator if needed. */
	async open(): Promise<DispatchHostState> {
		await this.ensureChild();
		this.scheduleIdle();
		return this.state();
	}

	private terminalDispatch(): boolean {
		const own = this.child?.pid;
		return this.ctx.connections().some((c) => c.role === "dispatch" && (own === undefined || c.pid !== own));
	}

	private ensureChild(): Promise<PiChild> {
		if (this.disposed) return Promise.reject(new HelmError(ErrorCode.Unavailable, "helmd is shutting down"));
		// Main signed in to Claude another way since it started: start it again on that login, between turns.
		if (this.child && this.child.status === "ready" && (this.isBusy() || this.childClaude === this.claudeNow()))
			return Promise.resolve(this.child);
		this.starting ??= this.startChild().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	/** The provider Claude runs on for `main` now. */
	private claudeNow(): string {
		return claudeProvider(this.ctx.paths, undefined, loadProviderMap(this.ctx.paths.configLocal));
	}

	private async startChild(): Promise<PiChild> {
		if (this.terminalDispatch()) {
			throw new HelmError(
				ErrorCode.Conflict,
				"Orchestrator is open in a terminal (`helm`); close it there first, so two Pi processes do not write the same session",
			);
		}
		if (this.child) await this.stopChild();
		const paths = this.ctx.paths;
		const config = this.ctx.config();
		ensureDir(paths.dispatchDir);
		ensureDir(paths.dispatchSessions);
		const existing = newestDispatchSession(paths);
		const sessionFile = existing ?? newDispatchSessionPath(paths);
		const last = readDispatchLaunchState(paths);
		const fresh = existing === undefined;
		const modelName = config.models.dispatch;
		const thinking = config.models.dispatchThinking;
		// Recorded as what runs it, so a changed Claude login is passed to a kept session too.
		const runs = mapModelString(
			modelName,
			profileProviderMap(paths, undefined, loadProviderMap(paths.configLocal)),
			readPiModelsCache(paths.piModelsCache),
		);
		const model = fresh || last.model !== runs ? parseModelRef(modelName) : undefined;
		const passThinking = thinking && (fresh || last.thinking !== thinking) ? (thinking as ThinkingLevel) : undefined;

		// The Helm-wide MCP servers (config.json `pi.mcp`) over Pi's own directory.
		const piDir = piChildEnv(paths, dispatchPiInput(config.pi.mcp));
		for (const warning of piDir.warnings) this.ctx.log.warn(`Orchestrator host: MCP servers: ${warning}`);
		const env: Record<string, string> = {
			...piDir.env,
			...cacheRetentionEnv(config, "dispatch"),
			[ENV.role]: "dispatch",
			[ENV.home]: paths.home,
			[ENV.socket]: paths.socket,
			[ENV.dispatchHosted]: "1",
		};
		const piBin = process.env[ENV.piBin];
		this.sessionFile = sessionFile;
		this.setStatus("starting");
		const childClaude = this.claudeNow();
		const launch: PiChildOptions = {
			sessionFile,
			cwd: paths.dispatchDir,
			...(model ? { model } : {}),
			...(passThinking ? { thinking: passThinking } : {}),
			env,
			command: piBin && piBin.length > 0 ? piBin : config.pi.command,
			extraArgs: [...config.pi.extraArgs],
			extensions: this.options.extensionPath ? [this.options.extensionPath] : [],
			name: "Helm Orchestrator",
			startTimeoutMs: this.options.startTimeoutMs,
			dialogHandler: (request) => this.askDialog(request),
		};
		let child: PiChild;
		try {
			child = this.ctx.piChildFactory(launch);
		} catch (error) {
			const message = errorMessage(error);
			this.setStatus("error", message);
			throw new HelmError(ErrorCode.PiError, `could not start Orchestrator: ${message}`);
		}
		this.child = child;
		this.childClaude = childClaude;
		const release = leasePiDir(piDir.dir);
		child.on((event) => {
			if (event.type === "exit") release();
		});
		this.childOff = child.on((event) => {
			try {
				this.onChildEvent(child, event);
			} catch (error) {
				this.ctx.log.error(`Orchestrator host: handling ${event.type} failed`, error);
			}
		});
		try {
			const info = await withTimeout(child.start(), this.options.startTimeoutMs + 5000, "Pi did not start in time");
			if (info.sessionFile) this.sessionFile = info.sessionFile;
			this.model = info.model;
			this.thinkingLevel = info.thinkingLevel;
			const applied = {
				model: runs,
				...((thinking ?? last.thinking) ? { thinking: thinking ?? last.thinking } : {}),
			};
			writeDispatchLaunchState(paths, applied);
		} catch (error) {
			const message = errorMessage(error);
			this.ctx.log.error(`Orchestrator host: could not start Orchestrator: ${message}`);
			if (this.child === child) {
				this.childOff?.();
				this.childOff = undefined;
				this.child = undefined;
			}
			await child.stop({ timeoutMs: 2000 }).catch(() => undefined);
			this.setStatus("error", message);
			throw new HelmError(ErrorCode.PiError, `could not start Orchestrator: ${message}`);
		}
		this.watchSession();
		this.ctx.log.info(
			`Orchestrator host: dispatch started (pid ${child.pid ?? "?"}, ${basename(this.sessionFile ?? "")})`,
		);
		this.setStatus("ready");
		this.markChanged();
		return child;
	}

	private onChildEvent(child: PiChild, event: PiChildEvent): void {
		if (child !== this.child) return;
		switch (event.type) {
			case "run_start":
				this.busy = true;
				this.clearIdle();
				this.publishState();
				break;
			case "settled":
				this.busy = false;
				this.endStream();
				this.markChanged();
				this.publishState();
				this.scheduleIdle();
				this.recycleIfIdle();
				break;
			case "exit": {
				this.childOff?.();
				this.childOff = undefined;
				this.child = undefined;
				this.busy = false;
				this.endStream();
				this.unwatchSession();
				for (const id of [...this.dialogs.keys()]) this.closeDialog(id, { cancelled: true });
				if (event.expected) this.setStatus("stopped");
				else {
					const why = `Orchestrator exited (${event.signal ?? `code ${event.code}`})${event.stderrTail ? `: ${event.stderrTail.trim().split("\n").slice(-3).join(" ")}` : ""}`;
					this.ctx.log.warn(`Orchestrator host: ${why}`);
					this.setStatus("error", why);
				}
				break;
			}
			case "error":
				this.ctx.log.warn(`Orchestrator host: ${event.source} error: ${event.message}`);
				break;
			case "ui":
				this.onUi(event.request);
				break;
			case "pi_event":
				// SAFETY: Pi session events are JSON objects with a string `type`; onPiEvent checks every field it reads.
				this.onPiEvent(event.event as unknown as Record<string, unknown>);
				break;
			case "dialog":
				break;
		}
	}

	private onUi(request: Extract<PiChildEvent, { type: "ui" }>["request"]): void {
		// SAFETY: fire-and-forget extension UI records carry these fields by method (rpc-extension-ui.md).
		const r = request as unknown as Record<string, unknown>;
		switch (r.method) {
			case "notify": {
				const level = r.notifyType === "warning" || r.notifyType === "error" ? r.notifyType : "info";
				const text = typeof r.message === "string" ? r.message : "";
				const notice: DispatchNotice = { id: randomUUID(), level, text, time: new Date().toISOString() };
				const actions = noticeActions(text);
				if (actions.length > 0) notice.actions = actions;
				this.notices.push(notice);
				if (this.notices.length > MAX_NOTICES) this.notices.splice(0, this.notices.length - MAX_NOTICES);
				this.broadcast({ type: "notice", notice });
				break;
			}
			case "setStatus": {
				const key = typeof r.statusKey === "string" ? r.statusKey : "";
				if (!key) break;
				const text = typeof r.statusText === "string" && r.statusText.length > 0 ? r.statusText : undefined;
				if (text === undefined) delete this.statusLines[key];
				else this.statusLines[key] = text;
				this.broadcast(text === undefined ? { type: "status", key } : { type: "status", key, text });
				break;
			}
			default:
				break; // widgets and titles: the app draws its own
		}
	}

	private onPiEvent(e: Record<string, unknown>): void {
		switch (e.type) {
			case "message_start": {
				const message = e.message as { role?: string } | undefined;
				if (message?.role === "assistant") this.stream.blocks.clear();
				break;
			}
			case "message_update": {
				const ev = e.assistantMessageEvent as
					| { type?: string; contentIndex?: number; delta?: string; content?: string }
					| undefined;
				if (!ev || typeof ev.contentIndex !== "number") break;
				const index = ev.contentIndex;
				const kind = ev.type?.startsWith("thinking") ? "thinking" : ev.type?.startsWith("text") ? "text" : undefined;
				if (!kind) break;
				const block = this.stream.blocks.get(index) ?? { kind, text: "" };
				if (ev.type?.endsWith("_delta") && typeof ev.delta === "string") block.text += ev.delta;
				else if (ev.type?.endsWith("_end") && typeof ev.content === "string") block.text = ev.content;
				this.stream.blocks.set(index, block);
				this.pushStream();
				break;
			}
			case "message_end": {
				const message = e.message as { role?: string } | undefined;
				if (message?.role === "assistant") this.endStream();
				this.markChanged();
				break;
			}
			case "tool_execution_start":
				if (typeof e.toolName === "string") this.broadcast({ type: "tool", name: e.toolName, phase: "start" });
				break;
			case "tool_execution_end":
				if (typeof e.toolName === "string")
					this.broadcast({ type: "tool", name: e.toolName, phase: "end", ...(e.isError ? { isError: true } : {}) });
				break;
			default:
				break;
		}
	}

	private streamText(): { text: string; thinking: string } {
		const ordered = [...this.stream.blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
		return {
			text: ordered
				.filter((b) => b.kind === "text")
				.map((b) => b.text)
				.join("\n"),
			thinking: ordered
				.filter((b) => b.kind === "thinking")
				.map((b) => b.text)
				.join("\n"),
		};
	}

	private pushStream(): void {
		if (this.stream.timer) return;
		const wait = Math.max(0, this.lastStreamAt + this.options.streamIntervalMs - Date.now());
		this.stream.timer = setTimeout(() => {
			this.stream.timer = undefined;
			this.lastStreamAt = Date.now();
			const { text, thinking } = this.streamText();
			this.broadcast({ type: "stream", text, ...(thinking ? { thinking } : {}) });
		}, wait);
		this.stream.timer.unref();
	}

	private endStream(): void {
		if (this.stream.timer) {
			clearTimeout(this.stream.timer);
			this.stream.timer = undefined;
		}
		if (this.stream.blocks.size === 0) return;
		const { text } = this.streamText();
		this.stream.blocks.clear();
		this.broadcast({ type: "stream", text, done: true });
	}

	// ------------------------------------------------------------------ session file

	/** Tell subscribers to re-read the transcript (debounced). */
	private markChanged(): void {
		if (this.changedTimer) return;
		this.changedTimer = setTimeout(() => {
			this.changedTimer = undefined;
			this.broadcast(this.sessionFile ? { type: "changed", sessionFile: this.sessionFile } : { type: "changed" });
		}, 30);
		this.changedTimer.unref();
	}

	/** Custom entries Orchestrator appends (agent replies, notices) produce no Pi event: watch the file. */
	private watchSession(): void {
		this.unwatchSession();
		const dir = this.ctx.paths.dispatchSessions;
		if (!existsSync(dir)) return;
		try {
			this.watcher = watch(dir, { persistent: false }, (_kind, name) => {
				if (!this.sessionFile) return;
				if (name === null || name === basename(this.sessionFile)) this.markChanged();
			});
			this.watcher.on("error", () => this.unwatchSession());
		} catch (error) {
			this.ctx.log.warn("Orchestrator host: cannot watch the session directory", errorMessage(error));
		}
	}

	private unwatchSession(): void {
		this.watcher?.close();
		this.watcher = undefined;
	}

	read(params: DispatchReadParams): DispatchReadResult {
		const options: Parameters<typeof readDispatchTranscript>[1] = {};
		if (params.sinceEntryId !== undefined) {
			if (typeof params.sinceEntryId !== "string") throw invalidParams("sinceEntryId must be a string");
			options.sinceEntryId = params.sinceEntryId;
		}
		if (params.limit !== undefined) {
			if (!Number.isInteger(params.limit) || params.limit < 1) throw invalidParams("limit must be a positive integer");
			options.limit = params.limit;
		}
		options.attachmentsDir = this.ctx.paths.attachments;
		return readDispatchTranscript(this.sessionFile ?? newestDispatchSession(this.ctx.paths), options);
	}

	// ------------------------------------------------------------------ actions

	async send(
		text: string,
		behavior: "steer" | "followUp" | undefined,
		images?: unknown,
		replyTo?: unknown,
		messageId?: unknown,
	): Promise<"started" | "queued" | "handled"> {
		const target = checkReplyTo(replyTo);
		if (messageId !== undefined && !isMessageId(messageId))
			throw invalidParams("messageId must be letters, digits, - and _ (at most 80)");
		// Checked and stored first: a refused image sends nothing.
		const refs = storeImages(this.ctx.paths.attachments, images, this.ctx.config().attachments);
		if (typeof text !== "string" || (text.trim().length === 0 && refs.length === 0))
			throw invalidParams("text must be a non-empty string");
		if (behavior !== undefined && behavior !== "steer" && behavior !== "followUp")
			throw invalidParams("behavior must be steer or followUp");
		const message = withImagePaths(text, refs, this.ctx.paths.attachments);
		// A reply to a feed card: the router reads the marker line (src/protocol/reply-to.ts).
		if (target) message.text = joinReplyMarker(resolveReplyTo(this.read({ limit: 2000 }).items, target), message.text);
		// An id the client chose: the router reads the last marker line (src/protocol/message-id.ts).
		if (messageId !== undefined) message.text = joinMessageIdMarker(message.text, messageId);
		const loaded = message.inline ? loadImages(this.ctx.paths.attachments, refs).images : [];
		const child = await this.ensureChild();
		this.clearIdle();
		let disposition: "started" | "queued" | "handled";
		try {
			disposition = child.busy
				? await child.prompt(message.text, behavior ?? "steer", loaded)
				: await child.prompt(message.text, undefined, loaded);
		} catch (error) {
			throw new HelmError(ErrorCode.PiError, `Orchestrator did not take the message: ${errorMessage(error)}`);
		}
		this.markChanged();
		this.scheduleIdle();
		return disposition;
	}

	async abort(): Promise<boolean> {
		const child = this.child;
		if (child?.status !== "ready" || !child.busy) return false;
		await child.abort();
		return true;
	}

	async newSession(): Promise<{ switched: boolean; sessionFile?: string }> {
		const child = await this.ensureChild();
		const data = await child.command<{ cancelled?: boolean }>({ type: "new_session" });
		if (data?.cancelled) return { switched: false };
		const info = await child.getSessionInfo();
		if (info.sessionFile) this.sessionFile = info.sessionFile;
		this.watchSession();
		this.markChanged();
		this.publishState();
		return this.sessionFile ? { switched: true, sessionFile: this.sessionFile } : { switched: true };
	}

	/** Running a turn, starting, or showing a dialog (helmd does not restart then). */
	isBusy(): boolean {
		return this.busy || this.dialogs.size > 0 || this.starting !== undefined || this.child?.busy === true;
	}

	/**
	 * Helm's extension code changed: stop the hosted Orchestrator when it is idle, so the next message
	 * starts it on the new code; when busy, once it settles.
	 */
	recycle(): void {
		if (!this.child || this.disposed) return;
		this.recycleWhenIdle = true;
		this.recycleIfIdle();
	}

	private recycleIfIdle(): void {
		if (!this.recycleWhenIdle || !this.child || this.isBusy()) return;
		this.recycleWhenIdle = false;
		this.ctx.log.info("Orchestrator host: stopping Orchestrator to load new extension code");
		void this.stopChild().catch((error) => this.ctx.log.warn("Orchestrator host: stop failed", errorMessage(error)));
	}

	async stop(): Promise<boolean> {
		if (!this.child) return false;
		await this.stopChild();
		return true;
	}

	private async stopChild(timeoutMs?: number): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.clearIdle();
		await child.stop(timeoutMs === undefined ? undefined : { timeoutMs });
		// The exit event clears the rest; a fake or a child that never started may not send one.
		if (this.child === child) {
			this.childOff?.();
			this.childOff = undefined;
			this.child = undefined;
			this.busy = false;
			this.unwatchSession();
			this.setStatus("stopped");
		}
	}

	// ------------------------------------------------------------------ dialogs

	private askDialog(request: PiDialogRequest): Promise<DispatchDialogAnswer> {
		if (this.subscribers.size === 0) return Promise.resolve({ cancelled: true });
		// SAFETY: dialog requests carry these optional fields by method (rpc-extension-ui.md).
		const r = request as unknown as Record<string, unknown>;
		const dialog: DispatchDialog = {
			id: request.id,
			method: request.method,
			title: typeof r.title === "string" ? r.title : "",
			time: new Date().toISOString(),
		};
		if (typeof r.message === "string") dialog.message = r.message;
		if (Array.isArray(r.options)) dialog.options = r.options.filter((o): o is string => typeof o === "string");
		if (typeof r.placeholder === "string") dialog.placeholder = r.placeholder;
		if (typeof r.prefill === "string") dialog.prefill = r.prefill;
		return new Promise((resolve) => {
			const timer = setTimeout(() => this.closeDialog(dialog.id, { cancelled: true }), this.options.dialogTimeoutMs);
			timer.unref();
			this.dialogs.set(dialog.id, { dialog, resolve, timer });
			this.clearIdle();
			this.broadcast({ type: "dialog", dialog });
			this.publishState();
		});
	}

	private closeDialog(id: string, answer: DispatchDialogAnswer): boolean {
		const pending = this.dialogs.get(id);
		if (!pending) return false;
		this.dialogs.delete(id);
		clearTimeout(pending.timer);
		pending.resolve(answer);
		this.broadcast({ type: "dialogClosed", id });
		this.publishState();
		return true;
	}

	respond(dialogId: string, answer: DispatchDialogAnswer): boolean {
		if (typeof dialogId !== "string") throw invalidParams("dialogId must be a string");
		if (!isAnswer(answer)) throw invalidParams("answer must be { value }, { confirmed } or { cancelled: true }");
		return this.closeDialog(dialogId, answer);
	}

	// ------------------------------------------------------------------ idle stop

	private idleStopMs(): number {
		return this.options.idleStopMs ?? this.ctx.config().limits.idleStopSeconds * 1000;
	}

	private clearIdle(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private scheduleIdle(): void {
		this.clearIdle();
		if (!this.child || this.subscribers.size > 0 || this.busy || this.dialogs.size > 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this.subscribers.size > 0 || this.busy || this.dialogs.size > 0 || this.child?.busy) return;
			this.ctx.log.info("Orchestrator host: stopping the idle Orchestrator");
			void this.stopChild().catch((error) => this.ctx.log.warn("Orchestrator host: stop failed", errorMessage(error)));
		}, this.idleStopMs());
		this.idleTimer.unref();
	}

	async dispose(force: boolean): Promise<void> {
		this.disposed = true;
		this.clearIdle();
		for (const id of [...this.dialogs.keys()]) this.closeDialog(id, { cancelled: true });
		await this.stopChild(force ? 1000 : 5000).catch(() => undefined);
		this.unwatchSession();
		if (this.changedTimer) clearTimeout(this.changedTimer);
		if (this.stream.timer) clearTimeout(this.stream.timer);
		this.subscribers.clear();
	}
}

/**
 * How images go to Orchestrator: as image content of the user message, except with a slash command.
 * Pi hands an extension command only its argument text, so there the images' stored files are
 * appended to the text as paths, which Orchestrator reads as attachments (like a path pasted in the
 * terminal).
 */
export function withImagePaths(
	text: string,
	refs: readonly ImageRef[],
	attachmentsDir: string,
): { text: string; inline: boolean } {
	const trimmed = text.trim();
	if (refs.length === 0 || !trimmed.startsWith("/")) return { text: trimmed, inline: refs.length > 0 };
	const paths = refs.map((ref) => imagePath(attachmentsDir, ref));
	return { text: `${trimmed} ${paths.join(" ")}`, inline: false };
}

function isAnswer(value: unknown): value is DispatchDialogAnswer {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return typeof v.value === "string" || typeof v.confirmed === "boolean" || v.cancelled === true;
}
