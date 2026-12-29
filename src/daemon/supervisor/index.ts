/**
 * The supervisor (WP2) as a helmd plugin: everything the skeleton answers with "not
 * implemented". See supervisor.ts for the runtime and handlers.ts for the protocol methods.
 */

import { join } from "node:path";
import { ENV } from "../../protocol/env.ts";
import { formatModelRef } from "../../protocol/config.ts";
import { profileChildEnv } from "../../store/profiles.ts";
import type { DaemonContext, DaemonPlugin } from "../context.ts";
import { profileHasLogin } from "../side-models.ts";
import { type ModelRunner, piModelRunner } from "../work/summarize.ts";
import { ActivityTracker } from "./activity.ts";
import { registerActivityHandlers } from "./activity-handlers.ts";
import { ActivitySummarizer } from "./activity-summary.ts";
import { registerArtifactHandlers } from "./artifact-handlers.ts";
import { BackgroundCommands, type BackgroundOptions } from "./background.ts";
import { registerCommandHandlers } from "./commands.ts";
import { Digests } from "./digests.ts";
import { registerSupervisorHandlers, type SupervisorHandlers } from "./handlers.ts";
import { defaultHtmlPreviewRenderer, type HtmlPreviewRenderer } from "./html-preview.ts";
import { Scheduler } from "./scheduler.ts";
import { ShellReaper } from "./shells.ts";
import { Supervisor, type SupervisorOptions } from "./supervisor.ts";
import { registerToolCancelHandler } from "./tool-cancel.ts";
import { longCallNote, ToolWatchdog } from "./tool-watchdog.ts";
import type { VideoTools } from "./video.ts";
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
	/** ffprobe and ffmpeg for video artifacts (tests turn them off or point them elsewhere). */
	videoTools?: VideoTools;
	/** How often proposed commands' result directories are checked (default 1000 ms). */
	/** Background commands: tick and kill grace (tests). */
	background?: BackgroundOptions;
	commandPollMs?: number;
	/** How long a run's `pid` must be gone without an `exit` before it counts as lost (tests). */
	commandPidGoneMs?: number;
	/** Finds and kills processes threads' shell commands left running (`shells.ts`). Default: one on `run/shells`; null: none. */
	shells?: ShellReaper | null;
	/** Runs activity-summary calls (`models.activity`). Default: a short-lived Pi child; null: no summaries. */
	activityRunner?: ModelRunner | null;
	/** How often the activity summarizer looks (default 10 s). */
	activityTickMs?: number;
	/** How often the long tool-call watchdog looks (default 30 s). */
	toolWatchdogTickMs?: number;
	/** Receives the running parts (tests drive the scheduler and inspect runners). */
	onReady?: (parts: {
		supervisor: Supervisor;
		scheduler: Scheduler;
		digests: Digests;
		activity: ActivityTracker;
		ctx: DaemonContext;
	}) => void;
}

const running = new WeakMap<
	DaemonContext,
	{ supervisor: Supervisor; scheduler: Scheduler; background: BackgroundCommands }
>();

/** The background commands of a running helmd (a handover ends the agent's). */
export function backgroundOf(ctx: DaemonContext): BackgroundCommands | undefined {
	return running.get(ctx)?.background;
}

/** The supervisor of a running helmd, for plugins loaded after it (handover). */
export function supervisorOf(ctx: DaemonContext): Supervisor | undefined {
	return running.get(ctx)?.supervisor;
}

/** The scheduler of a running helmd (handover acquire catches up its schedules). */
export function schedulerOf(ctx: DaemonContext): Scheduler | undefined {
	return running.get(ctx)?.scheduler;
}

