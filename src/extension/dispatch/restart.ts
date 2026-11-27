/**
 * A pending helmd restart in the terminal Dispatch (docs/guide.md "Restarting helmd"): a footer line
 * such as `helmd restarting in 3m (draining 2 threads)` while one is scheduled, waiting or draining,
 * refreshed every 30 seconds so the countdown moves. The notices in the thread come from
 * `interpretEvent` (events.ts); this is only the footer.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HelmEvent } from "../../protocol/events.ts";
import type { PendingRestart } from "../../protocol/methods.ts";

export const RESTART_STATUS_KEY = "helm-restart";
const REFRESH_MS = 30_000;

/** "in 3m", "in 1h 5m", "in 40s", "now". */
export function untilText(iso: string | undefined, now: number): string {
	if (!iso) return "soon";
	const ms = Date.parse(iso) - now;
	if (!Number.isFinite(ms) || ms <= 0) return "now";
	if (ms < 60_000) return `in ${Math.max(1, Math.round(ms / 1000))}s`;
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `in ${minutes}m`;
	return `in ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
}

function things(n: number): string {
	return `${n} thread${n === 1 ? "" : "s"}`;
}

/** One short line on a pending restart: "helmd restarting in 3m (draining 2 threads)". */
export function restartStatusText(p: PendingRestart, now: number): string {
	const n = p.waitingFor.length;
	switch (p.phase) {
		case "scheduled":
			return `helmd restart scheduled ${untilText(p.at, now)}`;
		case "draining":
			return n > 0
				? `helmd restarting ${untilText(p.deadline, now)} (draining ${things(n)})`
				: "helmd restarting now (drained)";
		case "pausing":
			return n > 0 ? `helmd restarting: pausing ${things(n)} at a tool boundary` : "helmd restarting now";
		default:
			return n > 0 ? `helmd restarts once idle (waiting for ${things(n)})` : "helmd restarts once idle";
	}
}

/** Keeps the footer line in step with `daemon.restart` events. */
export class RestartStatus {
	private readonly ctx: () => ExtensionContext | undefined;
	private readonly now: () => number;
	private pending: PendingRestart | undefined;
	private timer: NodeJS.Timeout | undefined;

	constructor(options: { ctx: () => ExtensionContext | undefined; now?: () => number }) {
		this.ctx = options.ctx;
		this.now = options.now ?? Date.now;
	}

	get current(): PendingRestart | undefined {
		return this.pending;
	}

	onEvent(event: HelmEvent): void {
		if (event.type === "daemon.started" || event.type === "daemon.stopping") this.set(undefined);
		else if (event.type === "daemon.restart") this.set(event.pending);
	}

	/** Show `pending` (from an event or `status` at start), or clear the line. */
	set(pending: PendingRestart | undefined): void {
		this.pending = pending;
		this.render();
		if (pending && !this.timer) {
			this.timer = setInterval(() => this.render(), REFRESH_MS);
			this.timer.unref();
		} else if (!pending) this.clearTimer();
	}

	private render(): void {
		try {
			const ctx = this.ctx();
			if (ctx?.hasUI)
				ctx.ui.setStatus(RESTART_STATUS_KEY, this.pending ? restartStatusText(this.pending, this.now()) : undefined);
		} catch {
			// a stale context after a session switch; the next event uses the new one
		}
	}

	private clearTimer(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	stop(): void {
		this.clearTimer();
	}
}
