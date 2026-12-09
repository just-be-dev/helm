/**
 * Live reload in the terminal Orchestrator (docs/guide.md "Live reload"). When helmd says Helm's
 * extension code changed (`dev.reload { phase: "ready", parts.extension }`, published after this
 * copy of the extension was loaded), Orchestrator runs Pi's `/reload` (through its own
 * `/helm-reload` command, since only commands may call `ctx.reload()`), which loads the new code
 * from disk: Pi drops its extension cache and imports the entry again.
 *
 * It waits while the Orchestrator model runs, and while the editor holds text: the user may be typing,
 * and a reload must not cost them the message. Until then a footer line says a reload is pending
 * (they can also run `/reload` themselves). The Orchestrator that helmd hosts for the app never reloads
 * itself: helmd stops it when idle and starts it on the new code.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HelmEvent } from "../../protocol/events.ts";

/** When this copy of the extension module was loaded (a `/reload` loads a new copy). */
export const LOADED_AT = Date.now();

export const RELOAD_COMMAND = "helm-reload";
export const RELOAD_STATUS_KEY = "helm-reload";
const RETRY_MS = 3000;

/** True for an event that announces extension code newer than this copy. */
export function announcesNewCode(event: HelmEvent, loadedAt: number = LOADED_AT): boolean {
	if (event.type !== "dev.reload" || event.phase !== "ready" || !event.parts.extension) return false;
	const at = Date.parse(event.time);
	return Number.isFinite(at) && at > loadedAt;
}

export type ReloadDecision = "reload" | "busy" | "typing" | "no-ui" | "hosted";

/** Whether to reload now. Pure; the inputs come from the bound context. */
export function reloadDecision(input: {
	hosted: boolean;
	hasUI: boolean;
	idle: boolean;
	editorText: string;
}): ReloadDecision {
	if (input.hosted) return "hosted";
	if (!input.hasUI) return "no-ui";
	if (!input.idle) return "busy";
	if (input.editorText.trim().length > 0) return "typing";
	return "reload";
}

export class DispatchReloader {
	private readonly pi: ExtensionAPI;
	private readonly ctx: () => ExtensionContext | undefined;
	private readonly hosted: boolean;
	private pending = false;
	private timer: NodeJS.Timeout | undefined;
	private stopped = false;

	constructor(pi: ExtensionAPI, options: { ctx: () => ExtensionContext | undefined; hosted: boolean }) {
		this.pi = pi;
		this.ctx = options.ctx;
		this.hosted = options.hosted;
	}

	/** The `/helm-reload` command. Register it in the extension factory. */
	register(): void {
		this.pi.registerCommand(RELOAD_COMMAND, {
			description: "Reload Helm's extension code from disk (same as /reload)",
			handler: async (_args, ctx) => {
				await ctx.reload();
			},
		});
	}

	get isPending(): boolean {
		return this.pending;
	}

	onEvent(event: HelmEvent): void {
		if (this.hosted || this.stopped || !announcesNewCode(event)) return;
		this.pending = true;
		this.tryReload();
	}

	/** Reload if nothing is in the way; otherwise say so in the footer and look again later. */
	tryReload(): ReloadDecision | undefined {
		if (!this.pending || this.stopped) return undefined;
		const ctx = this.ctx();
		let decision: ReloadDecision;
		try {
			decision = reloadDecision({
				hosted: this.hosted,
				hasUI: ctx?.hasUI === true,
				idle: ctx?.isIdle() ?? false,
				editorText: ctx?.hasUI ? (ctx.ui.getEditorText() ?? "") : "",
			});
		} catch {
			decision = "no-ui"; // a stale context after a session switch; the next look uses the new one
		}
		if (decision === "reload") {
			this.pending = false;
			this.clearTimer();
			this.setStatus(undefined);
			// Dispatched as a command (expandPromptTemplates), not sent to the model.
			this.pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
			return decision;
		}
		if (decision === "hosted") {
			this.pending = false;
			return decision;
		}
		this.setStatus(
			decision === "typing"
				? "Helm updated: reloads once the editor is empty (or run /reload)"
				: "Helm updated: reloads when idle (or run /reload)",
		);
		if (!this.timer) {
			this.timer = setInterval(() => this.tryReload(), RETRY_MS);
			this.timer.unref();
		}
		return decision;
	}

	private setStatus(text: string | undefined): void {
		try {
			const ctx = this.ctx();
			if (ctx?.hasUI) ctx.ui.setStatus(RELOAD_STATUS_KEY, text);
		} catch {
			// stale context
		}
	}

	private clearTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	stop(): void {
		this.stopped = true;
		this.clearTimer();
	}
}