export function supervisorPlugin(options: SupervisorPluginOptions = {}): DaemonPlugin {
	return (ctx) => {
		const shells =
			options.shells === null
				? undefined
				: (options.shells ?? new ShellReaper({ dir: join(ctx.paths.runDir, "shells"), log: ctx.log.child("shells") }));
		const supervisor = new Supervisor(ctx, {
			...options,
			childEnv: options.childEnv ?? (shells ? (thread) => shells.childEnv(thread.id) : undefined),
		});
		const digests = new Digests(ctx);
		const scheduler = new Scheduler(ctx, supervisor, {
			now: supervisor.options.now,
			tickMs: supervisor.options.schedulerTickMs,
		});
		const background = new BackgroundCommands(ctx, supervisor, options.background);
		const handlers = registerSupervisorHandlers(ctx, { supervisor, digests, scheduler, background });
		const offArtifacts = registerArtifactHandlers(
			ctx,
			supervisor,
			handlers,
			options.htmlPreview === undefined ? defaultHtmlPreviewRenderer() : options.htmlPreview,
			digests,
			options.videoTools,
		);
		const offCommands = registerCommandHandlers(ctx, {
			digests,
			notify: handlers.notifyThread,
			...(options.commandPollMs !== undefined ? { pollMs: options.commandPollMs } : {}),
			...(options.commandPidGoneMs !== undefined ? { pidGoneMs: options.commandPidGoneMs } : {}),
		});
		const activity = new ActivityTracker(ctx.store);
		const offChildren = supervisor.watchChildren((threadId, event) => activity.onChildEvent(threadId, event));
		const offActivity = registerActivityHandlers(ctx, activity);
		const offSummaries = startActivitySummaries(ctx, activity, options);
		const offLeftovers = watchLeftovers(ctx, supervisor, handlers, shells, options.toolWatchdogTickMs ?? 30_000);
		ctx.setRuntimeStats(() => supervisor.stats());
		const offBusy = ctx.lifecycle.addBusyCheck("supervisor", () => supervisor.busyThreads());
		const offQuiet = ctx.lifecycle.addQuietCheck("supervisor", () => supervisor.quietBlockers());
		const offRecycle = ctx.lifecycle.addRecycler((reason) => supervisor.recycle(reason));
		const offPause = ctx.lifecycle.addPauser({
			pause: () => supervisor.pauseForRestart(),
			stop: () => supervisor.stopForRestart(),
			resume: () => supervisor.cancelRestartPause(),
			resuming: () => [...supervisor.resuming],
		});

		// Plugins run before helmd marks interrupted threads; `daemon.started` comes after that
		// and lists them. Recovery and the scheduler start there.
		const off = ctx.onEvent((event) => {
			if (event.type !== "daemon.started") return;
			try {
				background.load();
				supervisor.recover(event.interrupted);
			} catch (error) {
				ctx.log.error("restart recovery failed", error);
			}
			background.start();
			digests.refreshInProgress();
			digests.writeGlobal();
			scheduler.start();
		});

		running.set(ctx, { supervisor, scheduler, background });
		options.onReady?.({ supervisor, scheduler, digests, activity, ctx });
		return async (shutdown) => {
			running.delete(ctx);
			background.dispose();
			off();
			offCommands();
			offBusy();
			offQuiet();
			offRecycle();
			offPause();
			offChildren();
			offActivity();
			offSummaries();
			offLeftovers();
			offArtifacts();
			scheduler.stop();
			await supervisor.dispose(shutdown);
			digests.dispose();
		};
	};
}

/** The activity summarizer (`activity-summary.ts`) on a timer; returns its stop. */
function startActivitySummaries(
	ctx: DaemonContext,
	activity: ActivityTracker,
	options: SupervisorPluginOptions,
): () => void {
	if (options.activityRunner === null) return () => undefined;
	const log = ctx.log.child("activity");
	const run: ModelRunner =
		options.activityRunner ??
		((call, signal) => {
			const config = ctx.config();
			const piBin = process.env[ENV.piBin];
			return piModelRunner(ctx.piChildFactory, {
				command: piBin && piBin.length > 0 ? piBin : config.pi.command,
				extraArgs: [...config.pi.extraArgs],
				timeoutMs: 60_000,
				name: "Helm activity summary",
			})(call, signal);
		});
	const profileOf = (threadId: string): string | undefined => {
		const agentId = ctx.store.getThread(threadId)?.agentId;
		return agentId ? ctx.store.getAgent(agentId)?.profile : undefined;
	};
	const summarizer = new ActivitySummarizer({
		tracker: activity,
		model: () => ctx.config().models.activity,
		// The cheap thread model first, then the thread's own model.
		fallbackModels: (threadId) => {
			const own = ctx.store.getThread(threadId)?.model;
			return [ctx.config().models.thread.trivial, own && formatModelRef(own)];
		},
		hasLogin: (threadId) => profileHasLogin(ctx, profileOf(threadId)),
		run,
		env: (threadId) => profileChildEnv(ctx.paths, profileOf(threadId)),
		sessionsDir: ctx.paths.activitySessions,
		log: { info: (m) => log.info(m), warn: (m) => log.warn(m) },
	});
	return summarizer.start(options.activityTickMs ?? 10_000);
}

