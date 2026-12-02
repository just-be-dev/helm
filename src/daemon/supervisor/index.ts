/**
 * The supervisor (WP2) as a helmd plugin: everything the skeleton answers with "not
 * implemented". See supervisor.ts for the runtime and handlers.ts for the protocol methods.
 */

import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { ActivityTracker } from "./activity.ts";
import { registerActivityHandlers } from "./activity-handlers.ts";
import { registerArtifactHandlers } from "./artifact-handlers.ts";
import { registerCommandHandlers } from "./commands.ts";
import { Digests } from "./digests.ts";
import { registerSupervisorHandlers } from "./handlers.ts";
import { defaultHtmlPreviewRenderer, type HtmlPreviewRenderer } from "./html-preview.ts";
import { Scheduler } from "./scheduler.ts";
import { Supervisor, type SupervisorOptions } from "./supervisor.ts";

export { ActivityTracker, describeTool } from "./activity.ts";
export { Digests } from "./digests.ts";
export { Scheduler } from "./scheduler.ts";
export type { Actor, SupervisorOptions } from "./supervisor.ts";
export { Supervisor } from "./supervisor.ts";

export interface SupervisorPluginOptions extends SupervisorOptions {
	/**
	 * Renders HTML artifacts' previews (html-preview.ts). Default: Quick Look on macOS, none
	 * elsewhere; null turns previews off (the test harness does, unless a test passes a fake).
	 */
	htmlPreview?: HtmlPreviewRenderer | null;
	/** How often proposed commands' result directories are checked (default 1000 ms). */
	commandPollMs?: number;
	/** Receives the running parts (tests drive the scheduler and inspect runners). */
	onReady?: (parts: {
		supervisor: Supervisor;
		scheduler: Scheduler;
		digests: Digests;
		activity: ActivityTracker;
		ctx: DaemonContext;
	}) => void;
}

export function supervisorPlugin(options: SupervisorPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const supervisor = new Supervisor(ctx, options);
		const digests = new Digests(ctx);
		const scheduler = new Scheduler(ctx, supervisor, {
			now: supervisor.options.now,
			tickMs: supervisor.options.schedulerTickMs,
		});
		const handlers = registerSupervisorHandlers(ctx, { supervisor, digests, scheduler });
		const offArtifacts = registerArtifactHandlers(
			ctx,
			supervisor,
			handlers,
			options.htmlPreview === undefined ? defaultHtmlPreviewRenderer() : options.htmlPreview,
		);
		const offCommands = registerCommandHandlers(ctx, {
			digests,
			notify: handlers.notifyThread,
			...(options.commandPollMs !== undefined ? { pollMs: options.commandPollMs } : {}),
		});
		const activity = new ActivityTracker(ctx.store);
		const offChildren = supervisor.watchChildren((threadId, event) => activity.onChildEvent(threadId, event));
		const offActivity = registerActivityHandlers(ctx, activity);
		ctx.setRuntimeStats(() => supervisor.stats());
		const offBusy = ctx.lifecycle.addBusyCheck("supervisor", () => supervisor.busyThreads());
		const offRecycle = ctx.lifecycle.addRecycler((reason) => supervisor.recycle(reason));
		const offDrain = ctx.lifecycle.addDrainer({
			begin: () => supervisor.beginDrain(),
			pause: () => supervisor.pauseForRestart(),
			end: () => supervisor.endDrain(),
		});

		// Plugins run before helmd marks interrupted threads; `daemon.started` comes after that
		// and lists them. Recovery and the scheduler start there.
		const off = ctx.onEvent((event) => {
			if (event.type !== "daemon.started") return;
			try {
				supervisor.recover(event.interrupted);
			} catch (error) {
				ctx.log.error("restart recovery failed", error);
			}
			digests.refreshInProgress();
			digests.writeGlobal();
			scheduler.start();
		});

		options.onReady?.({ supervisor, scheduler, digests, activity, ctx });
		return async (shutdown) => {
			off();
			offCommands();
			offBusy();
			offRecycle();
			offDrain();
			offChildren();
			offActivity();
			offArtifacts();
			scheduler.stop();
			await supervisor.dispose(shutdown);
			digests.dispose();
		};
	};
}

/** The default supervisor, as listed in `src/daemon/plugins.ts`. */
export const defaultSupervisorPlugin: DaemonPlugin = (ctx) => supervisorPlugin()(ctx);