/**
 * Leftover processes and long tool calls. When a thread's run ends (settled, aborted, or its Pi
 * exited), processes its shell commands left running are killed, except servers (a process
 * listening on a TCP port), which stay until the thread is archived. A thread tool call running
 * longer than `limits.toolCallAlertMinutes` is reported to its agent once.
 */
function watchLeftovers(
	ctx: DaemonContext,
	supervisor: Supervisor,
	handlers: SupervisorHandlers,
	shells: ShellReaper | undefined,
	tickMs: number,
): () => void {
	const log = ctx.log.child("leftovers");
	const watchdog = new ToolWatchdog();
	const offCancel = registerToolCancelHandler(ctx, { supervisor, handlers, shells, watchdog });
	// One reap at a time per thread.
	const chains = new Map<string, Promise<void>>();
	const reap = (threadId: string, keepServers: boolean): void => {
		if (!shells) return;
		if (keepServers && !ctx.config().limits.reapLeftovers) return;
		const beforeMs = Date.now();
		const next = (chains.get(threadId) ?? Promise.resolve())
			.then(async () => {
				const { killed, kept } = await shells.reap(threadId, { keepServers, beforeMs });
				if (killed.length > 0)
					log.info(
						`${threadId}: killed ${killed.length} leftover process(es): ${killed.map((p) => `${p.pid} ${p.command.slice(0, 80)}`).join("; ")}`,
					);
				if (kept.length > 0) log.info(`${threadId}: kept ${kept.length} server(s) until the thread is archived`);
			})
			.catch((error) => log.warn(`${threadId}: reaping leftover processes failed`, error));
		chains.set(threadId, next);
		void next.then(() => {
			if (chains.get(threadId) === next) chains.delete(threadId);
		});
	};

	const offChildren = supervisor.watchChildren((threadId, event) => {
		watchdog.onChildEvent(threadId, event);
		if (event.type === "settled" || event.type === "exit") reap(threadId, true);
	});
	const offEvents = ctx.onEvent((event) => {
		const archived = event.type === "thread.archived" || (event.type === "thread.state" && event.state === "archived");
		if (!archived) return;
		watchdog.forget(event.threadId);
		reap(event.threadId, false);
	});

	const check = async (): Promise<void> => {
		const thresholdMs = ctx.config().limits.toolCallAlertMinutes * 60_000;
		for (const call of watchdog.check(thresholdMs)) {
			const thread = ctx.store.getThread(call.threadId);
			if (!thread || thread.role !== "thread") continue;
			let cpu: { percent: number; processes: number } | undefined;
			if (shells && call.toolName === "bash") {
				try {
					const procs = await shells.processesSince(call.threadId, call.startedMs);
					cpu = { percent: procs.reduce((sum, p) => sum + p.cpu, 0), processes: procs.length };
				} catch {
					cpu = undefined;
				}
			}
			const note = longCallNote(call, Date.now(), cpu);
			log.info(`${call.threadId}: ${note}`);
			supervisor.addReport(thread.agentId, {
				threadId: thread.id,
				name: thread.name,
				state: "running",
				text: "",
				note,
				time: new Date().toISOString(),
			});
		}
	};
	const timer = setInterval(() => {
		check().catch((error) => log.warn("long tool-call check failed", error));
	}, tickMs);
	timer.unref();

	return () => {
		clearInterval(timer);
		offCancel();
		offChildren();
		offEvents();
	};
}

/** The default supervisor, as listed in `src/daemon/plugins.ts`. */
export const defaultSupervisorPlugin: DaemonPlugin = (ctx) => supervisorPlugin()(ctx);
